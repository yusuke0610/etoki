package github_test

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	githubauth "github.com/yusuke0610/etoki/internal/adapter/auth/github"
	"github.com/yusuke0610/etoki/port"
)

const (
	testClientID      = "Iv1.testclientid"
	testClientSecret  = "secret_must_not_leak"
	testAllowedUserID = "583231"
)

// capturedRequest は 1 回分のリクエスト。
type capturedRequest struct {
	Path   string
	Header http.Header
	Form   url.Values
}

// recorder は受け取ったリクエストを記録する。
//
// httptest のハンドラはサーバーの goroutine で走る。テスト側の goroutine が
// そのまま読むと競合するので、mutex で挟む。いまは逐次にしか呼ばないが、
// 並行に叩くケースを足したときに黙って壊れないようにしておく。
type recorder struct {
	mu  sync.Mutex
	all []capturedRequest
}

func (rec *recorder) add(req capturedRequest) {
	rec.mu.Lock()
	defer rec.mu.Unlock()

	rec.all = append(rec.all, req)
}

// requests は記録の写しを返す。中身を渡すと呼び出し側で競合が戻る。
func (rec *recorder) requests() []capturedRequest {
	rec.mu.Lock()
	defer rec.mu.Unlock()

	return append([]capturedRequest(nil), rec.all...)
}

// newProvider は決められた応答を返すサーバーに向いた Provider を返す。
//
// path ごとに応答を差し替える。トークン交換と利用者取得でホストが違うので、
// 1 つのサーバーで両方を受ける。
func newProvider(t *testing.T, responses map[string]string) (*githubauth.Provider, *recorder) {
	t.Helper()

	rec := &recorder{}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		req := capturedRequest{Path: r.URL.Path, Header: r.Header.Clone()}
		if r.Method == http.MethodPost {
			raw, _ := io.ReadAll(r.Body)
			req.Form, _ = url.ParseQuery(string(raw))
		}
		rec.add(req)

		body, ok := responses[r.URL.Path]
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("content-type", "application/json")
		_, _ = io.WriteString(w, body)
	}))
	t.Cleanup(srv.Close)

	p, err := githubauth.New(githubauth.Config{
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		AllowedUserID: testAllowedUserID,
		AuthBaseURL:   srv.URL,
		APIBaseURL:    srv.URL,
	})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	return p, rec
}

func TestNew_RequiresClientCredentials(t *testing.T) {
	t.Parallel()

	for name, cfg := range map[string]githubauth.Config{
		"どちらも無い":       {},
		"secret が無い":   {ClientID: testClientID, AllowedUserID: testAllowedUserID},
		"clientID が無い": {ClientSecret: testClientSecret, AllowedUserID: testAllowedUserID},
		// 通す相手だけを書いた状態。認証の設定が抜けたことを、相手を決めた
		// つもりのまま見落とさない（#492）。
		"通す利用者だけ": {AllowedUserID: testAllowedUserID},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			if _, err := githubauth.New(cfg); !errors.Is(err, githubauth.ErrClientCredentials) {
				t.Fatalf("New() = %v, want ErrClientCredentials", err)
			}
		})
	}
}

// 通す相手を決めずに認証だけを設定すると、誰でもログインできた頃に戻る
// （#492）。起動で落とす。
func TestNew_RequiresAllowedUserID(t *testing.T) {
	t.Parallel()

	_, err := githubauth.New(githubauth.Config{ClientID: testClientID, ClientSecret: testClientSecret})
	if !errors.Is(err, githubauth.ErrAllowedUserID) {
		t.Fatalf("New() = %v, want ErrAllowedUserID", err)
	}
	if !strings.Contains(err.Error(), githubauth.EnvAllowedUserID) {
		t.Errorf("何を設定すればよいかが出ていない: %v", err)
	}
}

// 照らすのは Identity.Subject（`%d`）との文字列の一致。形の違う値を受けると、
// 誰もログインできないまま起動する。直さずに弾く。
func TestNew_RejectsMalformedAllowedUserID(t *testing.T) {
	t.Parallel()

	for _, raw := range []string{
		"0", "-1", "+1", "01", " 1", "1 ", "1.0", "abc", "octocat",
		// int64 に収まらない。
		"99999999999999999999",
	} {
		t.Run(raw, func(t *testing.T) {
			t.Parallel()

			_, err := githubauth.New(githubauth.Config{
				ClientID: testClientID, ClientSecret: testClientSecret, AllowedUserID: raw,
			})
			if !errors.Is(err, githubauth.ErrAllowedUserID) {
				t.Fatalf("New(%q) = %v, want ErrAllowedUserID", raw, err)
			}
		})
	}
}

