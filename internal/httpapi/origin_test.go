package httpapi_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
)

// newGuardedRouter は許可オリジンを指定してルーターを作る。
func newGuardedRouter(t *testing.T, allowed ...string) *gin.Engine {
	t.Helper()

	boards, mappings := newRepos(t)
	seq := 0

	return httpapi.NewRouter(httpapi.Deps{
		Boards: usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks(),
			usecase.WithClock(func() time.Time { return fixedTime }),
			usecase.WithIDGenerator(func() string {
				seq++
				return "board-" + string(rune('0'+seq))
			}),
		),
		Annotations:    usecase.NewAnnotationService(boards, mappings),
		AllowedOrigins: allowed,
	})
}

// request は Host と任意のヘッダを指定してリクエストを投げる。
func request(t *testing.T, r *gin.Engine, method, path, host string, headers map[string]string, body string) *httptest.ResponseRecorder {
	t.Helper()

	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}

	req := httptest.NewRequestWithContext(t.Context(), method, path, reader)
	if host != "" {
		req.Host = host
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	return rec
}

const loopbackHost = "127.0.0.1:8080"

// countBoards は副作用が起きていないことを確かめるために使う。
func countBoards(t *testing.T, r *gin.Engine) int {
	t.Helper()

	rec := request(t, r, http.MethodGet, "/api/boards", loopbackHost, nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("一覧の取得に失敗した: status = %d", rec.Code)
	}
	return len(decode[[]map[string]any](t, rec))
}

// Origin を送らないクライアント（curl / スクリプト）は従来どおり通す。
// ブラウザは cross-origin の POST に必ず Origin を付けるので、ここを塞ぐと
// 守れるものが増えないまま CLI からの利用だけが壊れる。
// boardJSON は作成先つきのボード作成ボディを JSON 文字列で返す。
//
// 作成先は必須（ADR 0017）。ここで省くと Origin ではなく入力検証で落ちて、
// 何を確かめたテストなのか分からなくなる。
func boardJSON(name string) string {
	return `{"name":"` + name +
		`","repositoryOwner":"acme","repositoryName":"web","projectId":"PVT_1"}`
}

func TestOriginGuard_AllowsRequestWithoutOrigin(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t)
	rec := request(t, r, http.MethodPost, "/api/boards", loopbackHost,
		map[string]string{"Content-Type": "application/json"}, boardJSON("cli"))

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want %d (body: %s)", rec.Code, http.StatusCreated, rec.Body)
	}
}

// ループバック由来ならポートは問わない。make dev では Vite の dev サーバー
// (:5173) が Host と Origin をそのまま転送するため、リッスンポートだけに
// 絞ると開発時に落ちる。
func TestOriginGuard_AllowsLoopbackOrigins(t *testing.T) {
	t.Parallel()

	cases := map[string]struct{ host, origin string }{
		"同一オリジン":          {loopbackHost, "http://127.0.0.1:8080"},
		"Vite の dev サーバー": {"localhost:5173", "http://localhost:5173"},
		"IPv6 ループバック":     {"[::1]:8080", "http://[::1]:8080"},
		"127.0.0.0/8":     {"127.0.0.2:8080", "http://127.0.0.2:8080"},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			r := newGuardedRouter(t)
			rec := request(t, r, http.MethodPost, "/api/boards", tc.host,
				map[string]string{"Content-Type": "application/json", "Origin": tc.origin},
				boardJSON("local"))

			if rec.Code != http.StatusCreated {
				t.Errorf("status = %d, want %d (body: %s)", rec.Code, http.StatusCreated, rec.Body)
			}
		})
	}
}

// 外部サイトのページから叩かれた場合。副作用が起きていないことまで見る。
func TestOriginGuard_RejectsCrossSiteOrigin(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t)
	before := countBoards(t, r)

	rec := request(t, r, http.MethodPost, "/api/boards", loopbackHost,
		map[string]string{"Content-Type": "application/json", "Origin": "https://evil.example"},
		boardJSON("attacker"))

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d (body: %s)", rec.Code, http.StatusForbidden, rec.Body)
	}
	if after := countBoards(t, r); after != before {
		t.Errorf("ボードが %d 件から %d 件に増えている。弾く前に処理が走っている", before, after)
	}
}

// text/plain はプリフライトの起きない simple request なので、CORS ヘッダを
// 返さないだけでは止まらない。Gin の ShouldBindJSON は Content-Type を見ずに
// 本文を JSON として読むため、この形が実際に通ってしまっていた。
func TestOriginGuard_RejectsCrossSiteSimpleRequest(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t)
	before := countBoards(t, r)

	rec := request(t, r, http.MethodPost, "/api/boards", loopbackHost,
		map[string]string{"Content-Type": "text/plain;charset=UTF-8", "Origin": "https://evil.example"},
		boardJSON("attacker"))

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d (body: %s)", rec.Code, http.StatusForbidden, rec.Body)
	}
	if after := countBoards(t, r); after != before {
		t.Errorf("ボードが %d 件から %d 件に増えている", before, after)
	}
}

