package httpapi

import (
	"encoding/base64"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// sessionCookie はセッション token を載せる cookie の名前。
const sessionCookie = "etoki_session"

// loginCookiePrefix は始めたログイン（usecase.PendingLogin）を載せる cookie の
// 名前の頭。**state を後ろに付けて、ログインごとに分ける。** 1 つの名前にすると、
// 2 つのタブで始めたときに先に始めたほうが戻れない。
const loginCookiePrefix = "etoki_login_"

// callbackPath はコールバックのパス。redirect_uri の組み立てと、
// loginCookiePrefix の cookie を送らせる範囲にも使う。
const callbackPath = "/api/auth/callback"

// ログインを通せずに画面へ戻すときの行き先（#492 / #515）。
//
// **クエリの形は画面と揃える**（`web/src/app/location.ts` の `parseLoginReturn`）。
// 画面はこれを読んで理由を出し、URL から消す。コールバックはブラウザの
// トップレベル遷移なので JSON を返せない。返すと生のエラー本文が出る。黙って
// `/` に戻すと、ログイン画面が出直すだけで何が起きたのかが分からない。
const (
	// loginDeniedLocation は通さない相手だったとき（ADR 0105）。押し直しても
	// GitHub が同じアカウントで通して同じところへ戻るので、切り替えを促す。
	loginDeniedLocation = "/?login=denied"
	// loginCancelledLocation は認可の画面で取り消したとき。自分の操作なので、
	// 失敗とは分ける（やり直しやログの確認を促さない）。
	loginCancelledLocation = "/?login=cancelled"
	// loginFailedLocation はそれ以外の失敗（始めた記録が無い・code の引き換えの
	// 失敗・通信の失敗）。理由は画面に出さずログに残す。読むのはサーバーを
	// 動かしている本人（ADR 0108）。
	loginFailedLocation = "/?login=failed"
)

// authorizationDenied は、認可の画面で取り消したときに認証基盤が付けてくる
// `error` の値（RFC 6749 4.1.2.1）。GitHub も取り消しをこれで返す。
const authorizationDenied = "access_denied"

// getSession はログイン状態を返す。
//
// 未ログインでも 200。未ログインを 401 で伝えると、認証を設定していない構成の
// 起動時にも 401 が出て、本当の失効と見分けがつかなくなる（ADR 0015）。
// セッションを引けなかったときだけ 500（#515）。
func (h *handlers) getSession(c *gin.Context) {
	out := apitypes.SessionStatus{AuthRequired: h.auth != nil}
	if h.auth == nil {
		c.JSON(http.StatusOK, out)
		return
	}

	// 引けなかったのを「未ログイン」と答えると、画面はログインの画面に倒れる
	// （#515）。
	if sessionFailed(c) {
		failSession(c)
		return
	}

	// ミドルウェアが解決済みのものを使う。ここで引き直すと 2 回問い合わせる。
	if user, ok := currentUser(c); ok {
		out.Authenticated = true
		out.User = &apitypes.AuthUser{
			Provider:    user.Provider,
			Login:       user.Login,
			DisplayName: user.DisplayName,
		}
	}

	c.JSON(http.StatusOK, out)
}

// startLogin は state を発行し、認可画面の URL を返す。
//
// POST なのは、ブラウザに cookie を持たせる副作用があるから。GET にすると外部
// ページの <img> から叩けてしまう。POST なら Origin 検証が効く（ADR 0013 / 0015）。
//
// **サーバーには何も書かない**（ADR 0145）。書くなら回数で縛ることになり、その
// 枠を外から使い切られると本人が入れなくなる。
func (h *handlers) startLogin(c *gin.Context) {
	if h.auth == nil {
		h.authNotConfigured(c)
		return
	}

	// ボディは任意。戻り先を持たない呼び出し（画面を開いただけのログイン、
	// curl）は何も送ってこないので、空ボディを不正としない。
	//
	// **Content-Length では判定しない。** chunked で送られると -1 になり、
	// 本文があるのに読み飛ばす。空かどうかを知っているのは読んだ側だけ。
	//
	// 読めなかったときは、ほかの口と同じく failBind で写す。`/api` の入口の
	// 上限に当たったら 413 で、400 にはしない。
	var req apitypes.LoginRequest
	if err := c.ShouldBindJSON(&req); err != nil && !errors.Is(err, io.EOF) {
		h.failBind(c, err, errRequestTooLarge)
		return
	}

	var returnTo string
	if req.ReturnTo != nil {
		returnTo = *req.ReturnTo
	}

	// **検証はユースケースが行う。** ここで形を見ると判定が 2 箇所になる
	// （.claude/rules/validation-boundaries.md）。ErrInvalidInput は h.fail が
	// 400 に写す。
	authorizeURL, pending, err := h.auth.Start(h.redirectURI(c), returnTo)
	if err != nil {
		h.fail(c, err)
		return
	}
	h.setLoginCookie(c, pending)

	c.JSON(http.StatusOK, apitypes.LoginResponse{AuthorizeURL: authorizeURL})
}

// completeLogin は認可の結果を受け取ってセッションを張る。
//
// **etoki で唯一、副作用を持つ GET。** 認証基盤からのトップレベル遷移なので
// GET 以外にできない。守るのは Origin ではなく state で、始めたブラウザだけが
// 同じ値を cookie に持っている。別のサイトからは持たせられない（ADR 0015 / 0145）。
func (h *handlers) completeLogin(c *gin.Context) {
	if h.auth == nil {
		h.authNotConfigured(c)
		return
	}

	// **どの結末でも先に取り出して消す。** 成功したときだけ消すと、失敗した
	// 戻りの URL を開き直したときに、もう一度引き換えに行く。
	pending := h.takeLoginCookie(c, c.Query("state"))

	// 認可の画面から `error` 付きで戻された。code は付かないので、下の 400 より
	// 先に見る（#515）。state は照らさない。照らしても、戻す先と印が変わらない。
	if reason := c.Query("error"); reason != "" {
		if reason == authorizationDenied {
			c.Redirect(http.StatusFound, loginCancelledLocation)
			return
		}
		// 取り消し以外は設定の誤り（redirect_uri の食い違いなど）がありうる。
		h.logger.WarnContext(c.Request.Context(), "authorization returned error",
			slog.String("path", c.Request.URL.Path), slog.String("error", reason))
		c.Redirect(http.StatusFound, loginFailedLocation)
		return
	}

	code := c.Query("code")
	if code == "" || c.Query("state") == "" {
		// 認可からの正しい遷移なら必ず両方付く。無いのは誰かが直接叩いた場合。
		h.badRequest(c, errors.New("code and state are required"))
		return
	}

	result, err := h.auth.Complete(c.Request.Context(), code, pending, h.redirectURI(c))
	if err != nil {
		h.failAuth(c, err)
		return
	}

	h.setSessionCookie(c, result.Token)

	// 画面に戻す。認可の code と state を URL に残したままにしない。
	//
	// **戻り先はログインを始めた時点で state と一緒に持たせたもの**（ADR 0059）。
	// 自オリジンの相対パスであることはユースケースが確かめているので、ここで
	// 検証し直さない（検証を 2 箇所に置かない）。指定が無ければこれまでどおり "/"。
	target := result.ReturnTo
	if target == "" {
		target = "/"
	}
	c.Redirect(http.StatusFound, target)
}

// logout はセッションを破棄する。
func (h *handlers) logout(c *gin.Context) {
	if h.auth == nil {
		c.Status(http.StatusNoContent)
		return
	}

	token, _ := c.Cookie(sessionCookie)
	if err := h.auth.Logout(c.Request.Context(), token); err != nil {
		h.fail(c, err)
		return
	}

	h.clearSessionCookie(c)
	c.Status(http.StatusNoContent)
}

// listSessions はログイン中のセッションの一覧を返す（#570）。
//
// **ログインは requireAuth が求める**（ルーターで前に置く）。認証を設定して
// いない構成では張られたセッションが無いので、ログインの開始と同じく 503 で
// 返す。
func (h *handlers) listSessions(c *gin.Context) {
	if h.auth == nil {
		h.authNotConfigured(c)
		return
	}

	token, _ := c.Cookie(sessionCookie)
	sessions, err := h.auth.Sessions(c.Request.Context(), token)
	if err != nil {
		h.fail(c, err)
		return
	}

	out := apitypes.AuthSessionList{Sessions: make([]apitypes.AuthSession, 0, len(sessions))}
	for _, s := range sessions {
		out.Sessions = append(out.Sessions, apitypes.AuthSession{
			CreatedAt: s.CreatedAt,
			ExpiresAt: s.ExpiresAt,
			Current:   s.Current,
		})
	}
	c.JSON(http.StatusOK, out)
}

// logoutOtherSessions は、いまのセッションのほかをすべて破棄する（#570）。
//
// **いまのセッションの cookie は触らない。** 押した画面はそのまま使い続ける。
func (h *handlers) logoutOtherSessions(c *gin.Context) {
	if h.auth == nil {
		h.authNotConfigured(c)
		return
	}

	token, _ := c.Cookie(sessionCookie)
	deleted, err := h.auth.LogoutOthers(c.Request.Context(), token)
	if err != nil {
		h.fail(c, err)
		return
	}

	// 誰かが切った記録を残す。漏れたセッションを切った日を、あとからログで
	// 確かめられるようにする。
	h.logger.InfoContext(c.Request.Context(), "logged out other sessions",
		slog.Int("count", deleted))
	c.Status(http.StatusNoContent)
}

// redirectURI は認可から戻ってくる先を組み立てる。
//
// 設定があればそれを使う。無ければリクエストの Host から組む。make dev では
// ブラウザが :5173 にいて Vite が Host を書き換えずに転送するので、これで
// 正しい値になる。
//
// Host は originGuard（ADR 0013）がすでに許した値だけが届く。
func (h *handlers) redirectURI(c *gin.Context) string {
	if h.publicURL != "" {
		return strings.TrimRight(h.publicURL, "/") + callbackPath
	}
	scheme := "http"
	if c.Request.TLS != nil {
		scheme = "https"
	}
	return (&url.URL{Scheme: scheme, Host: c.Request.Host}).String() + callbackPath
}

// secureCookie は cookie に Secure を付けるかどうかを返す。
//
// `c.Request.TLS` だけを見ると、TLS を終端するリバースプロキシの背後で常に
// nil になる。https で配信しているのにセッション cookie が平文で載る、という
// 一番まずい取りこぼしがそこで起きる。公開 URL のスキームも見て補う。
//
// 既定の構成（http://127.0.0.1）はどちらも偽なので、Secure は付かない。
// ここで常に付けると、一部のブラウザが cookie を保存せず、原因の分からない
// ログイン失敗になる。
func (h *handlers) secureCookie(c *gin.Context) bool {
	return c.Request.TLS != nil || strings.HasPrefix(h.publicURL, "https://")
}

// setSessionCookie はセッション token を cookie に載せる。
func (h *handlers) setSessionCookie(c *gin.Context, token string) {
	//nolint:gosec // Secure は https のときだけ付ける。理由は secureCookie（G124）
	http.SetCookie(c.Writer, &http.Cookie{
		Name:     sessionCookie,
		Value:    token,
		Path:     "/",
		MaxAge:   int(usecase.SessionTTL.Seconds()),
		HttpOnly: true,
		// Strict にすると GitHub からの戻りで送られず、初回だけ未ログインに
		// 見える。Lax はトップレベル GET では送られるので、これでよい。
		SameSite: http.SameSiteLaxMode,
		Secure:   h.secureCookie(c),
	})
}

func (h *handlers) clearSessionCookie(c *gin.Context) {
	//nolint:gosec // Secure は https のときだけ付ける。理由は secureCookie（G124）
	http.SetCookie(c.Writer, &http.Cookie{
		Name:     sessionCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
		Secure:   h.secureCookie(c),
	})
}

// setLoginCookie は、始めたログインをブラウザに持たせる。
//
// **署名は付けない。** 書き換えて困るのは戻り先だけで、戻ってきたときに検証し
// 直す（usecase.AuthService.Complete）。state は、持っていることだけが意味を持つ。
func (h *handlers) setLoginCookie(c *gin.Context, pending usecase.PendingLogin) {
	h.writeLoginCookie(c, loginCookiePrefix+pending.State,
		// 戻り先には cookie の値に使えない文字が入りうる。
		base64.RawURLEncoding.EncodeToString([]byte(pending.ReturnTo)),
		int(usecase.StateTTL.Seconds()))
}

// takeLoginCookie は、このブラウザが state のログインを始めていれば、それを返して
// cookie を消す。始めていなければ nil。
func (h *handlers) takeLoginCookie(c *gin.Context, state string) *usecase.PendingLogin {
	if state == "" {
		return nil
	}
	cookie, err := c.Request.Cookie(loginCookiePrefix + state)
	if err != nil {
		return nil
	}
	h.writeLoginCookie(c, cookie.Name, "", -1)

	returnTo, err := base64.RawURLEncoding.DecodeString(cookie.Value)
	if err != nil {
		// etoki はこの形で書かない。壊れているので、始めていないのと同じに扱う。
		return nil
	}
	return &usecase.PendingLogin{State: state, ReturnTo: string(returnTo)}
}

func (h *handlers) writeLoginCookie(c *gin.Context, name, value string, maxAge int) {
	//nolint:gosec // Secure は https のときだけ付ける。理由は secureCookie（G124）
	http.SetCookie(c.Writer, &http.Cookie{
		Name:  name,
		Value: value,
		// 読むのはコールバックだけ。ほかのリクエストに載せない。
		Path:     callbackPath,
		MaxAge:   maxAge,
		HttpOnly: true,
		// 認証基盤からのトップレベル GET で戻ってくるので、Strict では届かない。
		SameSite: http.SameSiteLaxMode,
		Secure:   h.secureCookie(c),
	})
}

// failAuth はログインの失敗を HTTP ステータスに写す。
func (h *handlers) failAuth(c *gin.Context, err error) {
	switch {
	case errors.Is(err, usecase.ErrLoginNotAllowed):
		// 誰が入ろうとしたかを残す。通す相手は 1 人なので、これが出たら自分の
		// 書き損じか、URL を見つけた他人のどちらか。
		h.logger.WarnContext(c.Request.Context(), "login rejected: account not allowed",
			slog.String("path", c.Request.URL.Path), slog.Any("error", err))

		// ブラウザのトップレベル遷移なので JSON は返さず、理由をつけて画面に戻す。
		c.Redirect(http.StatusFound, loginDeniedLocation)

	case errors.Is(err, usecase.ErrInvalidInput), errors.Is(err, port.ErrNotAuthenticated):
		// このブラウザで始めていないか、cookie の期限が切れたか、code を使い
		// 切った。攻撃かもしれないので記録するが、正規の利用者が認可画面を
		// 開いたまま放置しただけでも起きる。
		h.logger.WarnContext(c.Request.Context(), "login callback rejected",
			slog.String("path", c.Request.URL.Path), slog.Any("error", err))

		// 画面に戻す。ブラウザのトップレベル遷移に JSON を返すと、利用者は
		// 生のエラー本文を見ることになる。戻せばログイン画面が出るので、
		// やり直しの導線もそのまま繋がる。
		c.Redirect(http.StatusFound, loginFailedLocation)

	default:
		// 引き換えの通信の失敗・GitHub の 5xx・DB の失敗。**ここも JSON に
		// しない**（#515）。理由はログにだけ残す。
		h.logger.ErrorContext(c.Request.Context(), "login callback failed",
			slog.String("path", c.Request.URL.Path), slog.Any("error", err))
		c.Redirect(http.StatusFound, loginFailedLocation)
	}
}

// userContextKey は解決済みの利用者を gin.Context に置く鍵。
const userContextKey = "etoki_user"

// sessionFailedKey は、セッションを引けなかった（DB の失敗）ことを gin.Context に
// 置く鍵。未ログインとは別に持つ（#515）。
const sessionFailedKey = "etoki_session_failed"

// sessionFailed は、cookie があるのにセッションを引けなかったかを返す。
func sessionFailed(c *gin.Context) bool {
	_, failed := c.Get(sessionFailedKey)
	return failed
}

// failSession は、セッションを引けなかったことを 500 で返す。**未ログインに
// 倒さない**（#515）。倒すと DB の障害がログアウトに見え、ログインし直しても
// 直らない原因を取り違える。原因はミドルウェアがログに残している。
func failSession(c *gin.Context) {
	c.Abort()
	errorJSON(c, http.StatusInternalServerError, apitypes.ErrorCodeInternal,
		"resolve session failed")
}

// currentUser はミドルウェアが解決した利用者を返す。
func currentUser(c *gin.Context) (port.User, bool) {
	value, ok := c.Get(userContextKey)
	if !ok {
		return port.User{}, false
	}
	user, ok := value.(port.User)
	return user, ok
}

// resolveSession はセッションを解決して、利用者を context に載せる。
//
// **ここでは弾かない。** 未ログインでも通し、認証が要るハンドラだけが
// requireAuth で止める。/api/auth/session は未ログインでも 200 を返す必要が
// あり、ここで弾くとそれが書けない。
func resolveSession(auth *usecase.AuthService, logger *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		if auth == nil {
			c.Next()
			return
		}

		token, err := c.Cookie(sessionCookie)
		if err != nil || token == "" {
			c.Next()
			return
		}

		user, err := auth.Resolve(c.Request.Context(), token)
		if err != nil {
			// **ここでは止めず、引けなかったことだけを載せる**（#515）。止めると
			// 画面の配信やログインの口まで 500 になり、画面そのものが読めない。
			// 500 で返すのはログイン状態を答える口と、ログインが要る口
			// （getSession と requireAuth）。未ログインには倒さない。
			logger.ErrorContext(c.Request.Context(), "resolve session failed",
				slog.String("path", c.Request.URL.Path), slog.Any("error", err))
			c.Set(sessionFailedKey, true)
			c.Next()
			return
		}
		if user == nil {
			c.Next()
			return
		}

		// 載せるのは gin の context だけ。読むのは requireAuth とリクエストの
		// ログで、下流のユースケースは利用者で絞らない（ADR 0124）。
		c.Set(userContextKey, *user)

		c.Next()
	}
}

// requireAuth は未ログインを 401 で止める。
//
// 認証を設定していなければ素通しする。設定していない構成の挙動を変えない
// のが PR の前提（ADR 0015）。
func requireAuth(auth *usecase.AuthService) gin.HandlerFunc {
	return func(c *gin.Context) {
		if auth == nil {
			c.Next()
			return
		}

		if sessionFailed(c) {
			failSession(c)
			return
		}

		if _, ok := currentUser(c); !ok {
			c.Abort()
			errorJSON(c, http.StatusUnauthorized, apitypes.ErrorCodeLoginRequired,
				"login required")
			return
		}

		c.Next()
	}
}
