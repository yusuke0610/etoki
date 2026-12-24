package httpapi_test

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
)

const (
	indexHTML  = "<!doctype html><html lang=\"ja\"><body><div id=\"root\"></div></body></html>\n"
	assetJS    = "console.log(\"etoki\");\n"
	secretText = "ETOKI_TOKEN_ENCRYPTION_KEY=do-not-serve-this\n"
)

// newWebDir はビルド済みフロントエンドを真似た一時ディレクトリを作る。
//
// 配る対象の**外側**にもファイルを 1 つ置く。dir の外に出られないことを
// 確かめる相手が要るため。
func newWebDir(t *testing.T) string {
	t.Helper()

	base := t.TempDir()
	dir := filepath.Join(base, "dist")

	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	writeFile(t, filepath.Join(dir, "index.html"), indexHTML)
	writeFile(t, filepath.Join(dir, "assets", "app.js"), assetJS)
	writeFile(t, filepath.Join(base, "secret.txt"), secretText)

	return dir
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()

	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("WriteFile %s: %v", path, err)
	}
}

// newWebRouter は画面を配る設定のルーターを返す。dir が空なら配らない設定。
func newWebRouter(t *testing.T, dir string) *gin.Engine {
	t.Helper()

	boards, mappings := newRepos(t)

	return httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		WebDir:      dir,
	})
}

func TestWebUI_ServesIndexAtRoot(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))
	rec := do(t, r, http.MethodGet, "/", nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if rec.Body.String() != indexHTML {
		t.Errorf("body = %q, want %q", rec.Body.String(), indexHTML)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "text/html") {
		t.Errorf("Content-Type = %q, want text/html", ct)
	}
	// index.html が指す asset 名はビルドごとに変わる。キャッシュされると、
	// ビルドを入れ替えても古い asset を指したまま動く。
	if cc := rec.Header().Get("Cache-Control"); cc != "no-cache" {
		t.Errorf("Cache-Control = %q, want %q", cc, "no-cache")
	}
}

func TestWebUI_ServesAssets(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))
	rec := do(t, r, http.MethodGet, "/assets/app.js", nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if rec.Body.String() != assetJS {
		t.Errorf("body = %q, want %q", rec.Body.String(), assetJS)
	}
	// 名前にハッシュが入る側なので、確かめ直しにも来させない（#618）。
	const immutable = "public, max-age=31536000, immutable"
	if cc := rec.Header().Get("Cache-Control"); cc != immutable {
		t.Errorf("Cache-Control = %q, want %q", cc, immutable)
	}
}

// 長く残してよいのは、名前にハッシュが入るものだけ。ほかに付けると、更新しても
// 古いものが出続ける。
func TestWebUI_DoesNotCacheUnhashedFilesForLong(t *testing.T) {
	t.Parallel()

	dir := newWebDir(t)
	fonts := filepath.Join(dir, "excalidraw-assets", "fonts")
	if err := os.MkdirAll(fonts, 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	writeFile(t, filepath.Join(fonts, "Assistant-Bold.woff2"), "font")
	r := newWebRouter(t, dir)

	rec := do(t, r, http.MethodGet, "/excalidraw-assets/fonts/Assistant-Bold.woff2", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "" {
		t.Errorf("Cache-Control = %q, want empty", cc)
	}

	// 無い asset の 404 も残させない。残すと、置き直しても見つからないままになる。
	rec = do(t, r, http.MethodGet, "/assets/missing.js", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusNotFound)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "" {
		t.Errorf("404 Cache-Control = %q, want empty", cc)
	}
}

// ビルドが隣に置いた圧縮済みの写しを、受けられる相手にだけ返す（#618）。
//
// 写しの中身は元と違う文字にしておく。どちらを返したかが本文で分かる。
func TestWebUI_ServesPrecompressedAssets(t *testing.T) {
	t.Parallel()

	const gzipped = "stands in for gzipped bytes"
	dir := newWebDir(t)
	writeFile(t, filepath.Join(dir, "assets", "app.js.gz"), gzipped)
	r := newWebRouter(t, dir)

	tests := []struct {
		name     string
		header   map[string]string
		wantCode int
		wantGzip bool
		wantBody string
	}{
		{"ブラウザ", map[string]string{"Accept-Encoding": "gzip, deflate, br, zstd"}, http.StatusOK, true, gzipped},
		{"重み付き", map[string]string{"Accept-Encoding": "br;q=1.0, GZIP; q=0.5"}, http.StatusOK, true, gzipped},
		{"何でもよい", map[string]string{"Accept-Encoding": "*"}, http.StatusOK, true, gzipped},
		{"指定なし", nil, http.StatusOK, false, assetJS},
		{"ほかの形式だけ", map[string]string{"Accept-Encoding": "br"}, http.StatusOK, false, assetJS},
		{"断っている", map[string]string{"Accept-Encoding": "gzip;q=0"}, http.StatusOK, false, assetJS},
		{"名指しで断り、ほかは受ける", map[string]string{"Accept-Encoding": "*, gzip;q=0"}, http.StatusOK, false, assetJS},
		{
			"範囲指定",
			map[string]string{"Accept-Encoding": "gzip", "Range": "bytes=0-6"},
			http.StatusPartialContent, false, assetJS[:7],
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/assets/app.js", nil)
			req.Host = loopbackHost
			for k, v := range tt.header {
				req.Header.Set(k, v)
			}
			rec := httptest.NewRecorder()
			r.ServeHTTP(rec, req)

			if rec.Code != tt.wantCode {
				t.Fatalf("status = %d, want %d", rec.Code, tt.wantCode)
			}
			if rec.Body.String() != tt.wantBody {
				t.Errorf("body = %q, want %q", rec.Body.String(), tt.wantBody)
			}
			wantEncoding := ""
			if tt.wantGzip {
				wantEncoding = "gzip"
			}
			if got := rec.Header().Get("Content-Encoding"); got != wantEncoding {
				t.Errorf("Content-Encoding = %q, want %q", got, wantEncoding)
			}
			// 圧縮しても中身の種類は元のまま。nosniff なので、違うと動かない。
			if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
				t.Errorf("Content-Type = %q, want javascript", ct)
			}
			// 圧縮しない応答にも要る。手前のキャッシュが取り違える。
			if got := rec.Header().Get("Vary"); got != "Accept-Encoding" {
				t.Errorf("Vary = %q, want %q", got, "Accept-Encoding")
			}
		})
	}
}

