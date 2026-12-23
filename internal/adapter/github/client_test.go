package github_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/github"
	"github.com/yusuke0610/etoki/port"
)

const testToken = "ghp_secret_must_not_leak"

func ptr[T any](v T) *T { return &v }

// capturedRequest は 1 回分の GraphQL リクエスト。
type capturedRequest struct {
	Header    http.Header
	Path      string
	Query     string         `json:"query"`
	Variables map[string]any `json:"variables"`
}

// newClient は決められた応答を順に返すサーバーに向いたクライアントを返す。
// 応答を使い切ったら最後のものを返し続ける。
func newClient(t *testing.T, responses ...string) (*github.Client, *[]capturedRequest) {
	t.Helper()

	var got []capturedRequest

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)

		req := capturedRequest{Header: r.Header.Clone(), Path: r.URL.Path}
		if err := json.Unmarshal(raw, &req); err != nil {
			t.Errorf("リクエストが JSON ではない: %v", err)
		}
		got = append(got, req)

		i := min(len(got)-1, len(responses)-1)
		_, _ = io.WriteString(w, responses[i])
	}))
	t.Cleanup(srv.Close)

	c, err := github.New(github.Config{BaseURL: srv.URL, Token: testToken})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	return c, &got
}

func TestNew_RequiresToken(t *testing.T) {
	t.Parallel()

	_, err := github.New(github.Config{})
	if !errors.Is(err, github.ErrTokenRequired) {
		t.Fatalf("New() = %v, want ErrTokenRequired", err)
	}
}

// ctx を切ったら呼び出しを打ち切る。長い処理を止められないと困る。
func TestHonorsContextCancellation(t *testing.T) {
	t.Parallel()

	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() {
		close(release)
		srv.Close()
	})

	c, err := github.New(github.Config{BaseURL: srv.URL, Token: testToken})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()

	_, err = c.ListProjectFields(ctx, "PVT_1")
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ListProjectFields() = %v, want context.Canceled", err)
	}
}

// GraphQL は HTTP 200 でもボディに errors を返す。ステータスコードだけを見て
// 成功と判断すると、何も作られていないのに成功として進んでしまう。
func TestGraphQLErrorsOnHTTP200(t *testing.T) {
	t.Parallel()

	body := `{"data":null,"errors":[
		{"type":"NOT_FOUND","message":"Could not resolve to a node with the global id of 'PVT_x'"},
		{"type":"FORBIDDEN","message":"Resource not accessible by integration"}]}`

	c, _ := newClient(t, body)

	_, err := c.CreateDraftIssue(t.Context(), "PVT_x", port.DraftIssue{Title: "t"})
	if err == nil {
		t.Fatal("CreateDraftIssue() = nil, want error")
	}
	for _, want := range []string{"NOT_FOUND", "Could not resolve", "FORBIDDEN"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("エラーに %q が含まれない: %v", want, err)
		}
	}
}