// 形を確かめた値をそのまま渡す。照らすのはユースケース層。
func TestNew_KeepsAllowedSubject(t *testing.T) {
	t.Parallel()

	p, _ := newProvider(t, nil)
	if got := p.AllowedSubject(); got != testAllowedUserID {
		t.Errorf("AllowedSubject() = %q, want %q", got, testAllowedUserID)
	}
}

// どれか 1 つでも設定した状態を「使うつもり」とみなす。使わないつもりなら全部空になる。
func TestConfig_Configured(t *testing.T) {
	t.Parallel()

	if (githubauth.Config{}).Configured() {
		t.Error("空の Config が Configured")
	}
	if !(githubauth.Config{ClientID: "x"}).Configured() {
		t.Error("片方だけの Config が Configured でない")
	}
	if !(githubauth.Config{AllowedUserID: testAllowedUserID}).Configured() {
		t.Error("通す利用者だけの Config が Configured でない")
	}
}

// 環境変数の名前は README と usage にも載る。読む側の名前をここで固定する。
func TestConfigFromEnv(t *testing.T) {
	t.Setenv(githubauth.EnvClientID, testClientID)
	t.Setenv(githubauth.EnvClientSecret, testClientSecret)
	t.Setenv(githubauth.EnvAllowedUserID, testAllowedUserID)

	want := githubauth.Config{
		ClientID: testClientID, ClientSecret: testClientSecret, AllowedUserID: testAllowedUserID,
	}
	if got := githubauth.ConfigFromEnv(); got != want {
		t.Errorf("ConfigFromEnv() = %+v, want %+v", got, want)
	}
}

// GitHub App は scope を要求しない。権限は App の設定で決まる。
func TestAuthorizeURL(t *testing.T) {
	t.Parallel()

	p, _ := newProvider(t, nil)

	raw := p.AuthorizeURL("state-1", "http://127.0.0.1:5173/api/auth/callback")
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}

	q := u.Query()
	if q.Get("client_id") != testClientID {
		t.Errorf("client_id = %q", q.Get("client_id"))
	}
	if q.Get("state") != "state-1" {
		t.Errorf("state = %q", q.Get("state"))
	}
	if q.Get("redirect_uri") != "http://127.0.0.1:5173/api/auth/callback" {
		t.Errorf("redirect_uri = %q", q.Get("redirect_uri"))
	}
	if q.Has("scope") {
		t.Error("scope を要求している。GitHub App の権限は App の設定で決まる")
	}
	if !strings.HasSuffix(u.Path, "/login/oauth/authorize") {
		t.Errorf("path = %q", u.Path)
	}
}

func TestExchange(t *testing.T) {
	t.Parallel()

	p, got := newProvider(t, map[string]string{
		"/login/oauth/access_token": `{"access_token":"ghu_1","refresh_token":"ghr_1",
			"expires_in":28800,"refresh_token_expires_in":15811200,"token_type":"bearer"}`,
		"/user": `{"id":583231,"login":"octocat","name":"The Octocat"}`,
	})

	id, err := p.Exchange(t.Context(), "code-1", "http://127.0.0.1/api/auth/callback")
	if err != nil {
		t.Fatalf("Exchange() = %v", err)
	}

	// login は改名で変わる。同定に使えるのは id だけ。
	if id.Subject != "583231" {
		t.Errorf("Subject = %q, want 583231", id.Subject)
	}
	if id.Login != "octocat" || id.DisplayName != "The Octocat" {
		t.Errorf("Identity = %+v", id)
	}
	if id.Provider != githubauth.ProviderName {
		t.Errorf("Provider = %q, want %q", id.Provider, githubauth.ProviderName)
	}

	form := got.requests()[0].Form
	if form.Get("code") != "code-1" || form.Get("client_secret") != testClientSecret {
		t.Errorf("トークン交換のフォーム = %v", form)
	}
	if auth := got.requests()[1].Header.Get("authorization"); auth != "Bearer ghu_1" {
		t.Errorf("利用者取得の authorization = %q", auth)
	}
}

// 名前を設定していない利用者は login を表示名にする。空欄にしない。
func TestExchange_FallsBackToLogin(t *testing.T) {
	t.Parallel()

	p, _ := newProvider(t, map[string]string{
		"/login/oauth/access_token": `{"access_token":"ghu_1"}`,
		"/user":                     `{"id":1,"login":"octocat","name":""}`,
	})

	id, err := p.Exchange(t.Context(), "code-1", "")
	if err != nil {
		t.Fatalf("Exchange() = %v", err)
	}
	if id.DisplayName != "octocat" {
		t.Errorf("DisplayName = %q, want octocat", id.DisplayName)
	}
}

