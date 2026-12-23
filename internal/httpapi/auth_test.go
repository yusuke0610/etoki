package httpapi_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// stubProvider は決められた利用者を返す IdentityProvider。
//
// identity を差し替えると別人としてログインできる。共有のテストで 2 人目が要る。
type stubProvider struct {
	exchangeErr error
	redirectURI string
	identity    *port.Identity
}

func (s *stubProvider) Name() string { return "github" }

func (s *stubProvider) AuthorizeURL(state, redirectURI string) string {
	return "https://github.test/login/oauth/authorize?state=" + state +
		"&redirect_uri=" + url.QueryEscape(redirectURI)
}

func (s *stubProvider) Exchange(_ context.Context, _, redirectURI string) (port.Identity, error) {
	s.redirectURI = redirectURI
	if s.exchangeErr != nil {
		return port.Identity{}, s.exchangeErr
	}
	if s.identity != nil {
		return *s.identity, nil
	}
	return port.Identity{
		Provider: "github", Subject: "42", Login: "octocat", DisplayName: "Octo Cat",
	}, nil
}

// testAllowedSubject はテストのルーターがログインを通す 1 人（#492）。
// stubProvider の既定の利用者と同じ。**通さない相手のテストは別の番号を使う。**
const testAllowedSubject = "42"

// newAuthRouter は認証つきのルーターを返す。
// provider が nil なら認証を設定しない構成になる。
func newAuthRouter(
	t *testing.T, provider port.IdentityProvider,
) (*gin.Engine, port.SessionRepository) {
	t.Helper()

	deps, sessions, _ := newAuthDeps(t, provider)
	return httpapi.NewRouter(deps), sessions
}

// newAuthDeps は newAuthRouter の組み立てと、その下の DB を返す。DB の障害を
// 起こすテスト（#515）が使う。
func newAuthDeps(
	t *testing.T, provider port.IdentityProvider,
) (httpapi.Deps, port.SessionRepository, *sql.DB) {
	t.Helper()

	db := openTempDB(t)
	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	boards := sqlite.NewBoardRepository(db)
	mappings := sqlite.NewMappingRepository(db)

	deps := httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		// GitHub は渡さない。権限の表示が GitHub 抜きでも動くこと自体が
		// 確かめたいこと（ADR 0017）。
		Access: usecase.NewBoardAccessService(boards, nil, nil),
	}

	var sessions port.SessionRepository
	if provider != nil {
		sessions = sqlite.NewSessionRepository(db)
		deps.Auth = usecase.NewAuthService(provider, sessions, testAllowedSubject)
	}

	return deps, sessions, db
}

// startLogin はログインを始め、発行された state と、ブラウザに持たせる cookie を返す。
func startLogin(t *testing.T, r *gin.Engine, body any) (string, *http.Cookie) {
	t.Helper()

	rec := do(t, r, http.MethodPost, "/api/auth/login", body)
	if rec.Code != http.StatusOK {
		t.Fatalf("login: %d %s", rec.Code, rec.Body)
	}

	u, err := url.Parse(decodeOK[map[string]any](t, rec)["authorizeUrl"].(string))
	if err != nil {
		t.Fatalf("parse authorize url: %v", err)
	}
	state := u.Query().Get("state")
	for _, c := range rec.Result().Cookies() {
		if state != "" && strings.HasSuffix(c.Name, state) {
			return state, c
		}
	}
	t.Fatalf("state = %q を持つ cookie が返っていない", state)
	return "", nil
}

// signIn は実際にログインを通し、セッション cookie を返す。
func signIn(t *testing.T, r *gin.Engine) *http.Cookie {
	t.Helper()

	state, login := startLogin(t, r, nil)
	rec := withCookie(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, login)
	if rec.Code != http.StatusFound {
		t.Fatalf("callback: %d %s", rec.Code, rec.Body)
	}

	for _, c := range rec.Result().Cookies() {
		if c.Name == "etoki_session" {
			return c
		}
	}
	t.Fatal("セッション cookie が返っていない")
	return nil
}