func TestHTTPErrors(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		status  int
		headers map[string]string
		body    string
		want    []string
		// notAccepted は「受理していない」と名乗るか（ADR 0056 の追記、#438）。
		notAccepted bool
	}{
		{
			name:        "401 認証エラー",
			status:      http.StatusUnauthorized,
			body:        `{"message":"Bad credentials"}`,
			want:        []string{"401", "Bad credentials"},
			notAccepted: true,
		},
		{
			name:        "403 レート制限",
			status:      http.StatusForbidden,
			headers:     map[string]string{"x-ratelimit-remaining": "0", "x-ratelimit-reset": "1780000000"},
			body:        `{"message":"API rate limit exceeded"}`,
			want:        []string{"403", "rate limit resets at", "1780000000"},
			notAccepted: true,
		},
		{
			// 二次レート制限。残数は残ったまま retry-after だけが付く。
			name:        "403 二次レート制限",
			status:      http.StatusForbidden,
			headers:     map[string]string{"x-ratelimit-remaining": "4999", "retry-after": "60"},
			body:        `{"message":"You have exceeded a secondary rate limit"}`,
			want:        []string{"403", "retry-after: 60"},
			notAccepted: true,
		},
		{
			// REST の文書は 429 も挙げている。GraphQL でも同じに扱う。
			name:        "429 レート制限",
			status:      http.StatusTooManyRequests,
			headers:     map[string]string{"retry-after": "30"},
			body:        `{"message":"You have exceeded a secondary rate limit"}`,
			want:        []string{"429", "retry-after: 30"},
			notAccepted: true,
		},
		{
			// レート制限の文書が挙げるステータスではない。retry-after が付いても、
			// 受け付けたうえで落ちたのかは分からない。
			name:    "503 retry-after つき",
			status:  http.StatusServiceUnavailable,
			headers: map[string]string{"retry-after": "120"},
			body:    `{"message":"Service Unavailable"}`,
			want:    []string{"503", "retry-after: 120"},
		},
		{
			// レート制限ではない 403。GitHub を叩く資格情報にリポジトリの権限が
			// 無いとここに来る（ADR 0017）。
			name:   "403 権限不足",
			status: http.StatusForbidden,
			body:   `{"message":"Resource not accessible by integration"}`,
			want:   []string{"403", "Resource not accessible"},
		},
		{
			name:   "502 JSON ではない応答",
			status: http.StatusBadGateway,
			body:   `<html>502 Bad Gateway</html>`,
			want:   []string{"502", "Bad Gateway"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				for k, v := range tt.headers {
					w.Header().Set(k, v)
				}
				w.WriteHeader(tt.status)
				_, _ = io.WriteString(w, tt.body)
			}))
			t.Cleanup(srv.Close)

			c, err := github.New(github.Config{BaseURL: srv.URL, Token: testToken})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			_, err = c.ListProjectFields(t.Context(), "PVT_1")
			if err == nil {
				t.Fatal("ListProjectFields() = nil, want error")
			}
			for _, want := range tt.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("エラーに %q が含まれない: %v", want, err)
				}
			}

			// 401 だけは sentinel に寄せる。文字列で判定させると、UI が
			// 「再ログインが要る」を見分けられない（ADR 0015）。
			if got := errors.Is(err, port.ErrNotAuthenticated); got != (tt.status == http.StatusUnauthorized) {
				t.Errorf("errors.Is(err, ErrNotAuthenticated) = %v (status %d): %v",
					got, tt.status, err)
			}

			// 403 も sentinel に寄せるが、レート制限は含めない。待てば通るものを
			// 「権限がありません」と見せない（ADR 0017）。
			wantForbidden := tt.status == http.StatusForbidden &&
				tt.headers["x-ratelimit-remaining"] != "0" &&
				tt.headers["retry-after"] == ""
			if got := errors.Is(err, port.ErrForbidden); got != wantForbidden {
				t.Errorf("errors.Is(err, ErrForbidden) = %v, want %v: %v",
					got, wantForbidden, err)
			}

			// 名乗らなければ、作成は「届いたか分からない」として記録する。
			// 名乗り損ねは安全側、名乗りすぎは作った draft issue を記録から消す。
			if got := errors.Is(err, port.ErrNotAccepted); got != tt.notAccepted {
				t.Errorf("errors.Is(err, ErrNotAccepted) = %v, want %v: %v",
					got, tt.notAccepted, err)
			}
		})
	}
}

