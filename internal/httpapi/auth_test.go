package httpapi_test

import (
	"bytes"
	"context"
	"database/sql"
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

// newAuthRouter は認証つきのルーターを返す。
// provider が nil なら認証を設定しない構成になる。
func newAuthRouter(
	t *testing.T, provider port.IdentityProvider,
) (*gin.Engine, port.SessionRepository) {
	t.Helper()

	deps, sessions, _ := newAuthDeps(t, provider)
	return httpapi.NewRouter(deps), sessions
}

// testAllowedSubjects はテストのルーターがログインを通す相手。
//
// 本番の組み立て口は 1 人しか通さない（#492）。ここで複数を通すのは、2 人目の
// ログインを要るテストがあるため（usecase.NewAuthService の doc）。
// stubProvider の既定の利用者（42）、signInAs で入る利用者（1・2）、
// otherUserProvider（99）。**通さない相手のテストはこれ以外の番号を使う。**
var testAllowedSubjects = []string{"42", "1", "2", "99"}

// newAuthDeps は newAuthRouter の組み立てを返す。認可サーバー（ADR 0076）を
// 足したルーターを作るのに、同じ組み立てから始める。
func newAuthDeps(
	t *testing.T, provider port.IdentityProvider,
) (httpapi.Deps, port.SessionRepository, *sql.DB) {
	t.Helper()

	db := openTempDB(t)
	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	deps, sessions := authDepsOn(t, db, provider, testAllowedSubjects)
	return deps, sessions, db
}

// authDepsOn は db の上に組み立てる。provider が nil なら認証を設定しない構成。
//
// 同じ DB に、通す相手だけを変えた別の組み立てを作るのに使う（設定を変えて
// 再起動したのと同じ）。
func authDepsOn(
	t *testing.T, db *sql.DB, provider port.IdentityProvider, allowed []string,
) (httpapi.Deps, port.SessionRepository) {
	t.Helper()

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
		deps.Auth = usecase.NewAuthService(provider, sessions, allowed)
	}

	return deps, sessions
}