// sandbox された iframe や file:// からは Origin が "null" になる。
// ループバックではないので弾く。
func TestOriginGuard_RejectsNullOrigin(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t)
	rec := request(t, r, http.MethodPost, "/api/boards", loopbackHost,
		map[string]string{"Content-Type": "application/json", "Origin": "null"},
		boardJSON("sandboxed"))

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusForbidden)
	}
}

// DNS リバインディング。攻撃者のドメインが 127.0.0.1 を指すと、ページと
// etoki が同一オリジンになり CORS の制約がかからない。Origin では止まらない
// ので Host を見る。読み取りが目的なので GET でも塞ぐ必要がある。
func TestOriginGuard_RejectsNonLoopbackHost(t *testing.T) {
	t.Parallel()

	cases := map[string]string{
		"GET":  http.MethodGet,
		"POST": http.MethodPost,
	}

	for name, method := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			r := newGuardedRouter(t)
			rec := request(t, r, method, "/api/boards", "evil.example:8080", nil, "")

			if rec.Code != http.StatusForbidden {
				t.Errorf("status = %d, want %d (body: %s)", rec.Code, http.StatusForbidden, rec.Body)
			}
		})
	}
}

// 弾いたときの本文も契約どおりの形にする。gin.H を直に書くと、契約に無いキーが
// 混ざっても気づけない（ADR 0011）。
func TestOriginGuard_RejectBodyMatchesContract(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t)
	rec := request(t, r, http.MethodGet, "/api/boards", "evil.example:8080", nil, "")

	if rec.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusForbidden)
	}

	body := decode[map[string]any](t, rec)
	if len(body) != 2 {
		t.Errorf("ErrorResponse に無いキーが混ざっている: %v", body)
	}
	// 画面はこの code で「cross-site として弾かれた」と分かる。文言を読ませない。
	if code, _ := body["code"].(string); code != string(apitypes.ErrorCodeCrossSiteRejected) {
		t.Errorf("code = %v, want %s", body["code"], apitypes.ErrorCodeCrossSiteRejected)
	}
	if msg, _ := body["error"].(string); msg == "" {
		t.Errorf("error = %v, want 非空の文字列", body["error"])
	}
}

// ループバック以外にバインドする場合は、利用者が明示的に許可を足す。
// ETOKI_ADDR を上書きできる以上、これが無いと自分で締め出される。
func TestOriginGuard_AllowsConfiguredOrigin(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t, "http://192.168.1.5:8080")
	rec := request(t, r, http.MethodPost, "/api/boards", "192.168.1.5:8080",
		map[string]string{"Content-Type": "application/json", "Origin": "http://192.168.1.5:8080"},
		boardJSON("lan"))

	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want %d (body: %s)", rec.Code, http.StatusCreated, rec.Body)
	}
}

// 許可を足しても、そこに書いていないオリジンは通さない。
func TestOriginGuard_ConfiguredOriginDoesNotOpenOthers(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t, "http://192.168.1.5:8080")
	rec := request(t, r, http.MethodPost, "/api/boards", loopbackHost,
		map[string]string{"Content-Type": "application/json", "Origin": "http://192.168.1.6:8080"},
		boardJSON("other"))

	if rec.Code != http.StatusForbidden {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusForbidden)
	}
}

// 既定のポートを書いた設定も、ブラウザの Origin（既定のポートを付けない）と
// 一致させる（#507）。揃えないと、設定したのに画面と API が全部 403 になる。
func TestOriginGuard_ConfiguredOriginWithDefaultPortMatchesBrowser(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t, "https://etoki.example:443")
	rec := request(t, r, http.MethodGet, "/healthz", "etoki.example",
		map[string]string{"Origin": "https://etoki.example"}, "")

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (body: %s)", rec.Code, http.StatusOK, rec.Body)
	}
}

// 既定のポートを付けた Host も、同じオリジンとして許す。オリジンは揃えて既定の
// ポートを落とすが、Host ヘッダは :443 を付けて届くこともある。**設定がどちらの
// 書き方でも同じに扱う。** 既定でないポートと、ほかのスキームの既定のポート
// （https に対する :80）は別のオリジンなので通さない。
func TestOriginGuard_AllowsHostWithDefaultPort(t *testing.T) {
	t.Parallel()

	for _, allowed := range []string{"https://etoki.example", "https://etoki.example:443"} {
		r := newGuardedRouter(t, allowed)
		for host, want := range map[string]int{
			"etoki.example":      http.StatusOK,
			"etoki.example:443":  http.StatusOK,
			"etoki.example:8443": http.StatusForbidden,
			"etoki.example:80":   http.StatusForbidden,
		} {
			if rec := request(t, r, http.MethodGet, "/healthz", host, nil, ""); rec.Code != want {
				t.Errorf("許すオリジン %q、Host %q: status = %d, want %d", allowed, host, rec.Code, want)
			}
		}
	}
}