// HTTP 200 で errors が返ったとき、「受理していない」と名乗るのは data が無い
// とき（GraphQL の request error）だけ（ADR 0056 の追記、#438）。
//
// GraphQL の仕様は、request error なら実行は始まらず data を返さない、field error
// なら data を返す、と決めている。data があれば実行は始まっていて、mutation の
// 副作用が起きていないとは言えない。
func TestGraphQLErrorsNotAccepted(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name        string
		headers     map[string]string
		body        string
		notAccepted bool
		forbidden   bool
	}{
		{
			name:        "data が無い",
			body:        `{"errors":[{"message":"Parse error on \"}\" (RCURLY)"}]}`,
			notAccepted: true,
		},
		{
			// 一次のレート制限は 200 で errors を返す。data は載らない。
			name:        "data が無いレート制限",
			headers:     map[string]string{"x-ratelimit-remaining": "0", "x-ratelimit-reset": "1780000000"},
			body:        `{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}`,
			notAccepted: true,
		},
		{
			// data が無いなら、権限の拒否でも実行は始まっていない。
			name:        "data が無い FORBIDDEN",
			body:        `{"errors":[{"type":"FORBIDDEN","message":"Resource not accessible"}]}`,
			notAccepted: true,
			forbidden:   true,
		},
		{
			// data があるので field error。権限の判定が書き込みより先だとは、
			// 文書のどこにも書かれていない。
			name:      "data のある FORBIDDEN",
			body:      `{"data":{"addProjectV2DraftIssue":null},"errors":[{"type":"FORBIDDEN","message":"Resource not accessible"}]}`,
			forbidden: true,
		},
		{
			// null も「data がある」。実行中のエラーで全体が null になりうる。
			name: "data が null",
			body: `{"data":null,"errors":[{"type":"INTERNAL","message":"Something went wrong"}]}`,
		},
		{
			// 残数 0 は、この応答で最後の 1 点を使ったときにも付く。data が
			// あるなら実行は済んでいる。
			name:    "data があって残数 0",
			headers: map[string]string{"x-ratelimit-remaining": "0"},
			body:    `{"data":{"addProjectV2DraftIssue":null},"errors":[{"type":"UNPROCESSABLE","message":"Title is too long"}]}`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				for k, v := range tt.headers {
					w.Header().Set(k, v)
				}
				_, _ = io.WriteString(w, tt.body)
			}))
			t.Cleanup(srv.Close)

			c, err := github.New(github.Config{BaseURL: srv.URL, Token: testToken})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			_, err = c.CreateDraftIssue(t.Context(), "PVT_x", port.DraftIssue{Title: "t"})
			if err == nil {
				t.Fatal("CreateDraftIssue() = nil, want error")
			}
			if got := errors.Is(err, port.ErrNotAccepted); got != tt.notAccepted {
				t.Errorf("errors.Is(err, ErrNotAccepted) = %v, want %v: %v",
					got, tt.notAccepted, err)
			}
			if got := errors.Is(err, port.ErrForbidden); got != tt.forbidden {
				t.Errorf("errors.Is(err, ErrForbidden) = %v, want %v: %v",
					got, tt.forbidden, err)
			}
		})
	}
}

// GitHub が待つ長さを名乗ったら、待ち終わる時刻を添える（#443、ADR 0130）。
// 画面はそれで「N 秒ほど待ってから」と言う。読むのは retry-after（二次レート
// 制限）と、残数 0 のときの x-ratelimit-reset（一次、解ける時刻）。
//
// **GraphQL が 200 で返したレート制限にも添える。** 一次のレート制限は本文の
// errors で来ることがあり、ステータスだけを見ていると落ちる。
func TestRateLimitCarriesRetryAt(t *testing.T) {
	t.Parallel()

	reset := time.Now().Add(2 * time.Minute).Truncate(time.Second)
	epoch := func(at time.Time) string { return strconv.FormatInt(at.Unix(), 10) }

	tests := []struct {
		name    string
		status  int
		headers map[string]string
		body    string
		after   time.Duration // retry-after から読むなら、その長さ
		reset   time.Time     // x-ratelimit-reset から読むなら、その時刻
	}{
		{
			name:    "403 二次レート制限",
			status:  http.StatusForbidden,
			headers: map[string]string{"x-ratelimit-remaining": "4999", "retry-after": "60"},
			body:    `{"message":"You have exceeded a secondary rate limit"}`,
			after:   time.Minute,
		},
		{
			name:    "429 二次レート制限",
			status:  http.StatusTooManyRequests,
			headers: map[string]string{"retry-after": "30"},
			body:    `{"message":"You have exceeded a secondary rate limit"}`,
			after:   30 * time.Second,
		},
		{
			name:    "403 一次レート制限",
			status:  http.StatusForbidden,
			headers: map[string]string{"x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(reset)},
			body:    `{"message":"API rate limit exceeded"}`,
			reset:   reset,
		},
		{
			name:    "200 の GraphQL のレート制限",
			status:  http.StatusOK,
			headers: map[string]string{"x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(reset)},
			body:    `{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}`,
			reset:   reset,
		},
		{
			// 解ける時刻を過ぎていれば、待たなくてよい。
			name:   "解ける時刻を過ぎている",
			status: http.StatusForbidden,
			headers: map[string]string{
				"x-ratelimit-remaining": "0", "x-ratelimit-reset": epoch(time.Now().Add(-time.Minute)),
			},
			body: `{"message":"API rate limit exceeded"}`,
		},
		{
			// 残数が残っているのに解ける時刻だけを読むと、レート制限でない失敗に
			// 待ち時間を添える。
			name:    "残数が残っている",
			status:  http.StatusBadGateway,
			headers: map[string]string{"x-ratelimit-remaining": "4999", "x-ratelimit-reset": epoch(reset)},
			body:    `<html>502 Bad Gateway</html>`,
		},
		{
			name:   "403 権限不足",
			status: http.StatusForbidden,
			body:   `{"message":"Resource not accessible by integration"}`,
		},
		{
			// ログインし直しが要る失敗は、待っても直らない。
			name:    "401 に retry-after が付いている",
			status:  http.StatusUnauthorized,
			headers: map[string]string{"retry-after": "60"},
			body:    `{"message":"Bad credentials"}`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				for k, v := range tt.headers {
					w.Header().Set(k, v)
				}
				w.WriteHeader(tt.status)
				_, _ = io.WriteString(w, tt.body)
			}))
			t.Cleanup(srv.Close)

			c, err := github.New(github.Config{BaseURL: srv.URL, Token: testToken})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			before := time.Now()
			_, err = c.ListProjectFields(t.Context(), "PVT_1")
			after := time.Now()
			if err == nil {
				t.Fatal("ListProjectFields() = nil, want error")
			}

			at, ok := port.RetryAt(err)
			want := tt.after != 0 || !tt.reset.IsZero()
			if ok != want {
				t.Fatalf("RetryAt(%v) ok = %v, want %v", err, ok, want)
			}
			switch {
			case !tt.reset.IsZero() && !at.Equal(tt.reset):
				t.Errorf("RetryAt() = %v, want %v", at, tt.reset)
			case tt.after != 0 && (at.Before(before.Add(tt.after)) || at.After(after.Add(tt.after))):
				t.Errorf("RetryAt() = %v, want between %v and %v",
					at, before.Add(tt.after), after.Add(tt.after))
			}
		})
	}
}

