package httpapi

import (
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/loopback"
)

// originGuard はブラウザ由来の cross-site リクエストを弾く。
//
// 認証を設定していない構成（既定）では、誰が叩いているかを確かめる手段が無く、
// 届く範囲は 127.0.0.1 へのバインドで絞るだけになる（ADR 0016）。しかし
// ループバックにバインドしていても、ブラウザ経由なら外部サイトから叩ける。
// それをこのガードが塞ぐ。**認証を設定した構成でも外さない**（ADR 0013）。
// 塞ぐのは 2 つ。
//
//   - CSRF: 攻撃者のページから fetch される。Content-Type を text/plain に
//     すればプリフライトが起きず、Gin の ShouldBindJSON は Content-Type を
//     見ずに本文を JSON として読むため、CORS ヘッダを返さないだけでは
//     止まらない。Origin を見て弾く。
//   - DNS リバインディング: 攻撃者のドメインを 127.0.0.1 に向け直すと、
//     ページと etoki が同一オリジンになり CORS の制約が一切かからない。
//     Origin は自分自身になるので止まらない。Host を見て弾く。
type originGuard struct {
	// origins は追加で許すオリジン。正規化済み。
	origins map[string]struct{}
	// hosts は追加で許す Host ヘッダ。origins から導く。
	hosts map[string]struct{}
	// hint は許すオリジンの足し方の案内。配線から受け取る（ADR 0083）。
	hint string
}

func newOriginGuard(allowed []string, hint string) originGuard {
	g := originGuard{
		origins: make(map[string]struct{}, len(allowed)),
		hosts:   make(map[string]struct{}, len(allowed)),
		hint:    hint,
	}

	for _, raw := range allowed {
		origin := normalizeOrigin(raw)
		if origin == "" {
			continue
		}
		g.origins[origin] = struct{}{}

		// Host ヘッダには scheme が付かない。同じ設定で両方を許すために、
		// オリジンから host[:port] を取り出しておく。利用者に 2 つの環境変数を
		// 書き分けさせると、片方だけ足して 403 のままになる。
		if u, err := url.Parse(origin); err == nil && u.Host != "" {
			host := strings.ToLower(u.Host)
			g.hosts[host] = struct{}{}
			// オリジンは既定のポートを落として揃えてあるが、Host ヘッダは
			// etoki.example:443 のように既定のポートを付けて届くこともある。
			// 同じオリジンなので、付いた形も許す。
			if u.Port() == "" {
				g.hosts[host+":"+defaultPorts[u.Scheme]] = struct{}{}
			}
		}
	}

	return g
}

// normalizeOrigin は比較できる形に揃える。オリジンとして読めなければ空を返す。
//
// 規則は ParseOrigin と同じ。許すオリジンの設定は組み立て口（etoki.New）が
// 先に ParseOrigin で検査して止めているので、ここで空になるのはブラウザが
// 送ってきた Origin（"null" など）のほう。
func normalizeOrigin(raw string) string {
	origin, err := ParseOrigin(raw)
	if err != nil {
		return ""
	}
	return origin
}

// defaultPorts はスキームごとの既定のポート。ブラウザは Origin に付けない。
var defaultPorts = map[string]string{"http": "80", "https": "443"}

// ParseOrigin は設定に書かれたオリジン（公開 URL と、追加で許すオリジン）を
// 読み、比べられる形（scheme://host[:port]）に揃えて返す（#507）。
//
// **通すのはオリジンの形だけ。** http / https 以外のスキーム、ホストの欠け、
// パス・クエリ・フラグメント・資格情報（user:pass@）、前後の空白があれば
// 弾く。揃えるのは大文字小文字、既定のポート（https の :443、http の :80）、
// 末尾の "/" だけ。**黙って捨てない。** 以前はスキームの無い値を捨て、パスを
// 落としていたので、書き損じたまま起動し、画面と API が全部 403 になってから
// 気づくことになった。etoki はサブパスで配らないので、パス付きの値は書き損じ。
//
// **公開しているのは組み立て口（etoki.New）が同じ規則で起動を止めるため。**
// 守る側（originGuard）と止める側で規則を書き写すと、片方だけ緩む。
//
// エラーには値を載せるが、資格情報は伏せる（Redacted）。
func ParseOrigin(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("origin is empty")
	}
	// 値は載せない。読む前なので伏せる手段が無く、資格情報まで出る。
	if strings.TrimSpace(raw) != raw {
		return "", errors.New("origin has surrounding spaces")
	}

	u, err := url.Parse(raw)
	if err != nil {
		// *url.Error は入力をそのまま文字列に載せるので、資格情報まで出る
		// （internal/baseurl と同じ理由）。運ぶのは中の理由だけにする。
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return "", fmt.Errorf("origin is not a URL: %w", err)
	}
	// "https:user:secret@etoki.example" のように // の無い形は、残りが丸ごと
	// Opaque に入る。資格情報も User ではなくそこに入り、Redacted は伏せないので、
	// 値を載せずに弾く（下の検査はどれも Redacted を載せる）。
	if u.Opaque != "" {
		return "", errors.New("origin must be written as scheme://host[:port]")
	}

	// 資格情報は値を載せずに、値を載せるどの検査よりも先に弾く。Redacted は
	// パスワードしか伏せないので、"https://<token>@…" のようにユーザー名の側に
	// 載せたトークンは出る。ここを通ったあとは User が無いので、下の検査が
	// 載せる Redacted は値そのものになる。
	if u.User != nil {
		return "", errors.New("origin: credentials are not allowed")
	}

	// スキームは url.Parse が小文字に揃えて返す（"HTTPS://…" は "https"）。
	// ホストは揃えないので、下で揃える。
	scheme := u.Scheme
	if _, ok := defaultPorts[scheme]; !ok {
		return "", fmt.Errorf("origin %q: scheme must be http or https", u.Redacted())
	}
	// url.Parse は "https:example.com"（Opaque）や "https://" も通す。
	if u.Hostname() == "" {
		return "", fmt.Errorf("origin %q: host is missing", u.Redacted())
	}
	if strings.HasSuffix(u.Host, ":") {
		return "", fmt.Errorf("origin %q: port is empty", u.Redacted())
	}
	// url.Parse はポートが数字だけかしか見ないので、:65536 も通す。ブラウザは
	// その URL を開けないので、書き損じとして弾く。
	if port := u.Port(); port != "" {
		if n, err := strconv.Atoi(port); err != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("origin %q: port is out of range", u.Redacted())
		}
	}
	if u.Path != "" && u.Path != "/" {
		return "", fmt.Errorf("origin %q: path is not allowed", u.Redacted())
	}
	// 空の "?"（ForceQuery）と空の "#" も弾く。url.Parse は空の fragment を
	// 落とすので、元の文字列で見る。
	if u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "#") {
		return "", fmt.Errorf("origin %q: query and fragment are not allowed", u.Redacted())
	}

	host := strings.ToLower(u.Host)
	if port := u.Port(); port == defaultPorts[scheme] {
		host = strings.TrimSuffix(host, ":"+port)
	}
	return scheme + "://" + host, nil
}

