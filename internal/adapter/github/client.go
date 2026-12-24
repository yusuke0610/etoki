// Package github は port.GitHubClient の実装を提供する。
//
// GraphQL を net/http で直接叩く。GitHub SDK を go.mod に持ち込まないのは、
// コアが特定の基盤を意識しないという方針の帰結（ADR 0001）。
package github

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/yusuke0610/etoki/internal/baseurl"
	"github.com/yusuke0610/etoki/internal/loopback"
	"github.com/yusuke0610/etoki/internal/retryafter"
	"github.com/yusuke0610/etoki/port"
)

// DefaultBaseURL は GitHub API のホスト。
const DefaultBaseURL = "https://api.github.com"

// 環境変数名。
//
// EnvToken を公開しているのは、配線（cmd/etoki）が「GitHub が設定されていない」
// ときの案内を同じ名前から組むため（ADR 0083）。
const (
	EnvToken   = "ETOKI_GITHUB_TOKEN" //nolint:gosec // 環境変数の名前で、資格情報の値ではない（G101）
	envBaseURL = "ETOKI_GITHUB_BASE_URL"
)

// defaultTimeout は 1 回の呼び出しを待つ上限。
const defaultTimeout = 30 * time.Second

// maxResponseBytes は応答ボディを読む上限。
const maxResponseBytes = 10 << 20 // 10 MiB

// ErrTokenRequired はトークンが設定されていないことを表す。
var ErrTokenRequired = errors.New("etoki: github token is required")

// Config は Client の設定。
type Config struct {
	// BaseURL は GitHub API のルート。空なら DefaultBaseURL。
	//
	// GraphQL は {BaseURL}/graphql に送る。GHES に
	// 向けられるとは言わない。認可側（auth/github）のホストを差し替える口が
	// 無く、GHES で確かめてもいない。
	BaseURL string
	// Token は Authorization ヘッダに載せる PAT。必須。
	//
	// 誰がログインしていても、GitHub はこの 1 本で叩く（ADR 0106）。
	Token string
	// HTTPClient は差し替え用。nil なら既定のタイムアウトを持つものを作る。
	HTTPClient *http.Client
}

// ConfigFromEnv は ETOKI_GITHUB_TOKEN と ETOKI_GITHUB_BASE_URL から設定を読む。
//
// 値の検証は行わない。既定への差し戻しと BaseURL の検証は New が行う。
func ConfigFromEnv() Config {
	return Config{
		Token:   os.Getenv(EnvToken),
		BaseURL: os.Getenv(envBaseURL),
	}
}

// Client は GitHub Projects v2 を GraphQL で操作する。
type Client struct {
	base  string
	token string
	http  *http.Client
}

// New は Config を検証して Client を作る。
//
// BaseURL は起動時に検証する。綴り間違いを実行時まで持ち越すと、作成先の
// 一覧や作成の失敗として現れて原因の切り分けが遠回りになる。
func New(cfg Config) (*Client, error) {
	if cfg.Token == "" {
		return nil, fmt.Errorf("%w: set Config.Token or %s", ErrTokenRequired, EnvToken)
	}

	base := cfg.BaseURL
	if base == "" {
		base = DefaultBaseURL
	}
	// 形（スキーム・ホスト・クエリと fragment）は llm と同じ検査を通す。
	u, err := baseurl.Parse("github", base)
	if err != nil {
		return nil, err
	}
	// **http はループバックにだけ許す。** この口を開けたのは手元の偽物に向ける
	// ため（ADR 0050）で、http で届く GitHub は無い。綴りの誤り 1 つで本物の
	// トークンを平文で外へ送らない。
	if u.Scheme == "http" && !loopback.Hostname(u.Hostname()) {
		return nil, fmt.Errorf("etoki: invalid github base url %q: http is allowed only for loopback", baseurl.Redacted(u))
	}

	c := &Client{
		base:  strings.TrimRight(base, "/"),
		token: cfg.Token,
		http:  cfg.HTTPClient,
	}
	if c.http == nil {
		c.http = &http.Client{Timeout: defaultTimeout}
	}
	// 上の BaseURL の検査は、リダイレクト先には効かない。
	c.http = baseurl.KeepWithinOrigin("github", c.http)

	return c, nil
}

// nextCursor は次のページのカーソルを返す。次が無ければ (nil, nil)。
//
// カーソルが空、あるいは前回から進んでいないなら、辿り続けても同じページを
// 取り直すだけで終わらない。打ち切ってエラーにする。
func nextCursor(what string, hasNext bool, endCursor string, after *string) (*string, error) {
	if !hasNext {
		return nil, nil
	}
	if endCursor == "" || (after != nil && endCursor == *after) {
		return nil, fmt.Errorf("github: %s pagination did not advance (cursor %q)", what, endCursor)
	}
	return &endCursor, nil
}