// トークンがエラーに混ざると、ログや画面に出た時点で漏れる。
func TestDoesNotLeakToken(t *testing.T) {
	t.Parallel()

	tests := map[string]http.HandlerFunc{
		"認証エラー": func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"message":"Bad credentials"}`)
		},
		"GraphQL エラー": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `{"data":null,"errors":[{"message":"nope"}]}`)
		},
		"壊れた応答": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `not json`)
		},
	}

	for name, handler := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			srv := httptest.NewServer(handler)
			t.Cleanup(srv.Close)

			c, err := github.New(github.Config{BaseURL: srv.URL, Token: testToken})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			_, err = c.CreateDraftIssue(t.Context(), "PVT_1", port.DraftIssue{Title: "t"})
			if err == nil {
				t.Fatal("CreateDraftIssue() = nil, want error")
			}
			if strings.Contains(err.Error(), testToken) {
				t.Errorf("エラーにトークンが含まれている: %v", err)
			}
		})
	}
}

func TestConfigFromEnv(t *testing.T) {
	t.Setenv("ETOKI_GITHUB_TOKEN", "ghp_from_env")
	t.Setenv("ETOKI_GITHUB_BASE_URL", "http://127.0.0.1:8090")

	got := github.ConfigFromEnv()
	if got.Token != "ghp_from_env" {
		t.Errorf("Token = %q", got.Token)
	}
	if got.BaseURL != "http://127.0.0.1:8090" {
		t.Errorf("BaseURL = %q", got.BaseURL)
	}
}

// 綴り間違いを実行時まで持ち越すと、作成先の一覧や作成の失敗として現れて
// 切り分けが遠回りになる。
func TestNew_RejectsInvalidBaseURL(t *testing.T) {
	t.Parallel()

	tests := map[string]string{
		"スキームが無い":   "api.github.com",
		"対応しないスキーム": "ftp://example.test",
		"壊れた URL":   "http://[::1",
		// スキームは通るがホストが無い。呼び出し時まで失敗が遅れる。
		"ホストが無い":     "http://",
		"スラッシュが足りない": "https:api.github.com",
		// 本物のトークンを平文で外に送る。http で届く GitHub は無い。
		"ループバックの外への http": "http://api.github.com",
		// 送り先は base に "/graphql" を足した文字列なので、クエリや
		// fragment が付いていると足したぶんが path に入らない。
		"クエリつき":       "https://api.github.com?x=1",
		"空のクエリ":       "https://api.github.com?",
		"fragment つき": "https://api.github.com#x",
		"空の fragment": "https://api.github.com#",
		"パスのあとのクエリ":   "https://api.github.com/api/v3?x=1",
	}

	for name, base := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			if _, err := github.New(github.Config{BaseURL: base, Token: testToken}); err == nil {
				t.Fatalf("New(%q) = nil, want error", base)
			}
		})
	}
}

// http を弾くエラーも送り先の URL を載せる。ユーザー名に載せたトークンまで
// 伏せる（url.URL.Redacted はパスワードしか伏せない）。
func TestNew_RejectedBaseURLHidesCredentials(t *testing.T) {
	t.Parallel()

	_, err := github.New(github.Config{BaseURL: "http://secret@api.github.com", Token: testToken})
	if err == nil {
		t.Fatal("New() = nil, want error")
	}
	if !strings.Contains(err.Error(), "http is allowed only for loopback") {
		t.Errorf("error = %q, want the http check to reject it", err)
	}
	if strings.Contains(err.Error(), "secret") {
		t.Errorf("error leaks the credentials: %v", err)
	}
}

// https は向け先を問わず、http はループバックだけを通す（ADR 0050）。この口を
// 開けたのは手元の偽物に向けるためなので、偽物に届く形は残す。
func TestNew_AcceptsBaseURL(t *testing.T) {
	t.Parallel()

	for _, base := range []string{
		"https://api.github.com",
		"https://github.example.test",
		"http://127.0.0.1:8090",
		"http://localhost:8090",
		"http://[::1]:8090",
	} {
		t.Run(base, func(t *testing.T) {
			t.Parallel()

			if _, err := github.New(github.Config{BaseURL: base, Token: testToken}); err != nil {
				t.Fatalf("New(%q) = %v, want nil", base, err)
			}
		})
	}
}

// 末尾の / を落とさないと //graphql に送り、向け先によっては 404 になる。
func TestNew_TrimsTrailingSlashOfBaseURL(t *testing.T) {
	t.Parallel()

	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		_, _ = io.WriteString(w, `{"data":{"node":{"viewerCanUpdate":true}}}`)
	}))
	t.Cleanup(srv.Close)

	c, err := github.New(github.Config{BaseURL: srv.URL + "/", Token: testToken})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.CanWriteProject(context.Background(), "PVT_1"); err != nil {
		t.Fatalf("CanWriteProject() = %v", err)
	}
	if gotPath != "/graphql" {
		t.Errorf("path = %q, want /graphql", gotPath)
	}
}

// Client が port.GitHubClient を満たすことを固定する。
var _ port.GitHubClient = (*github.Client)(nil)

// ---------------------------------------------------------------------------
// 作成先の候補一覧（ADR 0014）
// ---------------------------------------------------------------------------

// GraphQL は権限で拒むとき HTTP 200 のボディに errors を載せる。ステータスだけを
// 見ていると、権限の問題が 500 に落ちる（ADR 0017）。
func TestGraphQLForbiddenIsSentinel(t *testing.T) {
	t.Parallel()

	c, _ := newClient(t,
		`{"errors":[{"type":"FORBIDDEN","message":"Resource not accessible"}]}`)

	_, err := c.CanWriteProject(t.Context(), "PVT_1")
	if !errors.Is(err, port.ErrForbidden) {
		t.Fatalf("CanWriteProject() = %v, want port.ErrForbidden", err)
	}
}

// PAT を持つクライアントが、リダイレクトの検査（baseurl.KeepWithinOrigin）を
// 通していること。同じホストの http への移動は net/http が止めないので、通し
// 忘れると PAT が平文で出る。
func TestNew_DoesNotCarryTokenAcrossRedirect(t *testing.T) {
	t.Parallel()

	var sent []string
	c, err := github.New(github.Config{
		BaseURL: "https://api.example.test",
		Token:   testToken,
		HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			sent = append(sent, r.URL.String())
			return &http.Response{
				StatusCode: http.StatusPermanentRedirect,
				Header:     http.Header{"Location": {"http://api.example.test/graphql"}},
				Body:       http.NoBody,
				Request:    r,
			}, nil
		})},
	})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	_, err = c.ListRepositories(t.Context())
	if err == nil {
		t.Fatal("ListRepositories() = nil, want error")
	}
	if strings.Contains(err.Error(), testToken) {
		t.Errorf("error leaks the token: %v", err)
	}
	if len(sent) != 1 {
		t.Errorf("sent = %v, want 最初の 1 回だけ", sent)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