// IsLoopbackHost は host[:port] がループバックを指すかを返す。
//
// ポートは見ない。make dev では Vite の dev サーバー(:5173)が Host と Origin を
// そのまま転送するため、リッスンポートに絞ると開発時に落ちる。ポートを問わない
// ことで別のローカルアプリからも叩けるようになるが、利用者の端末で任意の
// サーバーを立てられる相手には、そもそもこの防御が意味を持たない。
//
// **公開しているのは組み立て口（etoki.New）が同じ判定を使うため。** リッスン
// アドレスがループバックかどうかで起動時の警告を決めるが、判定を書き写すと
// 「守っている側」と「知らせる側」が別々にずれる。
func IsLoopbackHost(host string) bool {
	if host == "" {
		return false
	}

	hostname := host
	if h, _, err := net.SplitHostPort(host); err == nil {
		hostname = h
	}

	// 判定そのものは外へ出る側（GitHub と LLM のアダプタ）と共有する。ここで
	// 剥がすのはポートと角括弧だけ。
	return loopback.Hostname(strings.Trim(hostname, "[]"))
}

func (g originGuard) allowsHost(host string) bool {
	if IsLoopbackHost(host) {
		return true
	}
	_, ok := g.hosts[strings.ToLower(host)]
	return ok
}

func (g originGuard) allowsOrigin(origin string) bool {
	// "null" は sandbox された iframe や file:// から来る。ホスト名を持たない
	// ので、ループバック判定にも許可リストにも引っかからない。
	normalized := normalizeOrigin(origin)
	if normalized == "" {
		return false
	}
	if u, err := url.Parse(normalized); err == nil && IsLoopbackHost(u.Host) {
		return true
	}
	_, ok := g.origins[normalized]
	return ok
}

// handler は Host と Origin を検証するミドルウェアを返す。
//
// Origin が無いリクエストは通す。ブラウザは cross-origin の POST に必ず
// Origin を付ける一方、curl やスクリプトは付けない。攻撃者のページから
// Origin を省略・偽装することはできないので、この非対称性は安全側に働く。
//
// ただしサブリソース読み込み（<img> など）の GET には Origin が付かない。
// etoki の GET は 1 つを除いて副作用を持たず、応答も CORS で読めないため
// 許容している。
//
// **例外は /api/auth/callback だけ。** 認証基盤からのトップレベル遷移なので
// GET 以外にできず、セッションを張るという副作用を持つ。そこは Origin では
// なく state が守っている（サーバー発行・単回使用・期限つき）。送り出し側の
// /api/auth/login を POST にしてあるのも、state の発行を Origin 検証の内側に
// 置くため（ADR 0015）。
//
// これ以上 GET に副作用を持たせるなら、この判断ごと見直すこと（ADR 0013）。
func (g originGuard) handler(logger *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !g.allowsHost(c.Request.Host) {
			g.reject(c, logger, "host is not allowed", slog.String("host", c.Request.Host))
			return
		}

		if origin := c.GetHeader("Origin"); origin != "" && !g.allowsOrigin(origin) {
			g.reject(c, logger, "origin is not allowed", slog.String("origin", origin))
			return
		}

		c.Next()
	}
}

func (g originGuard) reject(c *gin.Context, logger *slog.Logger, msg string, attr slog.Attr) {
	logger.WarnContext(c.Request.Context(), "rejected cross-site request",
		slog.String("path", c.Request.URL.Path),
		slog.String("reason", msg),
		attr,
	)

	// 何を許すかは応答に載せない。攻撃者が許可リストを総当たりで
	// 探れるようにする理由がない。載せるのは足し方の案内だけ。
	c.Abort()
	errorJSON(c, http.StatusForbidden, apitypes.ErrorCodeCrossSiteRejected,
		withHint("forbidden: request did not come from a local origin", g.hint))
}
