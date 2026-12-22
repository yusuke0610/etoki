// Package llm は port.LLMClient の既定実装を提供する。
//
// wire format は Anthropic Messages API 形状に固定してある（ADR 0005）。
//
// 差し替えの継ぎ目は 2 段ある（ADR 0008）。どちらもコア側に分岐を入れない。
//
//   - wire format は同じで認証やヘッダだけが違う（社内ゲートウェイ等）
//     … Config.HTTPClient に RoundTripper を差す。この実装をそのまま使える。
//   - wire format ごと違う（Bedrock / Vertex AI / OpenAI 互換等）
//     … port.LLMClient を自前で実装し etoki.New に渡す。この実装は使わない。
package llm

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/yusuke0610/etoki/internal/baseurl"
	"github.com/yusuke0610/etoki/internal/loopback"
	"github.com/yusuke0610/etoki/internal/retryafter"
	"github.com/yusuke0610/etoki/port"
)

// 既定値。ETOKI_LLM_* で差し替えられる。
const (
	// DefaultBaseURL は Messages API のホスト。
	DefaultBaseURL = "https://" + anthropicHost
	// DefaultModel は既定のモデル（ADR 0005）。
	DefaultModel = "claude-opus-5-6"
	// DefaultMaxTokens は 1 回の応答で許す上限。
	//
	// claude-opus-5-6 は thinking が常に有効で、max_tokens は思考と本文の
	// 合計に効く。注釈 1 つ分の JSON には十分だが、思考のぶんの余裕を見て
	// 本文の見積もりより大きく取っている。
	DefaultMaxTokens = 16000
)

// anthropicHost は Anthropic の Messages API のホスト名。
//
// 思考を切る設定（ThinkingDisabled）を、ここへ向けたときに断るのにも使う。
const anthropicHost = "api.anthropic.com"

// anthropicVersion は Messages API が要求するバージョンヘッダ。
const anthropicVersion = "2023-06-01"

// ThinkingDisabled は Config.Thinking に置ける唯一の値。思考を切らせる（ADR 0104）。
const ThinkingDisabled = "disabled"

// Efforts は Config.Effort に置ける値。Messages API の output_config.effort が
// 受ける段階を、低いほうから並べる（ADR 0121）。
var Efforts = []string{"low", "medium", "high", "xhigh", "max"}

// maxResponseBytes は応答ボディを読む上限。
const maxResponseBytes = 10 << 20 // 10 MiB

// maxRedirects はリダイレクトを追う上限。net/http の既定と同じ値。
// CheckRedirect を差すと既定の打ち切りも外れるので、自分で持つ。
const maxRedirects = 10

// 環境変数名。
//
// EnvBaseURL と EnvAPIKey を公開しているのは、配線（cmd/etoki）が「LLM が
// 設定されていない」ときの案内を同じ名前から組むため（ADR 0083）。
const (
	EnvBaseURL  = "ETOKI_LLM_BASE_URL"
	EnvAPIKey   = "ETOKI_LLM_API_KEY" //nolint:gosec // 環境変数の名前で、資格情報の値ではない（G101）
	envModel    = "ETOKI_LLM_MODEL"
	envThinking = "ETOKI_LLM_THINKING"
	envEffort   = "ETOKI_LLM_EFFORT"
)

// Config は Client の設定。
type Config struct {
	// BaseURL は Messages API のホスト。空なら DefaultBaseURL。
	//
	// ローカルの Anthropic 互換プロキシに向ける場合はここを差し替える。
	BaseURL string

	// APIKey は x-api-key ヘッダに載せる鍵。
	//
	// 空でもよい。その場合ヘッダ自体を送らない。認証を要求しないローカルの
	// エンドポイントや、認証を HTTPClient 側で行う構成があるため。鍵が要る
	// のに空なら、呼び出したときに 401 として返る。
	APIKey string

	// Model はモデル ID。空なら DefaultModel。
	Model string

	// MaxTokens は 1 回の応答の上限。0 以下なら DefaultMaxTokens。
	MaxTokens int

	// Thinking は思考（thinking）の送り方。空なら送らない（既定）。
	//
	// ThinkingDisabled なら {"type": "disabled"} を送り、思考を切らせる。手元の
	// LLM 向けの設定で、Anthropic の接続先では New が断る（ADR 0104）。ほかの値も
	// New が断る。
	Thinking string

	// Effort は思考の深さ（output_config.effort）。空なら送らない（既定）。
	//
	// 置けるのは Efforts のどれか。ほかの値は New が断る。空のときにモデルの既定へ
	// 任せるのは、Anthropic 互換の口（Ollama など）が知らない項目で弾かないように
	// するため（ADR 0121）。
	Effort string

	// HTTPClient は差し替え用。nil なら待つ上限を持たないものを作る。
	//
	// 1 回の呼び出しを待つ上限はユースケース層が ctx で掛ける（ADR 0104）。ここに
	// Timeout を持たせると、短いほうで切れる。
	//
	// x-api-key 以外の認証を使う基盤に載せ替えるときは、ここに RoundTripper を
	// 差してヘッダを付け替える。etoki 側のコードは触らずに済む（ADR 0008）。
	HTTPClient *http.Client
}

