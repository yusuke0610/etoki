package httpapi

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
)

// indexFile はブラウザが最初に受け取るページ。
const indexFile = "index.html"

// hashedAssetsDir は、名前に中身のハッシュが入るファイルの置き場所。Vite の
// build.assetsDir の既定。
//
// **置き場所で見分け、名前の形では見分けない。** Excalidraw のフォント
// （/excalidraw-assets/）には、ハッシュの入る名前と入らない名前が混ざっている。
const hashedAssetsDir = "/assets/"

// gzipSuffix は、ビルドが元のファイルの隣に置く圧縮済みの写しの拡張子
// （web/build/precompress.ts）。
const gzipSuffix = ".gz"

// CheckWebDir は配れる中身があるかを確かめる。
//
// 起動時に落とすために公開している。指定したのに配られない、を黙って通すと、
// 画面が開けない原因がパスの打ち間違いなのか、bun run build を忘れたのか、
// フロントエンド側の不具合なのかを、404 の並びから切り分けることになる。
//
// 存在するだけでは足りず、通常ファイルであることまで見る。ディレクトリでも
// os.Stat は成功するが、配信は 404 にする。ここを通してしまうと、起動時に
// 落とす意味が無くなる。
func CheckWebDir(dir string) error {
	index := filepath.Join(dir, indexFile)
	info, err := os.Stat(index)
	if err != nil {
		return fmt.Errorf("web dir %q has no %s: %w", dir, indexFile, err)
	}
	if !info.Mode().IsRegular() {
		return fmt.Errorf("web dir %q has a non-regular %s", dir, indexFile)
	}
	return nil
}

// newWebUI はビルド済みフロントエンド（web/dist）を配るハンドラを返す。
// dir が空なら何も配らず、すべて 404 になる。
//
// **未知のパスに index.html を返す SPA の fallback は持たない**（ADR 0032）。
// フロントエンドに client-side routing が無く、配る必要があるのは "/" と実在
// するファイルだけ。先回りして fallback を置くと、打ち間違えた URL が 404 では
// なく 200 + HTML で返る。ルーティングを入れるときに一緒に足す。
//
// **開いているボードとログイン後の戻り先はクエリで表す**（ADR 0059）。
// `/?board={id}` はパスとしては "/" なので、ここは 1 行も変わらない。
func newWebUI(dir string) gin.HandlerFunc {
	root := http.Dir(dir)

	return func(c *gin.Context) {
		// /api と /healthz は配信の対象にしない。ここを通すと、API の打ち
		// 間違いが 404 ではなく 200 + HTML で返り、フロント側では「JSON の
		// はずが HTML」という読みにくい失敗になる。
		//
		// dir が空でも同じ応答にする。配っているかどうかで 404 の形が変わると、
		// make dev と配布構成とで画面側の失敗の見え方が変わる。
		if dir == "" || isReservedPath(c.Request.URL.Path) {
			notFound(c)
			return
		}

		// 書き込みのつもりで外したパスに、ページを返さない。
		if c.Request.Method != http.MethodGet && c.Request.Method != http.MethodHead {
			notFound(c)
			return
		}

		name := c.Request.URL.Path
		if name == "/" {
			name = "/" + indexFile
		}

		// ".." を含むパスは http.Dir が dir の外に出る前に落とす。自前で
		// 組み立てると、その判断をここでもう一度書くことになる。
		f, err := root.Open(name)
		if err != nil {
			notFound(c)
			return
		}
		defer func() { _ = f.Close() }()

		info, err := f.Stat()
		// ディレクトリは配らない。中身の一覧を出す理由が無い。
		if err != nil || info.IsDir() {
			notFound(c)
			return
		}

		// index.html だけはキャッシュさせない。中身が指す asset の名前は
		// ビルドごとに変わるので、古い index.html が残ると新しい asset を
		// 指さないまま動く。
		//
		// 名前にハッシュが入る側は、中身が変われば名前も変わるので、確かめ直し
		// にも来させない（#618）。どちらでもないもの（フォントなど）には何も
		// 付けない。長く残すと、更新しても古いものが出続ける。
		switch {
		case name == "/"+indexFile:
			c.Header("Cache-Control", "no-cache")
		case strings.HasPrefix(name, hashedAssetsDir):
			c.Header("Cache-Control", "public, max-age=31536000, immutable")
		}

		setWebUIHeaders(c)

		body := f
		if gz, err := root.Open(name + gzipSuffix); err == nil {
			defer func() { _ = gz.Close() }()
			// 圧縮しない応答にも付ける。無いと、手前のキャッシュが片方を
			// もう片方の相手に返す。
			c.Header("Vary", "Accept-Encoding")
			// 範囲指定には元のファイルで答える。範囲は圧縮したあとの位置で
			// 数えることになり、途中から受け取っても開けない。
			if c.GetHeader("Range") == "" && acceptsGzip(c.GetHeader("Accept-Encoding")) {
				c.Header("Content-Encoding", "gzip")
				body = gz
			}
		}

		// 名前と時刻は元のファイルのもの。.gz の名前を渡すと Content-Type が
		// 圧縮ファイルになる。
		http.ServeContent(c.Writer, c.Request, info.Name(), info.ModTime(), body)
	}
}