// withCookie は cookie を付けてリクエストする。
func withCookie(
	t *testing.T, r *gin.Engine, method, path string, cookie *http.Cookie,
) *httptest.ResponseRecorder {
	t.Helper()

	req := httptest.NewRequestWithContext(t.Context(), method, path, nil)
	req.Host = loopbackHost
	if cookie != nil {
		req.AddCookie(cookie)
	}

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

// 認証を設定していない構成は、これまでどおり素通し（ADR 0015）。
func TestSession_WithoutAuthConfigured(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, nil)

	got := decode[map[string]any](t, do(t, r, http.MethodGet, "/api/auth/session", nil))
	if got["authRequired"] != false {
		t.Errorf("authRequired = %v, want false", got["authRequired"])
	}

	// ログインを求めないので、API はそのまま使える。
	if rec := do(t, r, http.MethodGet, "/api/boards", nil); rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
}

// 未ログインでも 200。401 で伝えると、認証を設定していない構成の起動時にも
// 401 が出て、本当の失効と見分けがつかない。
func TestSession_UnauthenticatedIsStillOK(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	rec := do(t, r, http.MethodGet, "/api/auth/session", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}

	got := decode[map[string]any](t, rec)
	if got["authRequired"] != true || got["authenticated"] != false {
		t.Errorf("session = %+v", got)
	}
}

// セッションの応答もキャッシュさせない（CWE-525）。**未ログインと
// ログイン済みの両方を見る。** 認証の内側にだけ掛けると、`/api/auth` と
// 401 で返る経路がキャッシュに残り、同じプロファイルで利用者を
// 切り替えたときに前の応答が再利用されうる。
func TestAuthResponses_AreNotCached(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	// 未ログインのセッション。
	rec := do(t, r, http.MethodGet, "/api/auth/session", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("未ログインの Cache-Control = %q, want %q", got, "no-store")
	}

	// 弾かれた側にも掛かっていること。
	rec = do(t, r, http.MethodGet, "/api/boards", nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (%s)", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("401 の Cache-Control = %q, want %q", got, "no-store")
	}

	// ログイン済みのセッション。利用者の情報が載る側。
	cookie := signIn(t, r)
	rec = withCookie(t, r, http.MethodGet, "/api/auth/session", cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Errorf("ログイン済みの Cache-Control = %q, want %q", got, "no-store")
	}
}

func TestBoards_RequireLoginWhenAuthConfigured(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	rec := do(t, r, http.MethodGet, "/api/boards", nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401 (%s)", rec.Code, rec.Body)
	}
}

func TestLogin_ThenSessionReportsUser(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})
	cookie := signIn(t, r)

	got := decode[map[string]any](t, withCookie(t, r, http.MethodGet, "/api/auth/session", cookie))
	if got["authenticated"] != true {
		t.Fatalf("session = %+v", got)
	}

	user, _ := got["user"].(map[string]any)
	if user["login"] != "octocat" || user["displayName"] != "Octo Cat" {
		t.Errorf("user = %+v", user)
	}

	// ログインすれば API が通る。
	if rec := withCookie(t, r, http.MethodGet, "/api/boards", cookie); rec.Code != http.StatusOK {
		t.Errorf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
}

// cookie は JS から読めず、cross-site の POST では送られない形にする。
func TestLogin_CookieIsHardened(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})
	cookie := signIn(t, r)

	if !cookie.HttpOnly {
		t.Error("HttpOnly が付いていない")
	}
	if cookie.SameSite != http.SameSiteLaxMode {
		t.Errorf("SameSite = %v, want Lax", cookie.SameSite)
	}
	// 既定は http://127.0.0.1。常に Secure を付けると一部のブラウザで
	// 保存されず、原因の分からないログイン失敗になる。
	if cookie.Secure {
		t.Error("平文 HTTP なのに Secure が付いている")
	}
	if cookie.Path != "/" {
		t.Errorf("Path = %q, want /", cookie.Path)
	}
}

// コールバックは副作用を持つ GET。守るのは Origin ではなく state（ADR 0015）。
func TestCallback_RejectsUnknownState(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	// ブラウザのトップレベル遷移に JSON を返すと生のエラー本文が見えるので、
	// 画面に戻す。戻ればログイン画面が出て、やり直しの導線に繋がる。
	rec := do(t, r, http.MethodGet, "/api/auth/callback?code=c1&state=forged", nil)
	if rec.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302 (%s)", rec.Code, rec.Body)
	}
	// 黙って `/` に戻すと、ログイン画面が出直すだけで何が起きたのかが分からない（#515）。
	if got := rec.Header().Get("Location"); got != "/?login=failed" {
		t.Errorf("Location = %q, want /?login=failed", got)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == "etoki_session" && c.Value != "" {
			t.Error("state が通っていないのにセッションを張っている")
		}
	}
}