// ConfigFromEnv は ETOKI_LLM_* から設定を読む。
//
// 値の検証は行わない。未設定の項目は空のまま返し、既定への差し戻しは New が行う。
func ConfigFromEnv() Config {
	return Config{
		BaseURL:  os.Getenv(EnvBaseURL),
		APIKey:   os.Getenv(EnvAPIKey),
		Model:    os.Getenv(envModel),
		Thinking: os.Getenv(envThinking),
		Effort:   os.Getenv(envEffort),
	}
}

// Client は Anthropic Messages API 形状のエンドポイントを 1 回叩く。
type Client struct {
	baseURL   string
	apiKey    string
	model     string
	maxTokens int
	// thinking は送る thinking。nil なら送らない。
	thinking *thinkingParam
	// effort は送る output_config.effort。空なら送らない。
	effort string
	http   *http.Client
}

// New は Config を検証して Client を作る。
//
// API キーの有無は検証しない。認証不要のエンドポイントも想定するため、鍵が
// 要るかどうかは向き先次第で、ここでは判断できない（ADR 0008）。
//
// BaseURL だけは起動時に検証する。綴り間違いを実行時まで持ち越すと、解釈の
// 失敗として現れて原因の切り分けが遠回りになる。
func New(cfg Config) (*Client, error) {
	base := orDefault(cfg.BaseURL, DefaultBaseURL)
	// 形（スキーム・ホスト・クエリと fragment）は github と同じ検査を通す。
	u, err := baseurl.Parse("llm", base)
	if err != nil {
		return nil, err
	}
	// **鍵を持つときだけ、http はループバックに限る**（#64）。鍵は x-api-key
	// ヘッダで毎回送るので、http で外へ向けると平文で流れる。綴りの誤り 1 つで
	// そうならないようにする（github 側と同じ理由）。
	//
	// github 側と違って一律には禁じない。LAN 内のローカル LLM に http で向ける
	// 使い方があり（ADR 0008）、鍵が無ければ流れるものも無い。RoundTripper で
	// 認証を付け替える構成（ADR 0008）は、何を載せるかをここから知れないので
	// 見ない。
	if cfg.APIKey != "" && u.Scheme == "http" && !loopback.Hostname(u.Hostname()) {
		return nil, fmt.Errorf(
			"etoki: invalid llm base url %q: http is allowed only for loopback when an api key is set",
			baseurl.Redacted(u))
	}

	thinking, err := thinkingFor(cfg.Thinking, u.Hostname())
	if err != nil {
		return nil, err
	}

	if cfg.Effort != "" && !slices.Contains(Efforts, cfg.Effort) {
		// 知らない値を送らないに倒すと、深くしたつもりの思考が黙ってモデルの
		// 既定のまま残る（thinkingFor と同じ理由）。
		return nil, fmt.Errorf("etoki: unknown llm effort %q: one of %s is accepted",
			cfg.Effort, strings.Join(Efforts, ", "))
	}

	c := &Client{
		baseURL:   strings.TrimRight(base, "/"),
		apiKey:    cfg.APIKey,
		model:     orDefault(cfg.Model, DefaultModel),
		maxTokens: cfg.MaxTokens,
		thinking:  thinking,
		effort:    cfg.Effort,
		http:      cfg.HTTPClient,
	}
	if c.maxTokens <= 0 {
		c.maxTokens = DefaultMaxTokens
	}
	// **待つ上限をここで持たない**（ADR 0104）。1 回の呼び出しを待つ上限は
	// ユースケース層が ctx で掛ける。ここにも持たせると、設定で延ばしてもこちらが
	// 先に切る。
	if c.http == nil {
		c.http = &http.Client{}
	}
	if c.apiKey != "" {
		c.http = keepKeyWithinOrigin(c.http)
	}

	return c, nil
}