// 圧縮した応答でも、変わっていなければ送り直さない。
func TestWebUI_RevalidatesPrecompressedAssets(t *testing.T) {
	t.Parallel()

	dir := newWebDir(t)
	writeFile(t, filepath.Join(dir, "assets", "app.js.gz"), "stands in for gzipped bytes")
	r := newWebRouter(t, dir)

	get := func(since string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/assets/app.js", nil)
		req.Host = loopbackHost
		req.Header.Set("Accept-Encoding", "gzip")
		if since != "" {
			req.Header.Set("If-Modified-Since", since)
		}
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		return rec
	}

	first := get("")
	if first.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", first.Code, http.StatusOK)
	}
	if again := get(first.Header().Get("Last-Modified")); again.Code != http.StatusNotModified {
		t.Errorf("status = %d, want %d", again.Code, http.StatusNotModified)
	}
}

// 画面は iframe に埋め込ませず（issue #147）、自分が配ったものでないスクリプトと、
// ページごと送るフォームを止める（ADR 0144）。
//
// **認証を設定していない構成では cookie が要らない。** 埋め込まれた時点で
// etoki の API もそのまま通る（Origin は自分自身になるので ADR 0013 の検証も
// 素通りする）。クリックを誘導する攻撃の足場になる。
//
// **index.html だけでなく asset にも掛かることを見る。** index だけに置く
// 実装は、ここが 2 件になっていないと素通りする。
func TestWebUI_SetsSecurityHeaders(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))

	for _, path := range []string{"/", "/assets/app.js"} {
		t.Run(path, func(t *testing.T) {
			t.Parallel()

			rec := do(t, r, http.MethodGet, path, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
			}
			const csp = "script-src 'self'; form-action 'none'; frame-ancestors 'none'"
			if got := rec.Header().Get("Content-Security-Policy"); got != csp {
				t.Errorf("Content-Security-Policy = %q, want %q", got, csp)
			}
			if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q, want %q", got, "nosniff")
			}
		})
	}
}

// これが切れると、API の打ち間違いが 404 ではなく 200 + HTML で返る。フロント
// 側では「JSON のはずが HTML」という読みにくい失敗になる（ADR 0032）。
func TestWebUI_DoesNotServeHTMLForAPIPaths(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))

	for _, path := range []string{"/api", "/api/no-such-endpoint", "/api/boards/x/no-such"} {
		rec := do(t, r, http.MethodGet, path, nil)

		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: status = %d, want %d", path, rec.Code, http.StatusNotFound)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Errorf("%s: Content-Type = %q, want application/json", path, ct)
		}
		if strings.Contains(rec.Body.String(), "<!doctype") {
			t.Errorf("%s: API のパスに画面を返している: %q", path, rec.Body.String())
		}
	}
}

// /healthz は配信より先にルートが当たる。覆われると、生存確認が HTML を返す。
func TestWebUI_KeepsHealthz(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))
	rec := do(t, r, http.MethodGet, "/healthz", nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	if got := decode[map[string]string](t, rec)["status"]; got != "ok" {
		t.Errorf("status = %q, want %q", got, "ok")
	}
}