// 始めたブラウザの戻りだけを通す（ADR 0145）。state は URL に載るので、値を
// 知っているだけでは通さない。
func TestCallback_RejectsLoginStartedElsewhere(t *testing.T) {
	t.Parallel()

	for name, cookie := range map[string]func(mine, other *http.Cookie) *http.Cookie{
		"cookie が無い": func(_, _ *http.Cookie) *http.Cookie { return nil },
		"別のログインの cookie": func(_, other *http.Cookie) *http.Cookie {
			return other
		},
		"中身が壊れている": func(mine, _ *http.Cookie) *http.Cookie {
			return &http.Cookie{Name: mine.Name, Value: "!!!"}
		},
		"戻り先が書き換わっている": func(mine, _ *http.Cookie) *http.Cookie {
			return &http.Cookie{Name: mine.Name, Value: base64.RawURLEncoding.EncodeToString(
				[]byte("https://evil.example/"))}
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			provider := &stubProvider{}
			r, _ := newAuthRouter(t, provider)
			state, mine := startLogin(t, r, nil)
			_, other := startLogin(t, r, nil)

			rec := withCookie(t, r, http.MethodGet,
				"/api/auth/callback?code=c1&state="+state, cookie(mine, other))
			if rec.Code != http.StatusFound {
				t.Fatalf("status = %d, want 302 (%s)", rec.Code, rec.Body)
			}
			if got := rec.Header().Get("Location"); got != "/?login=failed" {
				t.Errorf("Location = %q, want /?login=failed", got)
			}
			if provider.redirectURI != "" {
				t.Error("照合を通っていないのに code を引き換えている")
			}
			for _, c := range rec.Result().Cookies() {
				if c.Name == "etoki_session" && c.Value != "" {
					t.Error("セッションを張っている")
				}
			}
		})
	}
}

// 戻ってきたら、結末によらず cookie を消す。残すと、戻りの URL を開き直した
// ときにもう一度引き換えに行く。
func TestCallback_ClearsLoginCookie(t *testing.T) {
	t.Parallel()

	for name, tc := range map[string]struct {
		query       string
		exchangeErr error
	}{
		"通った":        {query: "code=c1"},
		"引き換えに失敗した":  {query: "code=c1", exchangeErr: port.ErrNotAuthenticated},
		"認可で取り消した":   {query: "error=access_denied"},
		"code が無かった": {query: ""},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			r, _ := newAuthRouter(t, &stubProvider{exchangeErr: tc.exchangeErr})
			state, login := startLogin(t, r, nil)

			rec := withCookie(t, r, http.MethodGet,
				"/api/auth/callback?"+tc.query+"&state="+state, login)
			for _, c := range rec.Result().Cookies() {
				// Path が違うと、ブラウザは別の cookie として扱い、消えない。
				if c.Name == login.Name && c.MaxAge < 0 && c.Path == login.Path {
					return
				}
			}
			t.Errorf("cookie を消していない: %v", rec.Result().Cookies())
		})
	}
}

// ログインの外から何度始められても、本人が入れる（ADR 0145）。**始めたことを
// サーバーが覚えない**ので、使い切られる枠が無い。
func TestLogin_CannotBeExhaustedByOthers(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	// 本人が認可の画面にいるあいだに、他人が大量に始める。
	state, login := startLogin(t, r, map[string]string{"returnTo": "/?board=board-1"})
	for range 1000 {
		startLogin(t, r, nil)
	}

	rec := withCookie(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, login)
	if got := rec.Header().Get("Location"); rec.Code != http.StatusFound || got != "/?board=board-1" {
		t.Errorf("先に始めていたログイン = %d %q, want 302 /?board=board-1", rec.Code, got)
	}
	// あとから始めても入れる。
	signIn(t, r)
}

// 2 つのタブで始めても、どちらも戻れる。cookie の名前が 1 つだと、先に始めた
// ほうが後のもので上書きされる。
func TestLogin_TwoTabsBothComplete(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})
	stateA, a := startLogin(t, r, map[string]string{"returnTo": "/?board=a"})
	stateB, b := startLogin(t, r, map[string]string{"returnTo": "/?board=b"})

	for _, tab := range []struct{ state, want string }{{stateA, "/?board=a"}, {stateB, "/?board=b"}} {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
			"/api/auth/callback?code=c1&state="+tab.state, nil)
		req.Host = loopbackHost
		// ブラウザは同じ Path の cookie を全部送る。
		req.AddCookie(a)
		req.AddCookie(b)
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)

		if got := rec.Header().Get("Location"); got != tab.want {
			t.Errorf("Location = %q, want %q", got, tab.want)
		}
	}
}

