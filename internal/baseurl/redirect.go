package baseurl

import (
	"fmt"
	"net/http"
)

// maxRedirects はリダイレクトを追う上限。net/http の既定と同じ値。
// CheckRedirect を差すと既定の打ち切りも外れるので、自分で持つ。
const maxRedirects = 10

// KeepWithinOrigin は、リダイレクトで資格情報が別のオリジンへ運ばれないように
// した hc の写しを返す。資格情報を送るクライアントはどれもこれを通す。
//
// net/http はリダイレクト先へ元のヘッダを写す。落とすのは別のホストへ移るときの
// Authorization と Cookie だけで、x-api-key のような独自のヘッダは写したまま送る。
// **https から同じホストの http への移動では Authorization も落とさない。** 307 と
// 308 では本文（client_secret など）もそのまま送り直す。[Parse] で BaseURL を
// 検査しても、リダイレクト先は検査をすり抜ける。
//
// 追ってよいのは、最初のリクエストと同じスキームとホスト（ポートを含む）だけ。
// 資格情報を外しつつ追う形にはしない。要る相手が別のオリジンへ向けたなら、外して
// 送っても届くのは 401 で、本文だけが渡る。
//
// what はエラーに載せる送り先の名前（[Parse] と同じ）。hc は呼び出し元のものなので
// 書き換えない。呼び出し元の CheckRedirect は、こちらの検査を通ったあとに呼ぶ。
func KeepWithinOrigin(what string, hc *http.Client) *http.Client {
	guarded := *hc
	next := hc.CheckRedirect
	guarded.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		first := via[0].URL
		if req.URL.Scheme != first.Scheme || req.URL.Host != first.Host {
			return fmt.Errorf(
				"etoki: %s endpoint redirected to %s://%s; redirects to another origin are not followed because the request carries credentials",
				what, req.URL.Scheme, req.URL.Host)
		}
		if next != nil {
			return next(req, via)
		}
		if len(via) >= maxRedirects {
			return fmt.Errorf("stopped after %d redirects", maxRedirects)
		}
		return nil
	}
	return &guarded
}