// login は実際にログインを通し、セッション cookie を返す。
func signIn(t *testing.T, r *gin.Engine) *http.Cookie {
	t.Helper()

	rec := do(t, r, http.MethodPost, "/api/auth/login", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("login: %d %s", rec.Code, rec.Body)
	}

	authorizeURL := decodeOK[map[string]any](t, rec)["authorizeUrl"].(string)
	u, err := url.Parse(authorizeURL)
	if err != nil {
		t.Fatalf("parse authorize url: %v", err)
	}
	state := u.Query().Get("state")

	rec = do(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, nil)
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

// signInAs は identity を差し替えてログインし、cookie を返す。
//
// 2 人目のログインを要るテスト（MCP の許可が利用者ごとに分かれること、ボードを
// 所有者で絞ること）が使う。通す相手は testAllowedSubjects に入れておく。
func signInAs(
	t *testing.T, r *gin.Engine, p *stubProvider, subject, login string,
) *http.Cookie {
	t.Helper()

	p.identity = &port.Identity{
		Provider: "github", Subject: subject, Login: login, DisplayName: login,
	}
	return signIn(t, r)
}

// createBoardAs はログイン済みの利用者としてボードを 1 枚作り、ID を返す。
//
// cookie を取らない createBoard（router_test.go）とは別に持つ。誰が作ったのかが
// 要るテストが使う。
func createBoardAs(t *testing.T, r *gin.Engine, cookie *http.Cookie, name string) string {
	t.Helper()

	rec := doJSON(t, r, http.MethodPost, "/api/boards", cookie, newBoardBody(name))
	if rec.Code != http.StatusCreated {
		t.Fatalf("createBoard: %d %s", rec.Code, rec.Body)
	}

	id, _ := decode[map[string]any](t, rec)["id"].(string)
	if id == "" {
		t.Fatalf("id が返っていない: %s", rec.Body)
	}
	return id
}

// doJSON は cookie と JSON ボディを付けてリクエストする。
//
// 既存の do はボディを取るが cookie を取らず、withCookie は逆。両方要るテストが
// 使う。
func doJSON(
	t *testing.T, r *gin.Engine, method, path string, cookie *http.Cookie, body any,
) *httptest.ResponseRecorder {
	t.Helper()

	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}

	req := httptest.NewRequestWithContext(t.Context(), method, path, bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	// httptest の既定の Host は example.com。指定を忘れると origin.go が 403 で
	// 弾く。
	req.Host = loopbackHost
	if cookie != nil {
		req.AddCookie(cookie)
	}

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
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

func TestCallback_RejectsReusedState(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	rec := do(t, r, http.MethodPost, "/api/auth/login", nil)
	authorizeURL := decodeOK[map[string]any](t, rec)["authorizeUrl"].(string)
	u, _ := url.Parse(authorizeURL)
	state := u.Query().Get("state")

	if rec = do(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, nil); rec.Code != http.StatusFound {
		t.Fatalf("1 回目: %d %s", rec.Code, rec.Body)
	}
	// 2 回目はセッションを張らずに画面へ戻す。
	rec = do(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+state, nil)
	if rec.Code != http.StatusFound {
		t.Fatalf("2 回目: %d %s, want 302", rec.Code, rec.Body)
	}
	if got := rec.Header().Get("Location"); got != "/?login=failed" {
		t.Errorf("2 回目の Location = %q, want /?login=failed", got)
	}
	for _, c := range rec.Result().Cookies() {
		if c.Name == "etoki_session" && c.Value != "" {
			t.Error("使い回した state でセッションを張っている")
		}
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

			rec := do(t, r, http.MethodPost, "/api/auth/login", nil)
			authorizeURL := decodeOK[map[string]any](t, rec)["authorizeUrl"].(string)
			u, _ := url.Parse(authorizeURL)

			rec = do(t, r, http.MethodGet,
				"/api/auth/callback?code=c1&state="+u.Query().Get("state"), nil)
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

	// 7 は testAllowedSubjects に無い。
	provider := &stubProvider{identity: &port.Identity{
		Provider: "github", Subject: "7", Login: "mallory", DisplayName: "Mallory",
	}}
	r, _ := newAuthRouter(t, provider)

	rec := do(t, r, http.MethodPost, "/api/auth/login",
		map[string]string{"returnTo": "/?board=board-1"})
	if rec.Code != http.StatusOK {
		t.Fatalf("login: %d %s", rec.Code, rec.Body)
	}
	u, err := url.Parse(decodeOK[map[string]any](t, rec)["authorizeUrl"].(string))
	if err != nil {
		t.Fatalf("parse authorize url: %v", err)
	}

	rec = do(t, r, http.MethodGet, "/api/auth/callback?code=c1&state="+u.Query().Get("state"), nil)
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

// state の発行は書き込み。GET にすると外部ページの <img> から叩ける。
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
	expired := usecase.NewAuthService(&stubProvider{}, sessions, testAllowedSubjects,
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
// 所有者による分離（ADR 0016）
// ---------------------------------------------------------------------------

// もう 1 人分のセッションを作る。stubProvider は毎回同じ利用者を返すので、
// 別の subject を返すものを差し替えて使う。
type otherUserProvider struct{ stubProvider }

func (p *otherUserProvider) Exchange(context.Context, string, string) (port.Identity, error) {
	return port.Identity{
		Provider: "github", Subject: "99", Login: "hubot", DisplayName: "Hubot",
	}, nil
}

// ログインした A が、B のボード ID を知っていても触れないこと。
// 認証だけ入れて認可を入れないのは、鍵をかけずに受付を置いたのと同じ。
func TestBoards_AreIsolatedBetweenUsers(t *testing.T) {
	t.Parallel()

	db := openTempDB(t)
	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	boards := sqlite.NewBoardRepository(db)
	mappings := sqlite.NewMappingRepository(db)
	sessions := sqlite.NewSessionRepository(db)

	// 同じ DB に向いた 2 つのルーター。利用者だけが違う。
	newFor := func(provider port.IdentityProvider) *gin.Engine {
		return httpapi.NewRouter(httpapi.Deps{
			Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
			Annotations: usecase.NewAnnotationService(boards, mappings),
			Auth:        usecase.NewAuthService(provider, sessions, testAllowedSubjects),
		})
	}

	alice, bob := newFor(&stubProvider{}), newFor(&otherUserProvider{})
	aliceCookie, bobCookie := signIn(t, alice), signIn(t, bob)

	rec := doWithCookie(t, alice, http.MethodPost, "/api/boards",
		newBoardBody("アリスのボード"), aliceCookie)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}
	boardID, _ := decode[map[string]any](t, rec)["id"].(string)

	// 一覧に出ない。
	list := decode[[]map[string]any](t,
		withCookie(t, bob, http.MethodGet, "/api/boards", bobCookie))
	if len(list) != 0 {
		t.Errorf("他人のボードが一覧に出ている: %+v", list)
	}

	// ID を知っていても 404。403 にしないのは、ID の総当たりで存在を
	// 確かめられるようにしないため。
	if rec = withCookie(t, bob, http.MethodGet, "/api/boards/"+boardID, bobCookie); rec.Code != http.StatusNotFound {
		t.Errorf("GET /api/boards/{id} = %d, want 404", rec.Code)
	}

	// 書き換えもできない。ここは Find を通らない経路。
	// 版は正しい形で送る。基準の欠落で 400 になると、メンバーシップの判定を
	// 通っていないまま緑になる。
	rec = doWithCookie(t, bob, http.MethodPut, "/api/boards/"+boardID+"/scene",
		saveSceneBody(`{"type":"excalidraw","elements":[],"appState":{}}`, fixedTime), bobCookie)
	if rec.Code != http.StatusNotFound {
		t.Errorf("PUT scene = %d, want 404 (%s)", rec.Code, rec.Body)
	}

	// 作成先も設定できない。
	rec = doWithCookie(t, bob, http.MethodPut, "/api/boards/"+boardID+"/target",
		map[string]string{"repositoryOwner": "evil", "repositoryName": "r", "projectId": "PVT_x"},
		bobCookie)
	if rec.Code != http.StatusNotFound {
		t.Errorf("PUT target = %d, want 404 (%s)", rec.Code, rec.Body)
	}

	// 注釈の状態も見えない。
	if rec = withCookie(t, bob, http.MethodGet, "/api/boards/"+boardID+"/annotations", bobCookie); rec.Code != http.StatusNotFound {
		t.Errorf("GET annotations = %d, want 404", rec.Code)
	}

	// 本人には見える。分離できていることと、壊れていることを区別する。
	if rec = withCookie(t, alice, http.MethodGet, "/api/boards/"+boardID, aliceCookie); rec.Code != http.StatusOK {
		t.Errorf("所有者本人が見られない: %d (%s)", rec.Code, rec.Body)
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

// ログイン後の戻り先は state と一緒に保存したもの（ADR 0059）。ここが "/" に
// 固定されると、セッションが切れて入り直した人は開いていたボードを探し直す。
func TestCallback_RedirectsToSavedReturnTo(t *testing.T) {
	t.Parallel()

	r, _ := newAuthRouter(t, &stubProvider{})

	rec := do(t, r, http.MethodPost, "/api/auth/login",
		map[string]string{"returnTo": "/?board=board-1"})
	if rec.Code != http.StatusOK {
		t.Fatalf("login: %d %s", rec.Code, rec.Body)
	}
	u, err := url.Parse(decodeOK[map[string]any](t, rec)["authorizeUrl"].(string))
	if err != nil {
		t.Fatalf("parse authorize url: %v", err)
	}

	rec = do(t, r, http.MethodGet,
		"/api/auth/callback?code=c1&state="+u.Query().Get("state"), nil)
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

	rec := do(t, r, http.MethodPost, "/api/auth/login", nil)
	u, err := url.Parse(decodeOK[map[string]any](t, rec)["authorizeUrl"].(string))
	if err != nil {
		t.Fatalf("parse authorize url: %v", err)
	}

	rec = do(t, r, http.MethodGet,
		"/api/auth/callback?code=c1&state="+u.Query().Get("state"), nil)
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
