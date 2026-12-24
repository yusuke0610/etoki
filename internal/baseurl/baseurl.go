// Package baseurl は外へ出る呼び出しの送り先を検査する。起点（BaseURL）の形
// （[Parse]）と、リダイレクト先（[KeepWithinOrigin]）を見る。
//
// GitHub と LLM のアダプタが読む。リダイレクト先はログインのアダプタも見る。
// **検査を書き写さないためにここに置く**（#277）。GitHub と LLM は、どちらも
// 送り先を base にパスを足した文字列で作るので、形の約束が同じになる。
// 写すと、片方だけ直したときにもう片方へ同じ穴（#138）が残る。
//
// **http を許すかどうかはここで決めない。** GitHub はループバックにだけ許し、
// LLM は鍵を持つときだけループバックに限る。変わる理由が別なので、判定は
// 呼び出し側が持つ（ループバックの判定は internal/loopback）。
package baseurl

import (
	"errors"
	"fmt"
	"net/url"
	"strings"
)

// Parse は raw を送り先の起点として読み、形を検査する。
//
// what はエラーに載せる送り先の名前（"github" / "llm"）。エラーは
// `etoki: invalid <what> base url ...` の形で、URL に埋め込まれた資格情報は
// 伏せる（[Redacted]）。ホストの無い形は値を載せない。
func Parse(what, raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil {
		// *url.Error は入力の URL をそのまま文字列に載せるので、埋め込まれた
		// 資格情報まで出る（#284）。運ぶのは中の理由だけにする。
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, fmt.Errorf("etoki: invalid %s base url: %w", what, err)
	}
	// ホストの無い形は、値を載せずに、値を載せるどの検査よりも先に弾く。
	// url.Parse は `//` の無い形（"https:user:secret@host"）も `/` が 1 つの形
	// （"https:/user:secret@host"）も通し、資格情報を User ではなく Opaque や
	// Path に入れる。Redacted が伏せるのは User だけなので、値を載せると出る。
	// ホストの無い URL はどのみち送り先にならない（スキームだけ見て通すと、
	// 呼び出したときに "no Host in request URL" として初めて失敗する）。
	if u.Opaque != "" || u.Hostname() == "" {
		return nil, fmt.Errorf("etoki: invalid %s base url: must be written as scheme://host[:port][/path]", what)
	}
	// ここから下はホストがあるので、資格情報が入るのは User だけ。
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("etoki: invalid %s base url %q: scheme must be http or https",
			what, Redacted(u))
	}
	// クエリと fragment は弾く。送り先は base にパスを足した文字列なので、
	// "?x=1" が付いていると足したぶんが path ではなくクエリの一部として飛ぶ。
	// 黙って別の URL を叩くより、起動時に落とす。空の "?"（ForceQuery）と
	// 空の "#" も同じ（#138）。
	if u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "#") {
		return nil, fmt.Errorf("etoki: invalid %s base url %q: query and fragment are not allowed",
			what, Redacted(u))
	}
	return u, nil
}

// Redacted は u をエラーに載せる文字列にする。ユーザー名とパスワードを
// まとめて "xxxxx" に置き換える。
//
// url.URL.Redacted はパスワードしか伏せない。"https://<token>@host" のように
// トークンをユーザー名の側に載せる書き方は珍しくなく、それでは出てしまう。
// 資格情報があったことは "xxxxx@" で残す（書き損じの場所を探す手掛かりになる）。
func Redacted(u *url.URL) string {
	if u.User == nil {
		return u.String()
	}
	c := *u
	c.User = url.User("xxxxx")
	return c.String()
}