// acceptsGzip は Accept-Encoding が gzip を受けるかを返す（RFC 9110 12.5.3）。
//
// **gzip;q=0 は「受けない」という意味。** 文字列に gzip を含むかだけで見ると、
// 断った相手に送ってしまう。名指しの指定は "*" より優先する。
func acceptsGzip(header string) bool {
	accepted := false
	for part := range strings.SplitSeq(header, ",") {
		coding, params, _ := strings.Cut(part, ";")
		coding = strings.ToLower(strings.TrimSpace(coding))
		if coding != "gzip" && coding != "*" {
			continue
		}
		ok := true
		if key, value, found := strings.Cut(params, "="); found &&
			strings.EqualFold(strings.TrimSpace(key), "q") {
			q, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
			ok = err == nil && q > 0
		}
		if coding == "gzip" {
			return ok
		}
		accepted = ok
	}
	return accepted
}

// webUICSP は画面の応答に付ける CSP。指令ごとの理由は setWebUIHeaders。
const webUICSP = "script-src 'self'; form-action 'none'; frame-ancestors 'none'"

// setWebUIHeaders は画面の応答に付ける守りのヘッダを置く（issue #147）。
//
//   - script-src 'self': 自分が配ったファイルのスクリプトだけを動かす（ADR 0144）。
//     キャンバスは、要素に載った HTML を iframe の中に描く。その HTML は取り込んだ
//     ファイルや貼り付けで外から入る。iframe は中身がインラインなので、この指令が
//     引き継がれて止まる。
//   - form-action 'none': その HTML に置いたフォームから、入力を外へ送らせない。
//     etoki の画面にページごと送るフォームは無い。
//   - frame-ancestors 'none': どのページからも iframe で埋め込ませない。
//     **認証を設定していない構成では cookie が要らない**ので、埋め込まれた
//     時点で etoki の API もそのまま通る（Origin は自分自身になるため、
//     ADR 0013 の検証も素通りする）。クリックを誘導する攻撃の足場になる。
//     etoki は埋め込まれて使うものではないので、禁じて困る場面は無い。
//   - nosniff: 配るのは自分がビルドした成果物だけだが、Content-Type を
//     推測させる理由も無い。
//
// **make dev に効くのは frame-ancestors だけ**（web/vite.config.ts）。残りで画面が
// 壊れていないことは、etoki が配る画面を開く make test-e2e-stack が見る。
//
// X-Frame-Options は置かない。frame-ancestors を解さないブラウザ向けの
// 重複で、同じ判断を 2 つのヘッダに書くと片方だけ変わる。
func setWebUIHeaders(c *gin.Context) {
	c.Header("Content-Security-Policy", webUICSP)
	c.Header("X-Content-Type-Options", "nosniff")
}

// notFound は配れなかったときの応答。API の 404 と同じ形（code と文言）に
// 揃える。画面は code で打ち手を分けるので（ADR 0034）、配信だけ code の無い
// 本文を返すと、そこだけ対応表から漏れる。
func notFound(c *gin.Context) {
	errorJSON(c, http.StatusNotFound, apitypes.ErrorCodeNotFound, "not found")
}

// isReservedPath は etoki 自身が持つパスかを返す。
func isReservedPath(p string) bool {
	return p == "/api" || strings.HasPrefix(p, "/api/") || p == "/healthz"
}