// do は GraphQL を 1 回叩き、data を out に詰める。
//
// **戻り値に名前を付けているのは、下の defer で待ち時間を添えるため**（#443）。
func (c *Client) do(ctx context.Context, query string, vars map[string]any, out any) (err error) {
	body, err := json.Marshal(graphQLRequest{Query: query, Variables: vars})
	if err != nil {
		return fmt.Errorf("marshal request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.base+"/graphql", bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("content-type", "application/json")

	req.Header.Set("authorization", "Bearer "+c.token)

	resp, err := c.http.Do(req)
	if err != nil {
		// url.Error は URL を含むが、トークンはヘッダにしか無いので漏れない。
		return fmt.Errorf("call github graphql: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	// 応答のヘッダが待つ長さを名乗っていれば、ここから返る失敗に添える（ADR 0130）。
	// **返す口ごとに書かない。** レート制限は 403 / 429 でも、200 の GraphQL の
	// errors でも来る。口ごとに書くと、足した口だけが待ち時間を落とす。
	defer func() { err = withRateLimitWait(resp.Header, err, time.Now()) }()

	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return fmt.Errorf("read response: %w", err)
	}

	if resp.StatusCode != http.StatusOK {
		return statusError(resp, raw)
	}

	var envelope graphQLResponse
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return fmt.Errorf("decode response: %w", err)
	}

	// GraphQL は HTTP 200 でもボディに errors を返す。ステータスコードだけを
	// 見て成功と判断すると、何も作られていないのに成功として進んでしまう。
	if len(envelope.Errors) > 0 {
		err := fmt.Errorf("github graphql: %s", joinErrors(envelope.Errors))
		// 権限不足は HTTP 200 のボディに載って返る。文字列のままだと呼び出し側が
		// 「作れない相手だった」と判断できず、500 に落ちる（ADR 0017）。
		if hasForbidden(envelope.Errors) {
			err = fmt.Errorf("%w: %w", port.ErrForbidden, err)
		}
		// **data が無ければ実行は始まっていない**（GraphQL の request error）。
		// 一次のレート制限もここに来る。data があれば field error で、仕様は
		// それより前の副作用を否定しないので、FORBIDDEN でも名乗らない
		// （ADR 0056 の追記、#438）。null も「ある」に数える。実行中のエラーで
		// 全体が null になる形が仕様にある。
		if len(envelope.Data) == 0 {
			err = fmt.Errorf("%w: %w", port.ErrNotAccepted, err)
		} else if allNotFound(envelope.Errors) && string(envelope.Data) != "null" {
			// 消えた node を引くと、`node: null` に NOT_FOUND が添えて返る。
			// 「無かった」と読むかは呼び出し側が決める（draftIssueContent）。
			// data が丸ごと null なら、どこまで読めたのかが分からないので名乗らない。
			err = fmt.Errorf("%w: %w", errNotFound, err)
		}
		return err
	}
	if len(envelope.Data) == 0 {
		return errors.New("github graphql: response had no data")
	}

	if err := json.Unmarshal(envelope.Data, out); err != nil {
		return fmt.Errorf("decode data: %w", err)
	}

	return nil
}

// statusError は 2xx 以外の応答をエラーにする。
//
// レート制限は原因が分かるようリセット時刻を添える。トークンはヘッダにしか
// 載せていないので、応答をそのまま含めても漏れない。
func statusError(resp *http.Response, raw []byte) error {
	var msg struct {
		Message string `json:"message"`
	}
	detail := truncate(string(raw), 200)
	if err := json.Unmarshal(raw, &msg); err == nil && msg.Message != "" {
		detail = msg.Message
	}

	// 401 は sentinel に寄せる。文字列のままだと UI が「再ログインが要る」と
	// 判断できない（ADR 0015）。ステータスは他と揃えて残す。
	//
	// 呼び出し手を特定できなければ書き込めないので、受理していないとも名乗る
	// （ADR 0056 の追記、#438）。
	if resp.StatusCode == http.StatusUnauthorized {
		return fmt.Errorf("%w: %w: github api: %d: %s",
			port.ErrNotAuthenticated, port.ErrNotAccepted, resp.StatusCode, detail)
	}

	// **レート制限の判定を 403 より先に置く。** GitHub はレート制限も 403 で
	// 返すが、それは権限の問題ではない。待てば通るものを「権限がありません」と
	// 見せると、利用者は直しようのない原因を疑うことになる。
	//
	// 二次レート制限は残数を減らさず、retry-after だけを付けて 403 を返す。
	// 残数しか見ていないと、これが権限不足に化ける。
	//
	// **受理していないと名乗るのは 403 と 429 だけ。** GitHub の文書がレート制限に
	// 挙げるステータスで、待ってから送り直せと指示している。5xx に retry-after が
	// 付いても、受け付けたうえで落ちたのかは分からない（ADR 0056 の追記、#438）。
	var err error
	if after := resp.Header.Get("retry-after"); after != "" {
		err = fmt.Errorf("github api: %d: %s (rate limited, retry-after: %s)",
			resp.StatusCode, detail, after)
	} else if remaining := resp.Header.Get("x-ratelimit-remaining"); remaining == "0" {
		err = fmt.Errorf("github api: %d: %s (rate limit resets at %s)",
			resp.StatusCode, detail, resp.Header.Get("x-ratelimit-reset"))
	}
	if err != nil {
		if resp.StatusCode == http.StatusForbidden || resp.StatusCode == http.StatusTooManyRequests {
			return fmt.Errorf("%w: %w", port.ErrNotAccepted, err)
		}
		return err
	}

	// 403 も 401 と同じく sentinel に寄せる。ただし分けておく。ログインし直しても
	// 解決しないので、UI の打ち手が違う。招待されただけでリポジトリに権限が無い
	// 利用者はここに来る（ADR 0017）。
	if resp.StatusCode == http.StatusForbidden {
		return fmt.Errorf("%w: github api: %d: %s", port.ErrForbidden, resp.StatusCode, detail)
	}

	return fmt.Errorf("github api: %d: %s", resp.StatusCode, detail)
}

// withRateLimitWait は、GitHub が待つ長さを名乗った応答の失敗に、待ち終わる時刻を
// 添える（#443、ADR 0130）。err が nil なら何もしない。
//
// 読むのは statusError がレート制限と見なすのと同じ 2 つ。retry-after（二次
// レート制限）を先に見て、無ければ残数が 0 のときの x-ratelimit-reset（一次、
// 解ける時刻の epoch 秒）を見る。**残数が残っているときの reset は読まない。**
// いつでも付くヘッダなので、レート制限でない失敗に待ち時間を添えることになる。
//
// **ログインし直しが要る失敗（401）には添えない。** statusError もレート制限より
// 先に 401 を見る。待っても直らない失敗で待ちにいかせない。
//
// GitHub の文書は、どちらも無い二次レート制限に「少なくとも 1 分」待てと言う。
// それは名乗った長さではないので添えない（port.WithRetryAt の doc コメント）。
func withRateLimitWait(h http.Header, err error, now time.Time) error {
	if err == nil || errors.Is(err, port.ErrNotAuthenticated) {
		return err
	}
	if at, ok := retryafter.Parse(h.Get("retry-after"), now); ok {
		return port.WithRetryAt(err, at)
	}
	if h.Get("x-ratelimit-remaining") != "0" {
		return err
	}
	reset, perr := strconv.ParseInt(strings.TrimSpace(h.Get("x-ratelimit-reset")), 10, 64)
	if perr != nil {
		return err
	}
	if at := time.Unix(reset, 0); at.After(now) {
		return port.WithRetryAt(err, at)
	}
	return err
}

// hasForbidden は GraphQL のエラーに権限不足が含まれるかを返す。
//
// GitHub は権限で拒むとき type に FORBIDDEN、スコープ不足のときに
// INSUFFICIENT_SCOPES を入れる。前者は相手の権限、後者はトークンの権限で、
// 利用者から見ればどちらも「書けない」。
// errNotFound は、field error がどれも NOT_FOUND だったことを表す。
//
// アダプタの外へは出さない。何が無かったのかはクエリごとに違うので、意味の
// ある sentinel への写しは呼び出し側が行う。
var errNotFound = errors.New("github graphql: not found")

// allNotFound は、エラーがどれも NOT_FOUND かを返す。ほかの種類が混ざれば、
// 無かったとは言えない。
func allNotFound(errs []graphQLError) bool {
	for _, e := range errs {
		if e.Type != "NOT_FOUND" {
			return false
		}
	}
	return len(errs) > 0
}

func hasForbidden(errs []graphQLError) bool {
	for _, e := range errs {
		if e.Type == "FORBIDDEN" || e.Type == "INSUFFICIENT_SCOPES" {
			return true
		}
	}
	return false
}

// joinErrors は GraphQL のエラーを 1 行にまとめる。
func joinErrors(errs []graphQLError) string {
	msgs := make([]string, len(errs))
	for i, e := range errs {
		if e.Type == "" {
			msgs[i] = e.Message
			continue
		}
		msgs[i] = e.Type + ": " + e.Message
	}
	return strings.Join(msgs, "; ")
}

// truncate は s を n ルーンまでに切る。
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "..."
}

// graphQLRequest は GraphQL のリクエストボディ。
type graphQLRequest struct {
	Query     string         `json:"query"`
	Variables map[string]any `json:"variables,omitempty"`
}

// graphQLResponse は GraphQL の応答エンベロープ。
type graphQLResponse struct {
	Data   json.RawMessage `json:"data"`
	Errors []graphQLError  `json:"errors"`
}

type graphQLError struct {
	Type    string `json:"type"`
	Message string `json:"message"`
}

// pageInfo は GraphQL の Relay ページング情報。
type pageInfo struct {
	HasNextPage bool   `json:"hasNextPage"`
	EndCursor   string `json:"endCursor"`
}