// keepKeyWithinOrigin は、リダイレクトで鍵が別のオリジンへ運ばれないようにした
// hc の写しを返す。
//
// net/http はリダイレクト先へ元のヘッダを写す。別のホストへ移るときに落とす
// のは Authorization と Cookie だけで、x-api-key は写したまま送る。https から
// http への移動も止めない。New で BaseURL を検査しても、リダイレクト先は検査を
// すり抜ける。
//
// 追ってよいのは、最初のリクエストと同じスキームとホスト（ポートを含む）だけ。
// 鍵を外しつつ追う形にはしない。鍵の要る相手が別のオリジンへ向けたなら、鍵を
// 外して送っても届くのは 401 で、本文（ボードの画像）だけが渡る。
//
// hc は呼び出し元のものなので書き換えない。呼び出し元の CheckRedirect は、
// こちらの検査を通ったあとに呼ぶ。
func keepKeyWithinOrigin(hc *http.Client) *http.Client {
	guarded := *hc
	next := hc.CheckRedirect
	guarded.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		first := via[0].URL
		if req.URL.Scheme != first.Scheme || req.URL.Host != first.Host {
			return fmt.Errorf(
				"etoki: llm endpoint redirected to %s://%s; redirects to another origin are not followed while an api key is set",
				req.URL.Scheme, req.URL.Host)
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

// thinkingFor は Config.Thinking を、送る thinking に読み替える。空なら送らない。
//
// **知らない値は断る。** 読めない値を既定（送らない）に倒すと、切ったつもりの
// 思考が黙って残る。
//
// **Anthropic の接続先では断る。** claude-opus-5-6 は思考を切れず、切ろうとすると
// 400 が返る（apiRequest のコメント）。見分けられるのは
// 接続先のホスト名までで、その先が Anthropic へ転送するプロキシかどうかは
// 分からない。ホスト名は大文字小文字を区別せず、末尾の点も同じ名前として見る。
func thinkingFor(setting, host string) (*thinkingParam, error) {
	switch setting {
	case "":
		return nil, nil
	case ThinkingDisabled:
		if strings.EqualFold(strings.TrimSuffix(host, "."), anthropicHost) {
			return nil, fmt.Errorf("etoki: llm thinking %q is not accepted for %s: "+
				"thinking cannot be disabled on current claude models; lower it with %s instead",
				setting, anthropicHost, envEffort)
		}
		return &thinkingParam{Type: ThinkingDisabled}, nil
	default:
		return nil, fmt.Errorf("etoki: unknown llm thinking %q: only %q is accepted", setting, ThinkingDisabled)
	}
}

// orDefault は s が空なら fallback を返す。
func orDefault(s, fallback string) string {
	if s == "" {
		return fallback
	}
	return s
}

// Complete は 1 回分のリクエストを送り、本文テキストを返す。
func (c *Client) Complete(ctx context.Context, req port.VisionRequest) (port.VisionResponse, error) {
	body, err := json.Marshal(c.buildRequest(req))
	if err != nil {
		return port.VisionResponse{}, fmt.Errorf("marshal request: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/v1/messages", bytes.NewReader(body))
	if err != nil {
		return port.VisionResponse{}, fmt.Errorf("build request: %w", err)
	}
	httpReq.Header.Set("content-type", "application/json")
	httpReq.Header.Set("anthropic-version", anthropicVersion)
	// 鍵が無いなら送らない。空の x-api-key を送ると、認証不要の相手が
	// かえって弾くことがある。
	if c.apiKey != "" {
		httpReq.Header.Set("x-api-key", c.apiKey)
	}

	httpResp, err := c.http.Do(httpReq)
	if err != nil {
		// url.Error は URL を含むが、鍵はヘッダにしか無いので漏れない。
		return port.VisionResponse{}, transportError(ctx, "call messages api", err)
	}
	defer func() { _ = httpResp.Body.Close() }()

	// 読み込む量に上限を設ける。BaseURL は利用者が差し替えられるので、
	// 設定を誤ると想定外に大きな応答を掴みうる。max_tokens ぶんの JSON に対して
	// 十分な余裕があり、正常な応答で当たることはない。
	raw, err := io.ReadAll(io.LimitReader(httpResp.Body, maxResponseBytes))
	if err != nil {
		// 本文の途中で切れても、ヘッダはもう届いている。429・5xx が待つ長さを
		// 名乗っていたなら、切れたことで落とさない。
		return port.VisionResponse{}, withRetryAfter(httpResp.StatusCode, httpResp.Header,
			transportError(ctx, "read response", err))
	}

	if httpResp.StatusCode != http.StatusOK {
		return port.VisionResponse{}, statusError(httpResp.StatusCode, httpResp.Header, raw)
	}

	var resp apiResponse
	if err := json.Unmarshal(raw, &resp); err != nil {
		return port.VisionResponse{}, fmt.Errorf("decode response: %w", err)
	}

	usage := port.Usage{
		InputTokens:  resp.Usage.InputTokens,
		OutputTokens: resp.Usage.OutputTokens,
	}
	text, err := extractText(resp, c.maxTokens)
	if err != nil {
		// 打ち切り・拒否・本文の無い応答も HTTP 200 で返り、課金されている。
		// 失敗として返すぶん、使った量は失敗に添える（ADR 0031 の追記）。
		return port.VisionResponse{}, &port.UsageError{Usage: usage, Err: err}
	}

	return port.VisionResponse{Text: text, Raw: raw, Usage: usage}, nil
}

// buildRequest は VisionRequest を Messages API のリクエストに詰め替える。
func (c *Client) buildRequest(req port.VisionRequest) apiRequest {
	// 画像はテキストより前に置く。Messages API はこの順を前提にしている。
	blocks := make([]contentBlock, 0, len(req.Images)+1)
	for _, img := range req.Images {
		blocks = append(blocks, contentBlock{
			Type: "image",
			Source: &imageSource{
				Type:      "base64",
				MediaType: img.MediaType,
				// base64 エンコードは実装側の責務（port.Image のコメント）。
				Data: base64.StdEncoding.EncodeToString(img.Data),
			},
		})
	}
	blocks = append(blocks, contentBlock{Type: "text", Text: req.Text})

	r := apiRequest{
		Model:     c.model,
		MaxTokens: c.maxTokens,
		System:    req.System,
		Messages:  []apiMessage{{Role: "user", Content: blocks}},
		Thinking:  c.thinking,
	}
	if c.effort != "" {
		r.OutputConfig = &outputConfig{Effort: c.effort}
	}
	return r
}

// extractText は応答から本文テキストを取り出す。
//
// content の先頭が本文とは限らない。thinking が有効なモデルでは thinking
// ブロックが先に並ぶため、type が text のものだけを拾って連結する。
func extractText(resp apiResponse, maxTokens int) (string, error) {
	// refusal は HTTP 200 で返る。content を読む前に判定する。
	if resp.StopReason == "refusal" {
		if resp.StopDetails.Category == "" {
			return "", fmt.Errorf("%w: model refused the request", port.ErrLLMRefused)
		}
		return "", fmt.Errorf("%w: model refused the request: %s",
			port.ErrLLMRefused, resp.StopDetails.Category)
	}
	// 打ち切られた応答は JSON として壊れている。再送しても同じ結果になるので、
	// スキーマ違反ではなく呼び出しの失敗として返す。
	//
	// model_context_window_exceeded も打ち切り。出力の上限ではなくモデルの
	// コンテキスト長が尽きたときに返る（本文の途中までが入っていることがある）。
	// 読んで先へ渡すと、壊れた JSON が修正指示つきの再送に回り、入力が増えて
	// 同じところでまた切れる。
	switch resp.StopReason {
	case "max_tokens":
		return "", truncatedError(resp.Usage.OutputTokens, maxTokens)
	case "model_context_window_exceeded":
		return "", fmt.Errorf("%w: stop_reason is model_context_window_exceeded "+
			"(the model's context window ran out before the response finished)", port.ErrLLMTruncated)
	}

	var b strings.Builder
	for _, block := range resp.Content {
		if block.Type == "text" {
			b.WriteString(block.Text)
		}
	}
	if b.Len() == 0 {
		return "", fmt.Errorf("no text block in response (stop_reason=%q)", resp.StopReason)
	}

	return b.String(), nil
}

// truncatedError は打ち切りのエラーに、誰が切ったのかを添える。
//
// 送った上限（maxTokens）に届く前に max_tokens で返るのは、向こうのコンテキスト
// 長か、向こう自身の出力上限が先に尽きたとき。Ollama の既定のコンテキスト長は
// 4096 で、入力と出力の合計で切れる。どちらなのかは応答から分からないので、
// 両方を候補に挙げる。こちらの上限を上げても直らないので、見分けられるように
// しておく。使用量を返さない実装（0）では、どちらとも言えないので、上限に届いたとも言わず、
// 停止理由と使用量が分からないことだけを伝える。
//
// どの場合も port.ErrLLMTruncated を名乗る。誰が切ったかは画面の code では
// 分けず、続く文（詳細）に残す（ADR 0087）。
func truncatedError(outputTokens, maxTokens int) error {
	switch {
	case outputTokens <= 0:
		return fmt.Errorf("%w: stop_reason is max_tokens, but the backend did not report output token usage",
			port.ErrLLMTruncated)
	case outputTokens < maxTokens:
		return fmt.Errorf("%w: stopped at %d output tokens, before our limit of %d "+
			"(the backend's context window or its own output limit may be smaller)",
			port.ErrLLMTruncated, outputTokens, maxTokens)
	default:
		return fmt.Errorf("%w: reached our limit of %d output tokens", port.ErrLLMTruncated, maxTokens)
	}
}

// statusError は 2xx 以外の応答をエラーにする。
//
// API キーはヘッダにしか載せていないので、応答をそのまま含めても漏れない。
// ただし長さは切る。本文全体を載せるとログが読めなくなる。
//
// 429 と 5xx（Anthropic の過負荷 529 を含む）は port.ErrLLMOverloaded を
// 名乗る。時間をおけば通る見込みのある失敗で、設定を見直しても直らない
// （ADR 0087）。それ以外の 4xx（401 / 403 / 400 など）は名乗らない。鍵・
// 権限・リクエストの形の話で、打ち手は設定の側にある。
//
// 名乗ったうえで向こうが Retry-After を付けていれば、待ち終わる時刻を添える
// （#443、ADR 0130）。**名乗らない失敗には添えない。** 鍵の誤りに待ち時間を
// 添えると、待っても直らない失敗で待ちにいく。
func statusError(status int, header http.Header, raw []byte) error {
	var detail string
	var resp apiError
	if err := json.Unmarshal(raw, &resp); err == nil && resp.Error.Message != "" {
		detail = fmt.Sprintf("messages api: %d %s: %s", status, resp.Error.Type, resp.Error.Message)
	} else {
		detail = fmt.Sprintf("messages api: %d: %s", status, truncate(string(raw), 200))
	}

	if overloadedStatus(status) {
		return withRetryAfter(status, header, fmt.Errorf("%w: %s", port.ErrLLMOverloaded, detail))
	}
	return errors.New(detail)
}

// overloadedStatus は、待てば通る見込みの状態コード（429・5xx）かを返す。
func overloadedStatus(status int) bool {
	return status == http.StatusTooManyRequests || status >= http.StatusInternalServerError
}

// withRetryAfter は、429・5xx の応答が Retry-After で待つ長さを名乗っていれば、
// 待ち終わる時刻を err に添える（#443、ADR 0130）。
//
// **port.ErrLLMOverloaded を名乗る失敗にだけ添える。** 本文の読み取りでこちらが
// 切った（ctx の取り消しや期限）ときは時間切れで、待てば通る失敗ではない。
// 401 などそれ以外の状態コードにも添えない。
func withRetryAfter(status int, header http.Header, err error) error {
	if !overloadedStatus(status) || !errors.Is(err, port.ErrLLMOverloaded) {
		return err
	}
	if at, ok := retryafter.Parse(header.Get("retry-after"), time.Now()); ok {
		return port.WithRetryAt(err, at)
	}
	return err
}

// transportError は送り受けの途中の失敗を包む。
//
// **繋がったあとで向こうが接続を切ったら port.ErrLLMOverloaded を名乗る**（#444）。
// 応答の前に閉じられた（EOF）・リセットされた・本文の途中で切れた、のどれも、
// 向こうが落ちたか間の何かが切ったもので、打ち手は 5xx と同じ（時間をおいて試し、
// 続くなら接続先の状態を確かめる）。port の sentinel を増やさないのは ADR 0087 の
// 「増やすのは打ち手が違う原因が出てきたときだけ」による。
//
// **繋がらない失敗（接続を拒まれた・名前が引けない）は名乗らない。** 接続先の
// 設定の誤りが先に疑われる。**こちらが切ったときも名乗らない。** ctx の取り消しや
// 期限（1 回の上限、ADR 0104）で切れた接続も EOF やリセットに見えうるが、時間切れを
// 見分けるのは上限を掛けたユースケース層で、ここで「切れた」と読むと取り違える。
func transportError(ctx context.Context, what string, err error) error {
	if ctx.Err() == nil && droppedByPeer(err) {
		return fmt.Errorf("%w: connection dropped: %s: %w", port.ErrLLMOverloaded, what, err)
	}
	return fmt.Errorf("%s: %w", what, err)
}

// droppedByPeer は、向こうが接続を切ったことを表すエラーかを返す。
//
// EPIPE は、送っている途中で向こうが閉じたとき（大きな画像を送っている途中など）。
func droppedByPeer(err error) bool {
	for _, target := range []error{io.EOF, io.ErrUnexpectedEOF, syscall.ECONNRESET, syscall.EPIPE} {
		if errors.Is(err, target) {
			return true
		}
	}
	return false
}

// truncate は s を n 文字（バイトではなくルーン）までに切る。
func truncate(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "..."
}

// apiRequest は POST /v1/messages のリクエストボディ。
//
// thinking は既定では送らない。claude-opus-5-6 は常に有効で、無効化を送ると 400 が
// 返る。1 つ前の世代の claude-opus-5 は切れるが、本文に <thinking> タグが混ざる
// ことがあり、JSON を読み取るこの用途では致命的。送るのは Config.Thinking を設定
// したときだけで、Anthropic の接続先では New が断る（ADR 0104）。
type apiRequest struct {
	Model     string         `json:"model"`
	MaxTokens int            `json:"max_tokens"`
	System    string         `json:"system,omitempty"`
	Messages  []apiMessage   `json:"messages"`
	Thinking  *thinkingParam `json:"thinking,omitempty"`
	// OutputConfig は Config.Effort を設定したときだけ送る（ADR 0121）。
	OutputConfig *outputConfig `json:"output_config,omitempty"`
}

// outputConfig はリクエストの output_config。載せるのは effort だけ。
type outputConfig struct {
	Effort string `json:"effort"`
}

// thinkingParam はリクエストの thinking。送るのは思考を切るときだけ。
type thinkingParam struct {
	Type string `json:"type"`
}

type apiMessage struct {
	Role    string         `json:"role"`
	Content []contentBlock `json:"content"`
}

type contentBlock struct {
	Type   string       `json:"type"`
	Text   string       `json:"text,omitempty"`
	Source *imageSource `json:"source,omitempty"`
}

type imageSource struct {
	Type      string `json:"type"`
	MediaType string `json:"media_type"`
	Data      string `json:"data"`
}

// apiResponse は必要なフィールドだけを読む。全スキーマは追わない。
type apiResponse struct {
	Content     []responseBlock `json:"content"`
	StopReason  string          `json:"stop_reason"`
	StopDetails struct {
		Category string `json:"category"`
	} `json:"stop_details"`
	// Usage は使ったトークン数（ADR 0031）。
	//
	// 打ち切りや refusal のように失敗として返す応答でも読む。Complete はそれを
	// VisionResponse ではなく port.UsageError に載せて返す。「エラーでも中身を
	// 読め」という約束を port に増やさないため（ADR 0031 の追記）。
	//
	// キャッシュ関連（cache_creation_input_tokens / cache_read_input_tokens）は
	// 読まない。cache_control を送っていないので常に 0 になる。送るように
	// したときは、input_tokens がキャッシュぶんを含まないことを踏まえて
	// 足し直す必要がある。
	Usage struct {
		InputTokens  int `json:"input_tokens"`
		OutputTokens int `json:"output_tokens"`
	} `json:"usage"`
}

type responseBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

// apiError はエラー応答のボディ。
type apiError struct {
	Error struct {
		Type    string `json:"type"`
		Message string `json:"message"`
	} `json:"error"`
}