// 開いているボードはクエリで表す（ADR 0059）。パスとしては "/" なので、
// fallback を持たないまま配れる。**ここが切れると、ボードの URL を直接開いた
// 人に画面が出ない。** ADR 0032 の判断をそのままにできる根拠がこれ。
func TestWebUI_ServesIndexForBoardQuery(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))
	rec := do(t, r, http.MethodGet, "/?board=board-1&picking=1", nil)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	if !strings.Contains(rec.Body.String(), "<!doctype") {
		t.Errorf("画面が返っていない: %q", rec.Body.String())
	}
}

// SPA の fallback は持たない。フロントに client-side routing が無いので、
// 実在しないパスは 404 のままにする（ADR 0032）。
func TestWebUI_UnknownPathIsNotFound(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))
	rec := do(t, r, http.MethodGet, "/no-such-page", nil)

	if rec.Code != http.StatusNotFound {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusNotFound)
	}
	if strings.Contains(rec.Body.String(), "<!doctype") {
		t.Errorf("実在しないパスに画面を返している: %q", rec.Body.String())
	}
}

func TestWebUI_DoesNotEscapeWebDir(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))

	paths := []string{
		"/../secret.txt",
		"/assets/../../secret.txt",
		"/%2e%2e/secret.txt",
		"/assets/%2e%2e/%2e%2e/secret.txt",
	}
	for _, path := range paths {
		rec := do(t, r, http.MethodGet, path, nil)

		if rec.Code == http.StatusOK {
			t.Errorf("%s: status = %d, want an error", path, rec.Code)
		}
		if strings.Contains(rec.Body.String(), "do-not-serve-this") {
			t.Errorf("%s: 配る対象の外を返している: %q", path, rec.Body.String())
		}
	}
}

// ディレクトリは配らない。一覧を出すと、置いてあるものが読み取られる。
func TestWebUI_DoesNotListDirectories(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))

	for _, path := range []string{"/assets", "/assets/"} {
		rec := do(t, r, http.MethodGet, path, nil)

		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: status = %d, want %d", path, rec.Code, http.StatusNotFound)
		}
		if strings.Contains(rec.Body.String(), "app.js") {
			t.Errorf("%s: 一覧を返している: %q", path, rec.Body.String())
		}
	}
}

// 書き込みのつもりで外したパスに、ページを返さない。
func TestWebUI_IgnoresWriteMethods(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, newWebDir(t))

	for _, method := range []string{http.MethodPost, http.MethodPut, http.MethodDelete} {
		rec := do(t, r, method, "/", nil)

		if rec.Code != http.StatusNotFound {
			t.Errorf("%s: status = %d, want %d", method, rec.Code, http.StatusNotFound)
		}
		if strings.Contains(rec.Body.String(), "<!doctype") {
			t.Errorf("%s: 画面を返している: %q", method, rec.Body.String())
		}
	}
}

// 未設定なら配らない。make dev では Vite が同じものを持っているため。
func TestWebUI_NotConfiguredServesNothing(t *testing.T) {
	t.Parallel()

	r := newWebRouter(t, "")

	rec := do(t, r, http.MethodGet, "/", nil)
	if rec.Code != http.StatusNotFound {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusNotFound)
	}
	// 配っているかどうかで 404 の形が変わると、画面側の失敗の見え方が
	// 構成によって変わる。
	if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "application/json") {
		t.Errorf("Content-Type = %q, want application/json", ct)
	}
	// code が抜けると、画面は打ち手をここだけ既定の文言から読むことになる
	// （ADR 0034）。
	if got := decode[apitypes.ErrorResponse](t, rec).Code; got != apitypes.ErrorCodeNotFound {
		t.Errorf("code = %q, want %q", got, apitypes.ErrorCodeNotFound)
	}
}

func TestCheckWebDir(t *testing.T) {
	t.Parallel()

	if err := httpapi.CheckWebDir(newWebDir(t)); err != nil {
		t.Errorf("CheckWebDir() = %v, want nil", err)
	}

	// bun run build の前に起動した場合がここに来る。実行時の 404 に
	// 持ち越さず、起動時に落とす。
	empty := t.TempDir()
	if err := httpapi.CheckWebDir(empty); err == nil {
		t.Error("CheckWebDir() = nil, want error")
	}
	if err := httpapi.CheckWebDir(filepath.Join(empty, "missing")); err == nil {
		t.Error("CheckWebDir() = nil, want error")
	}

	// 存在するだけでは足りない。ディレクトリでも os.Stat は成功するが、
	// 配信は 404 にするので、ここを通すと起動時に落とす意味が無くなる。
	asDir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(asDir, "index.html"), 0o750); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := httpapi.CheckWebDir(asDir); err == nil {
		t.Error("CheckWebDir() = nil, want error")
	}
}