// 失敗も HTTP 200 で返る。ステータスコードだけを見ると、空のトークンで進む。
func TestExchange_RejectsErrorBodyWith200(t *testing.T) {
	t.Parallel()

	p, _ := newProvider(t, map[string]string{
		"/login/oauth/access_token": `{"error":"incorrect_client_credentials",
			"error_description":"The client_id and/or client_secret passed are incorrect."}`,
	})

	_, err := p.Exchange(t.Context(), "code-1", "")
	if err == nil {
		t.Fatal("Exchange() = nil, want error")
	}
	if !strings.Contains(err.Error(), "incorrect_client_credentials") {
		t.Errorf("エラーに理由が含まれない: %v", err)
	}
}

// 使い切った code は再ログインで直る。sentinel に寄せて UI が案内できるようにする。
func TestExchange_MapsRecoverableErrorsToSentinel(t *testing.T) {
	t.Parallel()

	p, _ := newProvider(t, map[string]string{
		"/login/oauth/access_token": `{"error":"bad_verification_code"}`,
	})

	if _, err := p.Exchange(t.Context(), "code-1", ""); !errors.Is(err, port.ErrNotAuthenticated) {
		t.Fatalf("Exchange() = %v, want ErrNotAuthenticated", err)
	}
}

func TestExchange_RequiresCode(t *testing.T) {
	t.Parallel()

	p, got := newProvider(t, nil)

	if _, err := p.Exchange(t.Context(), "", ""); err == nil {
		t.Fatal("Exchange() = nil, want error")
	}
	if len(got.requests()) != 0 {
		t.Errorf("code が空なのにリクエストを送っている: %d 回", len(got.requests()))
	}
}

// client_secret がエラーに混ざると、ログや画面に出た時点で漏れる。
func TestDoesNotLeakClientSecret(t *testing.T) {
	t.Parallel()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		// 相手が送り返してくる可能性まで含めて確かめる。
		_, _ = io.WriteString(w, `{"message":"boom `+testClientSecret+`"}`)
	}))
	t.Cleanup(srv.Close)

	p, err := githubauth.New(githubauth.Config{
		ClientID:      testClientID,
		ClientSecret:  testClientSecret,
		AllowedUserID: testAllowedUserID,
		AuthBaseURL:   srv.URL,
		APIBaseURL:    srv.URL,
	})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	_, exchangeErr := p.Exchange(t.Context(), "code-1", "")
	if exchangeErr == nil {
		t.Fatal("Exchange() = nil, want error")
	}
	if strings.Contains(exchangeErr.Error(), testClientSecret) {
		t.Errorf("client secret が漏れている: %v", exchangeErr)
	}
}

// client_secret を送るトークン交換と、トークンを送る利用者の取得の両方が、
// リダイレクトの検査（baseurl.KeepWithinOrigin）を通していること。
func TestExchange_DoesNotCarrySecretsAcrossRedirect(t *testing.T) {
	t.Parallel()

	for name, redirectAt := range map[string]string{
		"トークン交換": "/login/oauth/access_token",
		"利用者の取得": "/user",
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			var plain []string
			p, err := githubauth.New(githubauth.Config{
				ClientID:      testClientID,
				ClientSecret:  testClientSecret,
				AllowedUserID: testAllowedUserID,
				AuthBaseURL:   "https://github.example.test",
				APIBaseURL:    "https://api.example.test",
				HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					if r.URL.Scheme != "https" {
						plain = append(plain, r.URL.String())
					}
					resp := &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{},
						Body:       io.NopCloser(strings.NewReader(`{"access_token":"ghu_x"}`)),
						Request:    r,
					}
					if r.URL.Path == redirectAt {
						resp.StatusCode = http.StatusPermanentRedirect
						resp.Header.Set("Location", "http://"+r.URL.Host+r.URL.Path)
						resp.Body = http.NoBody
					}
					return resp, nil
				})},
			})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			_, err = p.Exchange(t.Context(), "code", "https://etoki.example.test/api/auth/callback")
			if err == nil || !strings.Contains(err.Error(), "redirected to") {
				t.Errorf("Exchange() = %v, want リダイレクトを断るエラー", err)
			}
			if len(plain) != 0 {
				t.Errorf("http へ送っている: %v", plain)
			}
		})
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