// 始めたログインの cookie も、JS から読めず、要る口にだけ送られる形にする。
func TestLogin_PendingCookieIsHardened(t *testing.T) {
	t.Parallel()

	for name, publicURL := range map[string]string{"http": "", "https": "https://etoki.example.test"} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			deps, _, _ := newAuthDeps(t, &stubProvider{})
			deps.PublicURL = publicURL
			r := httpapi.NewRouter(deps)
			// 戻るときは、始めたログインすべての cookie が一緒に送られる。いちばん
			// 長い戻り先で 10 個並べても、プロキシのヘッダの上限に多い 8 KB に
			// 収まることを見る。
			longest := "/" + strings.Repeat("a", usecase.MaxReturnToBytes-1)
			_, login := startLogin(t, r, map[string]string{"returnTo": longest})

			if !login.HttpOnly {
				t.Error("HttpOnly が付いていない")
			}
			if login.SameSite != http.SameSiteLaxMode {
				t.Errorf("SameSite = %v, want Lax", login.SameSite)
			}
			if want := publicURL != ""; login.Secure != want {
				t.Errorf("Secure = %v, want %v", login.Secure, want)
			}
			if login.Path != "/api/auth/callback" {
				t.Errorf("Path = %q, want /api/auth/callback", login.Path)
			}
			if login.MaxAge != int(usecase.StateTTL.Seconds()) {
				t.Errorf("MaxAge = %d, want StateTTL", login.MaxAge)
			}
			if sent := 10 * len(login.Name+"="+login.Value+"; "); sent > 8<<10 {
				t.Errorf("10 個並べた cookie が %d バイトある, want 8 KB 以下", sent)
			}
		})
	}
}

// 認可からの正しい遷移なら code と state は必ず付く。無いのは直接叩かれた場合。
func TestCallback_RejectsMissingParameters(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	for _, query := range []string{"", "?code=c1", "?state=s1"} {
		rec := do(t, r, http.MethodGet, "/api/auth/callback"+query, nil)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("callback%q = %d, want 400", query, rec.Code)
		}
	}
}

// 引き換えそのものが失敗した場合も画面に戻す。**sentinel を名乗らない失敗**
// （GitHub の 5xx・通信の失敗）も JSON にしない（#515）。ブラウザのトップレベル
// 遷移なので、JSON を返すと生のエラー本文が出る。
func TestCallback_RedirectsWhenExchangeFails(t *testing.T) {
	t.Parallel()

	for name, exchangeErr := range map[string]error{
		"認証できなかった": port.ErrNotAuthenticated,
		"名乗らない失敗":  errors.New("github: 502 bad gateway"),
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			provider := &stubProvider{exchangeErr: exchangeErr}
			r, _ := newAuthRouter(t, provider)

			state, login := startLogin(t, r, nil)
			rec := withCookie(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, login)
			if rec.Code != http.StatusFound {
				t.Fatalf("status = %d, want 302 (%s)", rec.Code, rec.Body)
			}
			if got := rec.Header().Get("Location"); got != "/?login=failed" {
				t.Errorf("Location = %q, want /?login=failed", got)
			}
			for _, c := range rec.Result().Cookies() {
				if c.Name == "etoki_session" && c.Value != "" {
					t.Error("引き換えに失敗したのにセッションを張っている")
				}
			}
		})
	}
}