// 設定に書かれたオリジンは、オリジンの形だけを通し、揃えて返す（#507）。
//
// **通す側は揃えた値まで見る。** 弾かないだけの実装（受け取ったまま返す）は
// 揃えるはずの大文字・既定のポート・末尾の / で落ちる。**弾く側は理由の句まで
// 見る。** 何でも弾く実装は通す側で落ちる。
func TestParseOrigin(t *testing.T) {
	t.Parallel()

	valid := map[string]string{
		"https://etoki.example":       "https://etoki.example",
		"HTTPS://Etoki.Example":       "https://etoki.example",
		"https://etoki.example/":      "https://etoki.example",
		"https://etoki.example:443":   "https://etoki.example",
		"http://127.0.0.1:80":         "http://127.0.0.1",
		"http://127.0.0.1:5173":       "http://127.0.0.1:5173",
		"https://etoki.example:8443":  "https://etoki.example:8443",
		"https://etoki.example:65535": "https://etoki.example:65535",
		// 既定でないポートは揃えない。https の :80 は既定ではない。
		"https://etoki.example:80": "https://etoki.example:80",
		"https://[::1]:443":        "https://[::1]",
		"http://[::1]:8080":        "http://[::1]:8080",
	}
	for raw, want := range valid {
		t.Run("通す/"+raw, func(t *testing.T) {
			t.Parallel()

			got, err := httpapi.ParseOrigin(raw)
			if err != nil {
				t.Fatalf("ParseOrigin(%q) = %v, want %q", raw, err, want)
			}
			if got != want {
				t.Errorf("ParseOrigin(%q) = %q, want %q", raw, got, want)
			}
		})
	}

	invalid := map[string]string{
		"":                                  "empty",
		" https://etoki.example":            "surrounding spaces",
		"https://etoki.example ":            "surrounding spaces",
		"etoki-abc.run.app":                 "must be written as scheme://host[:port]",
		"ftp://etoki.example":               "scheme must be http or https",
		"://etoki.example":                  "not a URL",
		"https://":                          "must be written as scheme://host[:port]",
		"https:etoki.example":               "must be written as scheme://host[:port]",
		"https://etoki.example:":            "port is empty",
		"https://etoki.example:65536":       "port is out of range",
		"https://etoki.example:0":           "port is out of range",
		"https://etoki.example/app":         "path is not allowed",
		"https://etoki.example?x=1":         "query and fragment are not allowed",
		"https://etoki.example?":            "query and fragment are not allowed",
		"https://etoki.example#":            "query and fragment are not allowed",
		"https://etoki.example#top":         "query and fragment are not allowed",
		"https://user:secret@etoki.example": "credentials are not allowed",
		// 読む前に弾く経路でも、値をそのまま載せて秘密を出さない。
		" https://user:secret@etoki.example": "surrounding spaces",
		// // が無いと資格情報が Opaque に入り、Redacted では伏せられない。
		"https:user:secret@etoki.example": "must be written as scheme://host[:port]",
		// Redacted はパスワードしか伏せない。ユーザー名に載せたトークンは出る。
		"https://secret@etoki.example": "credentials are not allowed",
		// スキームの検査も値を載せるので、資格情報はそれより先に弾く。
		"ftp://secret@etoki.example": "credentials are not allowed",
		// `/` が 1 つだと資格情報は Path に入る。User にも Opaque にも入らない。
		"https:/secret@etoki.example": "must be written as scheme://host[:port]",
		"ftp:/secret@etoki.example":   "must be written as scheme://host[:port]",
	}
	for raw, want := range invalid {
		t.Run("弾く/"+raw, func(t *testing.T) {
			t.Parallel()

			got, err := httpapi.ParseOrigin(raw)
			if err == nil {
				t.Fatalf("ParseOrigin(%q) = %q, want an error containing %q", raw, got, want)
			}
			if !strings.Contains(err.Error(), want) {
				t.Errorf("ParseOrigin(%q) error = %q, want it to contain %q", raw, err, want)
			}
			// 設定の誤りを知らせるエラーに、秘密を載せない。
			if strings.Contains(err.Error(), "secret") {
				t.Errorf("ParseOrigin(%q) error = %q, leaks the credentials", raw, err)
			}
		})
	}
}

// /healthz も同じ扱いにする。守る情報は無いが、経路ごとに規則が変わると
// 「ここは素通し」が増えていく。
func TestOriginGuard_AppliesToHealthz(t *testing.T) {
	t.Parallel()

	r := newGuardedRouter(t)

	if rec := request(t, r, http.MethodGet, "/healthz", loopbackHost, nil, ""); rec.Code != http.StatusOK {
		t.Errorf("ループバック: status = %d, want %d", rec.Code, http.StatusOK)
	}
	if rec := request(t, r, http.MethodGet, "/healthz", "evil.example:8080", nil, ""); rec.Code != http.StatusForbidden {
		t.Errorf("外部ホスト: status = %d, want %d", rec.Code, http.StatusForbidden)
	}
}