// 認可の画面から `error` 付きで戻されたら、code が無くても 400 にしない（#515）。
// GitHub は取り消しを `error=access_denied` で返し、code を付けない。取り消しは
// 自分の操作なので失敗とは分けて戻す。ほかの値は失敗として戻す。
func TestCallback_RedirectsWhenAuthorizationReturnsError(t *testing.T) {
	t.Parallel()

	for query, want := range map[string]string{
		"?error=access_denied&state=s1":         "/?login=cancelled",
		"?error=access_denied":                  "/?login=cancelled",
		"?error=redirect_uri_mismatch&state=s1": "/?login=failed",
		"?error=access_denied&code=c1&state=s1": "/?login=cancelled",
		"?error=application_suspended&state=s1": "/?login=failed",
	} {
		t.Run(query, func(t *testing.T) {
			t.Parallel()

			provider := &stubProvider{}
			r, _ := newAuthRouter(t, provider)

			rec := do(t, r, http.MethodGet, "/api/auth/callback"+query, nil)
			if rec.Code != http.StatusFound {
				t.Fatalf("status = %d, want 302 (%s)", rec.Code, rec.Body)
			}
			if got := rec.Header().Get("Location"); got != want {
				t.Errorf("Location = %q, want %q", got, want)
			}
			// `error` が付いていたら code があっても引き換えない。
			if provider.redirectURI != "" {
				t.Error("error 付きの戻りで code を引き換えている")
			}
			for _, c := range rec.Result().Cookies() {
				if c.Name == "etoki_session" && c.Value != "" {
					t.Error("error 付きの戻りでセッションを張っている")
				}
			}
		})
	}
}

// 通さない相手は、セッションを張らずに理由つきで画面へ戻す（#492）。黙って `/`
// に戻すと、ログイン画面が出直すだけで何が起きたのかが分からない。**ログインを
// 始めたときの戻り先にも行かせない。** 戻り先の画面はログインしていないと開けない。
func TestCallback_RedirectsWithReasonWhenUserNotAllowed(t *testing.T) {
	t.Parallel()

	// 7 は testAllowedSubject ではない。
	provider := &stubProvider{identity: &port.Identity{
		Provider: "github", Subject: "7", Login: "mallory", DisplayName: "Mallory",
	}}
	r, _ := newAuthRouter(t, provider)

	state, login := startLogin(t, r, map[string]string{"returnTo": "/?board=board-1"})
	rec := withCookie(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, login)
	if rec.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302 (%s)", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Location"); got != "/?login=denied" {
		t.Errorf("Location = %q, want /?login=denied", got)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == "etoki_session" && c.Value != "" {
			t.Error("通さない相手にセッションを張っている")
		}
	}
}

// 始めたログインを cookie に持たせる。GET にすると外部ページの <img> から叩ける。
func TestLogin_IsNotReachableByGet(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	rec := do(t, r, http.MethodGet, "/api/auth/login", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404（GET は生やさない）", rec.Code)
	}
}

// 本文が `/api` の入口の上限に当たったら、ほかの口と同じく 413 で返す
// （`.claude/rules/api-contract.md`）。400 にすると、同じ「大きすぎる」が口に
// よって割れる。
func TestLogin_RejectsOversizedBodyAs413(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	huge := strings.Repeat("a", 64<<10)
	rec := do(t, r, http.MethodPost, "/api/auth/login", map[string]string{"returnTo": huge})
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413 (%s)", rec.Code, rec.Body)
	}
	if code := decode[apitypes.ErrorResponse](t, rec).Code; code != apitypes.ErrorCodeRequestTooLarge {
		t.Errorf("code = %q, want %q", code, apitypes.ErrorCodeRequestTooLarge)
	}
}

// redirect_uri はリクエストの Host から組む。make dev では Vite が Host を
// 書き換えずに転送するので、これで :5173 になる。
func TestLogin_BuildsRedirectURIFromHost(t *testing.T) {
	t.Parallel()

	provider := &stubProvider{}
	r, _ := newAuthRouter(t, provider)

	rec := do(t, r, http.MethodPost, "/api/auth/login", nil)
	authorizeURL := decodeOK[map[string]any](t, rec)["authorizeUrl"].(string)

	want := "http://" + loopbackHost + "/api/auth/callback"
	if !strings.Contains(authorizeURL, url.QueryEscape(want)) {
		t.Errorf("authorizeUrl に %q が含まれない: %s", want, authorizeURL)
	}
}

func TestLogout(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})
	cookie := signIn(t, r)

	rec := withCookie(t, r, http.MethodPost, "/api/auth/logout", cookie)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204 (%s)", rec.Code, rec.Body)
	}

	// 破棄されたので、同じ cookie ではもう通らない。
	if rec = withCookie(t, r, http.MethodGet, "/api/boards", cookie); rec.Code != http.StatusUnauthorized {
		t.Errorf("status = %d, want 401", rec.Code)
	}
}

func TestLogout_WithoutSessionIsNoContent(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	if rec := do(t, r, http.MethodPost, "/api/auth/logout", nil); rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204", rec.Code)
	}
}

// listSessions は一覧を引き、200 であることを確かめてから読む。
func listSessions(t *testing.T, r *gin.Engine, cookie *http.Cookie) []apitypes.AuthSession {
	t.Helper()

	rec := withCookie(t, r, http.MethodGet, "/api/auth/sessions", cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("sessions: status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	return decode[apitypes.AuthSessionList](t, rec).Sessions
}

// ログイン中のセッションを一覧にし、ほかをまとめて切れる（#570）。なくした
// 端末に残ったセッションを、手元から切るための口。**押した側のセッションは
// 残る。** 自分ごと切ると、押した直後に画面が未ログインに倒れる。
func TestSessions_ListThenLogoutOthers(t *testing.T) {
	t.Parallel()

	r, sessions := newAuthRouter(t, &stubProvider{})
	here := signIn(t, r)
	lost := signIn(t, r)

	got := listSessions(t, r, here)
	if len(got) != 2 {
		t.Fatalf("一覧 = %+v, want 2 本", got)
	}
	// いまのものが先頭で、印はそれだけに付く。
	if !got[0].Current || got[1].Current {
		t.Errorf("current = [%v %v], want [true false]", got[0].Current, got[1].Current)
	}
	// 時刻は保存した値そのもの。前後関係だけを見ると、片方を写し忘れても通る。
	for i, cookie := range []*http.Cookie{here, lost} {
		stored, err := sessions.FindSession(
			t.Context(), usecase.HashSessionToken(cookie.Value), time.Now(),
		)
		if err != nil {
			t.Fatalf("FindSession(%d): %v", i, err)
		}
		if !got[i].CreatedAt.Equal(stored.CreatedAt) || !got[i].ExpiresAt.Equal(stored.ExpiresAt) {
			t.Errorf("一覧[%d] = %v〜%v, want 保存した %v〜%v",
				i, got[i].CreatedAt, got[i].ExpiresAt, stored.CreatedAt, stored.ExpiresAt)
		}
	}

	rec := withCookie(t, r, http.MethodDelete, "/api/auth/sessions/others", here)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("logout others: status = %d, want 204 (%s)", rec.Code, rec.Body)
	}

	// 切ったほうはもう通らない。押したほうは通る。
	if rec := withCookie(t, r, http.MethodGet, "/api/boards", lost); rec.Code != http.StatusUnauthorized {
		t.Errorf("切ったセッション: status = %d, want 401", rec.Code)
	}
	if rec := withCookie(t, r, http.MethodGet, "/api/boards", here); rec.Code != http.StatusOK {
		t.Errorf("押したセッション: status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	if got := listSessions(t, r, here); len(got) != 1 || !got[0].Current {
		t.Errorf("切ったあとの一覧 = %+v, want いまのもの 1 本", got)
	}
}

// 一覧が返すのは時刻と「いまのものか」だけ（#570）。token のハッシュは DB が
// 漏れたときの守り（ADR 0015）で、画面に載せる理由が無い。**生成型に decode
// するだけでは足りない。** 知らないキーは捨てられるので、余計なものを載せても
// 通る。
func TestSessions_ReturnOnlyTimesAndCurrent(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})
	cookie := signIn(t, r)

	rec := withCookie(t, r, http.MethodGet, "/api/auth/sessions", cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	var raw struct {
		Sessions []map[string]any `json:"sessions"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(raw.Sessions) != 1 {
		t.Fatalf("一覧 = %v, want 1 本", raw.Sessions)
	}
	for key := range raw.Sessions[0] {
		switch key {
		case "createdAt", "expiresAt", "current":
		default:
			t.Errorf("一覧に %q が載っている: %v", key, raw.Sessions[0])
		}
	}
	if strings.Contains(rec.Body.String(), usecase.HashSessionToken(cookie.Value)) {
		t.Error("一覧に token のハッシュが載っている")
	}
}

// どちらの口もログインが要る。認証を設定していない構成では、張られた
// セッションが無いので 503 で「設定していない」と返す（ログインの開始と同じ）。
func TestSessions_RequireLogin(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		method, path string
	}{
		{http.MethodGet, "/api/auth/sessions"},
		{http.MethodDelete, "/api/auth/sessions/others"},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			t.Parallel()

			r, _ := newAuthRouter(t, &stubProvider{})
			rec := withCookie(t, r, tc.method, tc.path, nil)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("未ログイン: status = %d, want 401 (%s)", rec.Code, rec.Body)
			}
			if got := decode[apitypes.ErrorResponse](t, rec).Code; got != apitypes.ErrorCodeLoginRequired {
				t.Errorf("未ログイン: code = %q, want login_required", got)
			}

			r, _ = newAuthRouter(t, nil)
			rec = withCookie(t, r, tc.method, tc.path, nil)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("認証なしの構成: status = %d, want 503 (%s)", rec.Code, rec.Body)
			}
			if got := decode[apitypes.ErrorResponse](t, rec).Code; got != apitypes.ErrorCodeAuthNotConfigured {
				t.Errorf("認証なしの構成: code = %q, want auth_not_configured", got)
			}
		})
	}
}

// 失効したセッションは未ログインとして扱う。
// セッションを引くときに DB が失敗したら、未ログインに倒さず 500 にする（#515）。
// 倒すと保護された API は 401、`/api/auth/session` は「未ログイン」を返し、
// 画面はログインの画面に倒れる。DB の障害がログアウトに見え、ログインし直しても
// 直らない。**画面の配信とログインの口は止めない。** 止めると画面そのものが読めない。
func TestSession_ResolveFailureIsNotLoggedOut(t *testing.T) {
	t.Parallel()

	deps, _, db := newAuthDeps(t, &stubProvider{})
	r := httpapi.NewRouter(deps)
	cookie := signIn(t, r)

	// セッションの表を引けなくする。ログインの開始は別の表に書くので通る。
	if _, err := db.ExecContext(t.Context(), "DROP TABLE sessions"); err != nil {
		t.Fatalf("drop sessions: %v", err)
	}

	for _, path := range []string{"/api/auth/session", "/api/boards"} {
		rec := withCookie(t, r, http.MethodGet, path, cookie)
		if rec.Code != http.StatusInternalServerError {
			t.Fatalf("%s: status = %d, want 500 (%s)", path, rec.Code, rec.Body)
		}
		if got := decode[apitypes.ErrorResponse](t, rec).Code; got != apitypes.ErrorCodeInternal {
			t.Errorf("%s: code = %q, want internal", path, got)
		}
	}

	// ログインの開始は通る。ログインし直す口まで塞ぐと、直ったあとも入れない。
	rec := withCookie(t, r, http.MethodPost, "/api/auth/login", cookie)
	if rec.Code != http.StatusOK {
		t.Errorf("login: status = %d, want 200 (%s)", rec.Code, rec.Body)
	}

	// 画面の配信（NoRoute）は 500 にしない。
	rec = withCookie(t, r, http.MethodGet, "/", cookie)
	if rec.Code == http.StatusInternalServerError {
		t.Errorf("/: status = 500, 画面の配信まで止めている (%s)", rec.Body)
	}
}

func TestExpiredSessionIsRejected(t *testing.T) {
	t.Parallel()

	r, sessions := newAuthRouter(t, &stubProvider{})
	cookie := signIn(t, r)

	// 有効期間を跨いだ時刻から見ると解決できない。
	future := time.Now().Add(usecase.SessionTTL + time.Hour)
	expired := usecase.NewAuthService(&stubProvider{}, sessions, testAllowedSubject,
		usecase.WithAuthClock(func() time.Time { return future }))

	user, err := expired.Resolve(t.Context(), cookie.Value)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if user != nil {
		t.Errorf("失効したセッションが解決できている: %+v", user)
	}
}

// ---------------------------------------------------------------------------
// 所有者で絞らない（ADR 0124）
// ---------------------------------------------------------------------------

// ログインを有効にする前に作ったボードも、ログインした人にそのまま見えて
// 触れる。所有者で絞っていたころは、このボードが画面から消え、`etoki claim` で
// 引き受けるまで戻らなかった（ADR 0016）。
//
// 一覧・開く・保存・作成先・注釈の 5 つの口を通す。保存は Find を通らない
// 経路なので、引き当てを別に持っている。
func TestBoards_LoginSeesBoardsCreatedWithoutLogin(t *testing.T) {
	t.Parallel()

	db := openTempDB(t)
	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	boards := sqlite.NewBoardRepository(db)
	mappings := sqlite.NewMappingRepository(db)
	sessions := sqlite.NewSessionRepository(db)

	// 認証なしの構成で作ったボード。誰のものでもない。
	if err := boards.Create(t.Context(), port.Board{
		ID: "legacy", Name: "ログイン前のボード", Scene: `{"type":"excalidraw","elements":[],"appState":{}}`,
		CreatedAt: fixedTime, UpdatedAt: fixedTime,
	}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	r := httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		Auth:        usecase.NewAuthService(&stubProvider{}, sessions, testAllowedSubject),
	})
	cookie := signIn(t, r)

	rec := withCookie(t, r, http.MethodGet, "/api/boards", cookie)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/boards = %d (%s)", rec.Code, rec.Body)
	}
	list := decode[[]map[string]any](t, rec)
	if len(list) != 1 || list[0]["id"] != "legacy" {
		t.Errorf("一覧 = %+v, want legacy の 1 枚", list)
	}

	if rec = withCookie(t, r, http.MethodGet, "/api/boards/legacy", cookie); rec.Code != http.StatusOK {
		t.Errorf("GET /api/boards/{id} = %d, want 200 (%s)", rec.Code, rec.Body)
	}

	rec = doWithCookie(t, r, http.MethodPut, "/api/boards/legacy/scene",
		saveSceneBody(`{"type":"excalidraw","elements":[],"appState":{}}`, fixedTime), cookie)
	if rec.Code != http.StatusOK {
		t.Errorf("PUT scene = %d, want 200 (%s)", rec.Code, rec.Body)
	}

	rec = doWithCookie(t, r, http.MethodPut, "/api/boards/legacy/target",
		map[string]string{"repositoryOwner": "acme", "repositoryName": "web", "projectId": "PVT_1"},
		cookie)
	if rec.Code != http.StatusOK {
		t.Errorf("PUT target = %d, want 200 (%s)", rec.Code, rec.Body)
	}

	if rec = withCookie(t, r, http.MethodGet, "/api/boards/legacy/annotations", cookie); rec.Code != http.StatusOK {
		t.Errorf("GET annotations = %d, want 200 (%s)", rec.Code, rec.Body)
	}
}

// doWithCookie は本文つきで cookie を送る。
func doWithCookie(
	t *testing.T, r *gin.Engine, method, path string, body any, cookie *http.Cookie,
) *httptest.ResponseRecorder {
	t.Helper()

	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}

	req := httptest.NewRequestWithContext(t.Context(), method, path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Host = loopbackHost
	req.AddCookie(cookie)

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

// ログイン後の戻り先は state と一緒に持たせたもの（ADR 0059）。ここが "/" に
// 固定されると、セッションが切れて入り直した人は開いていたボードを探し直す。
func TestCallback_RedirectsToSavedReturnTo(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	state, login := startLogin(t, r, map[string]string{"returnTo": "/?board=board-1"})
	rec := withCookie(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, login)
	if rec.Code != http.StatusFound {
		t.Fatalf("status = %d, want 302 (%s)", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Location"); got != "/?board=board-1" {
		t.Errorf("Location = %q, want /?board=board-1", got)
	}
}

// 戻り先を送らなかったログインはこれまでどおり "/" に戻す。**戻り先を渡す
// 経路を足したことで、渡さない経路の挙動が変わらないことまで見る。**
func TestCallback_RedirectsToRootWithoutReturnTo(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	state, login := startLogin(t, r, nil)
	rec := withCookie(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, login)
	if got := rec.Header().Get("Location"); got != "/" {
		t.Errorf("Location = %q, want /", got)
	}
}

// 他所を指す戻り先は 400 で弾く。判定はユースケースにあるので、ここが見るのは
// 「弾かれた結果が 400 と invalid_input として境界に出ること」まで。
func TestLogin_RejectsForeignReturnTo(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	for _, returnTo := range []string{"https://evil.example/", "//evil.example/", "/\\evil.example/"} {
		rec := do(t, r, http.MethodPost, "/api/auth/login",
			map[string]string{"returnTo": returnTo})
		if rec.Code != http.StatusBadRequest {
			t.Errorf("login(returnTo=%q) = %d, want 400 (%s)", returnTo, rec.Code, rec.Body)
			continue
		}
		if code := decode[apitypes.ErrorResponse](t, rec).Code; code != apitypes.ErrorCodeInvalidInput {
			t.Errorf("login(returnTo=%q) の code = %q, want invalid_input", returnTo, code)
		}
	}
}
