package llm_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/llm"
	"github.com/yusuke0610/etoki/port"
)

const testAPIKey = "sk-ant-secret-must-not-leak"

// okResponse は本文だけを返す最小の応答。
const okResponse = `{"content":[{"type":"text","text":"{\"summary\":\"ok\"}"}],"stop_reason":"end_turn"}`

// newClient は t のサーバーに向いたクライアントを返す。
func newClient(t *testing.T, handler http.HandlerFunc) *llm.Client {
	t.Helper()

	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)

	c, err := llm.New(llm.Config{BaseURL: srv.URL, APIKey: testAPIKey})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	return c
}

// 送った上限（既定 16000）に届く前に stop_reason が max_tokens で返るのは、
// 向こうのコンテキスト長が先に尽きたとき（Ollama の既定は 4096。入力 3233 +
// 出力 863 で切れることを実機で確かめた）。etoki の上限を上げても直らないので、
// 上限に届いたのか手前で切られたのかを、メッセージで区別できるようにする
// （issue #252）。
func TestComplete_TruncationNamesWhoCutItOff(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		usage   string
		want    string
		notWant string
	}{
		{
			name:    "上限の手前で切られた",
			usage:   `{"input_tokens":3233,"output_tokens":863}`,
			want:    "before our limit",
			notWant: "reached our limit",
		},
		{
			name:    "上限に届いた",
			usage:   `{"input_tokens":3233,"output_tokens":16000}`,
			want:    "reached our limit",
			notWant: "before our limit",
		},
		{
			// 使用量を返さない実装では、どちらとも言えない。言い切らない。
			name:    "使用量の報告が無い",
			usage:   `{}`,
			want:    "did not report output token usage",
			notWant: "reached",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(w, `{"content":[{"type":"text","text":"{"}],`+
					`"stop_reason":"max_tokens","usage":`+tt.usage+`}`)
			})

			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Errorf("Complete() = %v, want to contain %q", err, tt.want)
			}
			if strings.Contains(err.Error(), tt.notWant) {
				t.Errorf("Complete() = %v, must not contain %q", err, tt.notWant)
			}
		})
	}
}

// 認証を要求しないローカルのエンドポイントを想定するため、鍵は必須ではない。
func TestComplete_OmitsAPIKeyHeaderWhenUnset(t *testing.T) {
	t.Parallel()

	var gotHeaders http.Header
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHeaders = r.Header.Clone()
		_, _ = io.WriteString(w, okResponse)
	}))
	t.Cleanup(srv.Close)

	c, err := llm.New(llm.Config{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	// 空の x-api-key を送ると、認証不要の相手がかえって弾くことがある。
	if _, ok := gotHeaders["X-Api-Key"]; ok {
		t.Errorf("鍵が未設定なのに x-api-key を送っている: %q", gotHeaders.Get("x-api-key"))
	}
	if got := gotHeaders.Get("anthropic-version"); got != "2023-06-01" {
		t.Errorf("anthropic-version = %q, want 2023-06-01", got)
	}
}

// 綴り間違いを実行時まで持ち越すと、解釈の失敗として現れて切り分けが遠回りになる。
func TestNew_RejectsInvalidBaseURL(t *testing.T) {
	t.Parallel()

	tests := map[string]string{
		"スキームが無い":   "api.anthropic.com",
		"対応しないスキーム": "ftp://example.test",
		"壊れた URL":   "http://[::1",
		// スキームは通るがホストが無い。呼び出し時まで失敗が遅れる。
		"ホストが無い":     "http://",
		"スラッシュが足りない": "https:gateway.example",
		// 送り先は base に "/v1/messages" を足した文字列なので、クエリや
		// fragment が付いていると足したぶんが path に入らない。
		"クエリつき":       "https://gateway.example?x=1",
		"空のクエリ":       "https://gateway.example?",
		"fragment つき": "https://gateway.example#x",
		"空の fragment": "https://gateway.example#",
	}

	for name, base := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			if _, err := llm.New(llm.Config{BaseURL: base, APIKey: testAPIKey}); err == nil {
				t.Fatalf("New(%q) = nil, want error", base)
			}
		})
	}
}

// 鍵を持つときだけ、http はループバックに限る（#64）。綴りの誤り 1 つで鍵を
// 平文で外へ送らない。鍵の無い http は LAN 内のローカル LLM に向ける使い方
// （ADR 0008）があるので通す。
func TestNew_HTTPBaseURLNeedsLoopbackWhenKeyIsSet(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		base    string
		apiKey  string
		wantErr bool
	}{
		{"鍵つきで外への http", "http://llm.example.test", testAPIKey, true},
		{"鍵つきで LAN への http", "http://192.168.1.10:11434", testAPIKey, true},
		{"鍵なしで LAN への http", "http://192.168.1.10:11434", "", false},
		{"鍵つきでループバックへの http", "http://127.0.0.1:11434", testAPIKey, false},
		{"鍵つきで localhost への http", "http://localhost:11434", testAPIKey, false},
		{"鍵つきで IPv6 のループバックへの http", "http://[::1]:11434", testAPIKey, false},
		{"鍵つきで外への https", "https://llm.example.test", testAPIKey, false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			_, err := llm.New(llm.Config{BaseURL: tt.base, APIKey: tt.apiKey})
			if gotErr := err != nil; gotErr != tt.wantErr {
				t.Fatalf("New(%q, key=%v) error = %v, wantErr %v", tt.base, tt.apiKey != "", err, tt.wantErr)
			}
			// 鍵は伏せたまま返す。設定の誤りを知らせるエラーが鍵を運ばない。
			if err != nil && strings.Contains(err.Error(), tt.apiKey) {
				t.Errorf("error leaks the api key: %v", err)
			}
		})
	}
}

// http を弾くエラーも送り先の URL を載せる。ユーザー名に載せたトークンまで
// 伏せる（url.URL.Redacted はパスワードしか伏せない）。
func TestNew_RejectedBaseURLHidesCredentials(t *testing.T) {
	t.Parallel()

	_, err := llm.New(llm.Config{BaseURL: "http://secret@llm.example.test", APIKey: testAPIKey})
	if err == nil {
		t.Fatal("New() = nil, want error")
	}
	if !strings.Contains(err.Error(), "http is allowed only for loopback") {
		t.Errorf("error = %q, want the http check to reject it", err)
	}
	if strings.Contains(err.Error(), "secret") {
		t.Errorf("error leaks the credentials: %v", err)
	}
}

// 認証方式が違う基盤に載せ替えるときは、RoundTripper で付け替える（ADR 0008）。
func TestComplete_AllowsAuthViaRoundTripper(t *testing.T) {
	t.Parallel()

	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("authorization")
		_, _ = io.WriteString(w, okResponse)
	}))
	t.Cleanup(srv.Close)

	c, err := llm.New(llm.Config{
		BaseURL:    srv.URL,
		HTTPClient: &http.Client{Transport: bearerTransport{token: "gateway-token"}},
	})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	if gotAuth != "Bearer gateway-token" {
		t.Errorf("authorization = %q, want Bearer gateway-token", gotAuth)
	}
}

// bearerTransport は x-api-key 以外の認証を使う基盤の代役。
type bearerTransport struct{ token string }

func (t bearerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	r = r.Clone(r.Context())
	r.Header.Set("authorization", "Bearer "+t.token)
	return http.DefaultTransport.RoundTrip(r)
}

func TestComplete_SendsAnthropicShape(t *testing.T) {
	t.Parallel()

	var (
		gotPath    string
		gotHeaders http.Header
		gotBody    map[string]any
	)

	c := newClient(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotHeaders = r.Header.Clone()

		raw, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(raw, &gotBody); err != nil {
			t.Errorf("リクエストが JSON ではない: %v", err)
		}

		_, _ = io.WriteString(w, okResponse)
	})

	_, err := c.Complete(t.Context(), port.VisionRequest{
		System: "あなたは整理する担当です",
		Text:   "囲みに含まれるテキスト",
	})
	if err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	if gotPath != "/v1/messages" {
		t.Errorf("path = %q, want /v1/messages", gotPath)
	}
	if got := gotHeaders.Get("x-api-key"); got != testAPIKey {
		t.Errorf("x-api-key = %q", got)
	}
	if got := gotHeaders.Get("anthropic-version"); got != "2023-06-01" {
		t.Errorf("anthropic-version = %q, want 2023-06-01", got)
	}
	if got := gotHeaders.Get("content-type"); got != "application/json" {
		t.Errorf("content-type = %q", got)
	}

	if gotBody["model"] != llm.DefaultModel {
		t.Errorf("model = %v, want %q", gotBody["model"], llm.DefaultModel)
	}
	if gotBody["max_tokens"] != float64(llm.DefaultMaxTokens) {
		t.Errorf("max_tokens = %v, want %d", gotBody["max_tokens"], llm.DefaultMaxTokens)
	}
	if gotBody["system"] != "あなたは整理する担当です" {
		t.Errorf("system = %v", gotBody["system"])
	}

	// 既定では thinking を送らない。明示的に無効化すると本文にタグが混ざることが
	// ある。送るのは設定したときだけ（TestComplete_SendsThinkingDisabledWhenConfigured）。
	if _, ok := gotBody["thinking"]; ok {
		t.Error("thinking を送っている")
	}
	// effort も既定では送らない。Anthropic 互換の口が知らない項目で弾かないように
	// するため（ADR 0121、TestComplete_SendsEffortWhenConfigured）。
	if _, ok := gotBody["output_config"]; ok {
		t.Error("output_config を送っている")
	}

	messages, _ := gotBody["messages"].([]any)
	if len(messages) != 1 {
		t.Fatalf("len(messages) = %d, want 1", len(messages))
	}
	msg, _ := messages[0].(map[string]any)
	if msg["role"] != "user" {
		t.Errorf("role = %v, want user", msg["role"])
	}

	content, _ := msg["content"].([]any)
	if len(content) != 1 {
		t.Fatalf("len(content) = %d, want 1", len(content))
	}
	first, _ := content[0].(map[string]any)
	if first["type"] != "text" || first["text"] != "囲みに含まれるテキスト" {
		t.Errorf("content[0] = %v", first)
	}
}

// 思考を切る設定（ADR 0104）。思考に対応した手元のモデルは頼まなくても思考し、
// 短い答えにも思考のぶんの時間とトークンがかかる（#430）。設定したときだけ
// {"type": "disabled"} を送る。
func TestComplete_SendsThinkingDisabledWhenConfigured(t *testing.T) {
	t.Parallel()

	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if err := json.Unmarshal(raw, &gotBody); err != nil {
			t.Errorf("リクエストが JSON ではない: %v", err)
		}
		_, _ = io.WriteString(w, okResponse)
	}))
	t.Cleanup(srv.Close)

	c, err := llm.New(llm.Config{BaseURL: srv.URL, Thinking: llm.ThinkingDisabled})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	thinking, ok := gotBody["thinking"].(map[string]any)
	if !ok {
		t.Fatalf("thinking = %#v, want an object", gotBody["thinking"])
	}
	if len(thinking) != 1 || thinking["type"] != "disabled" {
		t.Errorf("thinking = %v, want {type: disabled}", thinking)
	}
}

// 思考の深さの設定（ADR 0121）。設定したときだけ output_config.effort を送る。
// 段階ごとに、選んだ値がそのまま載ることを見る。1 つの値だけだと、常に同じ値を
// 送る実装でも通る。
func TestComplete_SendsEffortWhenConfigured(t *testing.T) {
	t.Parallel()

	for _, effort := range llm.Efforts {
		t.Run(effort, func(t *testing.T) {
			t.Parallel()

			var gotBody map[string]any
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				if err := json.Unmarshal(raw, &gotBody); err != nil {
					t.Errorf("リクエストが JSON ではない: %v", err)
				}
				_, _ = io.WriteString(w, okResponse)
			}))
			t.Cleanup(srv.Close)

			c, err := llm.New(llm.Config{BaseURL: srv.URL, Effort: effort})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}
			if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
				t.Fatalf("Complete() = %v", err)
			}

			cfg, ok := gotBody["output_config"].(map[string]any)
			if !ok {
				t.Fatalf("output_config = %#v, want an object", gotBody["output_config"])
			}
			if len(cfg) != 1 || cfg["effort"] != effort {
				t.Errorf("output_config = %v, want {effort: %s}", cfg, effort)
			}
			// effort は思考を切る設定とは別の口。thinking を一緒に送らない。
			if _, ok := gotBody["thinking"]; ok {
				t.Error("thinking を送っている")
			}
		})
	}
}

// 知らない effort は起動時に断る（ADR 0121）。送らないに倒すと、深くしたつもりの
// 思考が黙ってモデルの既定のまま残る。**受ける側も固定する**（段階の全部は
// TestComplete_SendsEffortWhenConfigured が見る）。接続先によらず受けるので、
// Anthropic の接続先でも受けることを見る。
func TestNew_RejectsUnknownEffort(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		effort string
		// reject は断るなら true。
		reject bool
	}{
		{name: "Anthropic でも受ける", effort: "high"},
		{name: "大文字は受けない", effort: "High", reject: true},
		{name: "none は段階ではない", effort: "none", reject: true},
		{name: "前後の空白は受けない", effort: " medium", reject: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			_, err := llm.New(llm.Config{APIKey: testAPIKey, Effort: tt.effort})
			if !tt.reject {
				if err != nil {
					t.Fatalf("New() = %v, want nil", err)
				}
				return
			}
			if err == nil {
				t.Fatal("New() = nil, want an error")
			}
			// 何が悪く、何なら受けるのかを言う。
			for _, want := range []string{strconv.Quote(tt.effort), "low, medium, high, xhigh, max"} {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error = %q, want it to contain %q", err, want)
				}
			}
		})
	}
}

// 思考を切る設定は、手元の LLM と互換のプロキシに向けたときだけ受ける（ADR 0104）。
//
//   - Anthropic の接続先では断る。claude-opus-5 は明示的に切ると、本文にタグが
//     混ざることがある（apiRequest のコメント）。
//   - 知らない値も断る。読めない値を既定（送らない）に倒すと、切ったつもりの
//     思考が黙って残る。
//
// **受ける側も固定する。** 常に断る実装でも、断る側だけなら通る。
func TestNew_AcceptsThinkingOnlyAwayFromAnthropic(t *testing.T) {
	t.Parallel()

	const local = "http://localhost:11434"
	tests := []struct {
		name string
		cfg  llm.Config
		// want は断るときに文言に含む語。空なら受ける。
		want []string
	}{
		{name: "手元の LLM", cfg: llm.Config{BaseURL: local, Thinking: "disabled"}},
		{name: "互換のプロキシ", cfg: llm.Config{BaseURL: "https://llm.example.test", APIKey: testAPIKey, Thinking: "disabled"}},
		{name: "未設定なら Anthropic でも受ける", cfg: llm.Config{APIKey: testAPIKey}},
		{
			name: "既定の接続先",
			cfg:  llm.Config{APIKey: testAPIKey, Thinking: "disabled"},
			want: []string{`"disabled"`, "api.anthropic.com"},
		},
		{
			name: "Anthropic を明示",
			cfg:  llm.Config{BaseURL: "https://api.anthropic.com", APIKey: testAPIKey, Thinking: "disabled"},
			want: []string{`"disabled"`, "api.anthropic.com"},
		},
		{
			// ホスト名は大文字小文字を区別しない。ポートや末尾の点が付いても同じ相手。
			name: "大文字とポート",
			cfg:  llm.Config{BaseURL: "https://API.Anthropic.com:443", APIKey: testAPIKey, Thinking: "disabled"},
			want: []string{"api.anthropic.com"},
		},
		{
			name: "末尾の点",
			cfg:  llm.Config{BaseURL: "https://api.anthropic.com.", APIKey: testAPIKey, Thinking: "disabled"},
			want: []string{"api.anthropic.com"},
		},
		{
			name: "enabled は受けない",
			cfg:  llm.Config{BaseURL: local, Thinking: "enabled"},
			want: []string{`"enabled"`, `"disabled"`},
		},
		{
			name: "大文字の Disabled も受けない",
			cfg:  llm.Config{BaseURL: local, Thinking: "Disabled"},
			want: []string{`"Disabled"`, `"disabled"`},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			_, err := llm.New(tt.cfg)
			if len(tt.want) == 0 {
				if err != nil {
					t.Fatalf("New() = %v, want nil", err)
				}
				return
			}
			if err == nil {
				t.Fatal("New() = nil, want error")
			}
			for _, w := range tt.want {
				if !strings.Contains(err.Error(), w) {
					t.Errorf("New() = %q, want to contain %q", err, w)
				}
			}
		})
	}
}

// base64 エンコードは実装側の責務（port.Image のコメント）。
func TestComplete_EncodesImages(t *testing.T) {
	t.Parallel()

	pngBytes := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}

	var gotBody map[string]any
	c := newClient(t, func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		_, _ = io.WriteString(w, okResponse)
	})

	_, err := c.Complete(t.Context(), port.VisionRequest{
		Text:   "この囲みを解釈して",
		Images: []port.Image{{MediaType: "image/png", Data: pngBytes}},
	})
	if err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	messages, _ := gotBody["messages"].([]any)
	msg, _ := messages[0].(map[string]any)
	content, _ := msg["content"].([]any)

	if len(content) != 2 {
		t.Fatalf("len(content) = %d, want 2", len(content))
	}

	// 画像はテキストより前。Messages API はこの順を前提にしている。
	image, _ := content[0].(map[string]any)
	if image["type"] != "image" {
		t.Fatalf("content[0].type = %v, want image", image["type"])
	}
	source, _ := image["source"].(map[string]any)
	if source["type"] != "base64" {
		t.Errorf("source.type = %v, want base64", source["type"])
	}
	if source["media_type"] != "image/png" {
		t.Errorf("source.media_type = %v", source["media_type"])
	}
	if want := base64.StdEncoding.EncodeToString(pngBytes); source["data"] != want {
		t.Errorf("source.data = %v, want %q", source["data"], want)
	}

	text, _ := content[1].(map[string]any)
	if text["type"] != "text" {
		t.Errorf("content[1].type = %v, want text", text["type"])
	}
}

// thinking が有効なモデルでは thinking ブロックが本文より前に並ぶ。
// content[0] を本文とみなすと空文字を掴む。
func TestComplete_SkipsNonTextBlocks(t *testing.T) {
	t.Parallel()

	body := `{"content":[
		{"type":"thinking","thinking":""},
		{"type":"text","text":"{\"summary\":"},
		{"type":"text","text":"\"決済まわり\"}"}
	],"stop_reason":"end_turn"}`

	c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, body)
	})

	resp, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
	if err != nil {
		t.Fatalf("Complete() = %v", err)
	}
	if want := `{"summary":"決済まわり"}`; resp.Text != want {
		t.Errorf("Text = %q, want %q", resp.Text, want)
	}
}

func TestComplete_StopReasons(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		body string
		want string
	}{
		{
			// refusal は HTTP 200 で返る。content を読む前に判定する。
			name: "拒否",
			body: `{"content":[],"stop_reason":"refusal","stop_details":{"type":"refusal","category":"cyber"}}`,
			want: "refused",
		},
		{
			// category は常に付くとは限らない。
			name: "分類なしの拒否",
			body: `{"content":[],"stop_reason":"refusal"}`,
			want: "refused the request",
		},
		{
			// 打ち切られた応答は JSON として壊れており、再送しても直らない。
			name: "上限で打ち切り",
			body: `{"content":[{"type":"text","text":"{\"summary\":"}],"stop_reason":"max_tokens"}`,
			want: "truncated",
		},
		{
			name: "本文のブロックが無い",
			body: `{"content":[{"type":"thinking","thinking":""}],"stop_reason":"end_turn"}`,
			want: "no text block",
		},
		{
			name: "JSON ではない応答",
			body: `<html>502 Bad Gateway</html>`,
			want: "decode response",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(w, tt.body)
			})

			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Errorf("Complete() = %v, want to contain %q", err, tt.want)
			}
		})
	}
}

func TestComplete_HTTPErrors(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		status int
		body   string
		want   []string
	}{
		{
			name:   "401 認証エラー",
			status: http.StatusUnauthorized,
			body:   `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`,
			want:   []string{"401", "authentication_error", "invalid x-api-key"},
		},
		{
			name:   "429 レート制限",
			status: http.StatusTooManyRequests,
			body:   `{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}`,
			want:   []string{"429", "rate_limit_error"},
		},
		{
			name:   "500 サーバーエラー",
			status: http.StatusInternalServerError,
			body:   `{"type":"error","error":{"type":"api_error","message":"internal"}}`,
			want:   []string{"500", "api_error"},
		},
		{
			// エラー形式でないボディでも、原因が分かる情報を残す。
			name:   "JSON ではないエラー応答",
			status: http.StatusBadGateway,
			body:   `<html>502 Bad Gateway</html>`,
			want:   []string{"502", "Bad Gateway"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tt.status)
				_, _ = io.WriteString(w, tt.body)
			})

			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}
			for _, want := range tt.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("Complete() = %v, want to contain %q", err, want)
				}
			}
		})
	}
}

// 失敗の原因は、打ち手が違うものだけ port の sentinel で名乗る（ADR 0087）。
//
// **名乗る sentinel は 1 つだけ**であることまで見る。429 を打ち切りとしても
// 名乗る、のような取り違えは文言の断言では気づけない。401 や 400 は
// どれも名乗らない。設定の側に打ち手がある失敗を「待てば直る」に寄せると、
// 鍵の誤りを待ち続けることになる。
func TestComplete_NamesTheCause(t *testing.T) {
	t.Parallel()

	sentinels := map[string]error{
		"ErrLLMTruncated":  port.ErrLLMTruncated,
		"ErrLLMRefused":    port.ErrLLMRefused,
		"ErrLLMOverloaded": port.ErrLLMOverloaded,
	}

	tests := []struct {
		name   string
		status int
		body   string
		want   string // 空ならどれも名乗らない
	}{
		{
			name:   "max_tokens で打ち切り",
			status: http.StatusOK,
			body: `{"content":[{"type":"text","text":"{"}],"stop_reason":"max_tokens",` +
				`"usage":{"input_tokens":3233,"output_tokens":863}}`,
			want: "ErrLLMTruncated",
		},
		{
			// コンテキスト長が尽きた。途中までの本文が入っていても成功にしない。
			name:   "model_context_window_exceeded で打ち切り",
			status: http.StatusOK,
			body: `{"content":[{"type":"text","text":"{\"summary\":"}],` +
				`"stop_reason":"model_context_window_exceeded","usage":{"input_tokens":990000,"output_tokens":12}}`,
			want: "ErrLLMTruncated",
		},
		{
			name:   "拒否",
			status: http.StatusOK,
			body:   `{"content":[],"stop_reason":"refusal","stop_details":{"category":"cyber"}}`,
			want:   "ErrLLMRefused",
		},
		{
			name:   "429 レート制限",
			status: http.StatusTooManyRequests,
			body:   `{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}`,
			want:   "ErrLLMOverloaded",
		},
		{
			name:   "500 向こうのエラー",
			status: http.StatusInternalServerError,
			body:   `{"type":"error","error":{"type":"api_error","message":"internal"}}`,
			want:   "ErrLLMOverloaded",
		},
		{
			// Anthropic の過負荷。標準の定数に無いので数値で書く。
			name:   "529 過負荷",
			status: 529,
			body:   `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`,
			want:   "ErrLLMOverloaded",
		},
		{
			name:   "401 認証エラー",
			status: http.StatusUnauthorized,
			body:   `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`,
		},
		{
			name:   "400 リクエストの誤り",
			status: http.StatusBadRequest,
			body:   `{"type":"error","error":{"type":"invalid_request_error","message":"bad model"}}`,
		},
		{
			// 200 で本文が無いのは原因が分からない。名乗らない。
			name:   "本文のブロックが無い",
			status: http.StatusOK,
			body:   `{"content":[],"stop_reason":"end_turn"}`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tt.status)
				_, _ = io.WriteString(w, tt.body)
			})

			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}
			for name, sentinel := range sentinels {
				if got := errors.Is(err, sentinel); got != (name == tt.want) {
					t.Errorf("errors.Is(%v, %s) = %v, want %v", err, name, got, name == tt.want)
				}
			}
		})
	}
}

// 向こうが Retry-After で待つ長さを名乗ったら、待ち終わる時刻を添える（#443、
// ADR 0130）。画面はそれで「N 秒ほど待ってから」と言う。
//
// **添えるのは混雑（port.ErrLLMOverloaded）のときだけ。** 鍵の誤り（401）に
// 待ち時間を添えると、待っても直らない失敗で待ちにいく。
func TestComplete_CarriesRetryAfter(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		status     int
		retryAfter string
		want       time.Duration // 0 なら添えない
	}{
		{name: "429 に秒数", status: http.StatusTooManyRequests, retryAfter: "30", want: 30 * time.Second},
		{name: "529 に秒数", status: 529, retryAfter: "120", want: 2 * time.Minute},
		{name: "429 で名乗らない", status: http.StatusTooManyRequests},
		{name: "429 で読めない値", status: http.StatusTooManyRequests, retryAfter: "soon"},
		{name: "401 には添えない", status: http.StatusUnauthorized, retryAfter: "30"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				if tt.retryAfter != "" {
					w.Header().Set("retry-after", tt.retryAfter)
				}
				w.WriteHeader(tt.status)
				_, _ = io.WriteString(w, `{"type":"error","error":{"type":"x","message":"y"}}`)
			})

			before := time.Now()
			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			after := time.Now()
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}

			at, ok := port.RetryAt(err)
			if ok != (tt.want != 0) {
				t.Fatalf("RetryAt(%v) ok = %v, want %v", err, ok, tt.want != 0)
			}
			if ok && (at.Before(before.Add(tt.want)) || at.After(after.Add(tt.want))) {
				t.Errorf("RetryAt() = %v, want between %v and %v", at, before.Add(tt.want), after.Add(tt.want))
			}
		})
	}
}

// 本文の途中で切れても、届いたヘッダの Retry-After は落とさない。切れた失敗も
// port.ErrLLMOverloaded を名乗る（#444）ので、画面は同じく「N 秒ほど待ってから」と
// 言える。401 には、切れても添えない。
func TestComplete_CarriesRetryAfterWhenBodyIsCut(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		status string
		want   bool
	}{
		{name: "429", status: "429 Too Many Requests", want: true},
		{name: "401 には添えない", status: "401 Unauthorized"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				conn, buf, err := http.NewResponseController(w).Hijack()
				if err != nil {
					t.Errorf("Hijack() = %v", err)
					return
				}
				_, _ = buf.WriteString("HTTP/1.1 " + tt.status + "\r\nRetry-After: 30\r\n" +
					"Content-Length: 1000\r\n\r\n{\"type\":\"error\"")
				_ = buf.Flush()
				_ = conn.Close()
			})

			before := time.Now()
			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			after := time.Now()
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}

			at, ok := port.RetryAt(err)
			if ok != tt.want {
				t.Fatalf("RetryAt(%v) ok = %v, want %v", err, ok, tt.want)
			}
			if ok && (at.Before(before.Add(30*time.Second)) || at.After(after.Add(30*time.Second))) {
				t.Errorf("RetryAt() = %v, want between %v and %v",
					at, before.Add(30*time.Second), after.Add(30*time.Second))
			}
		})
	}
}

// 繋がったあとで向こうが接続を切ったら、混雑と同じ port.ErrLLMOverloaded を
// 名乗る（#444）。打ち手（時間をおいて試し、続くなら接続先の状態を確かめる）が
// 同じなので、port の sentinel は増やさない（ADR 0087）。名乗らないと、一時的な
// 切断で設定を疑いにいく。
//
// **繋がらない失敗は名乗らない。** 接続を拒まれたのは接続先の設定の誤りが先に
// 疑われ、いまの llm_unavailable の文が当たる。
func TestComplete_NamesDroppedConnection(t *testing.T) {
	t.Parallel()

	// hijack は応答の途中で接続を切るハンドラを返す。head は切る前に送るもの。
	// reset なら RST で切る（SO_LINGER 0）。
	hijack := func(head string, reset bool) http.HandlerFunc {
		return func(w http.ResponseWriter, _ *http.Request) {
			conn, buf, err := http.NewResponseController(w).Hijack()
			if err != nil {
				t.Errorf("Hijack() = %v", err)
				return
			}
			if head != "" {
				_, _ = buf.WriteString(head)
				_ = buf.Flush()
			}
			if tcp, ok := conn.(*net.TCPConn); ok && reset {
				_ = tcp.SetLinger(0)
			}
			_ = conn.Close()
		}
	}

	tests := []struct {
		name    string
		handler http.HandlerFunc
	}{
		{name: "応答の前に切れた", handler: hijack("", false)},
		{name: "応答の前にリセットされた", handler: hijack("", true)},
		{
			name: "本文の途中で切れた",
			handler: hijack("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"+
				"Content-Length: 1000\r\n\r\n{\"content\":[", false),
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, tt.handler)
			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if !errors.Is(err, port.ErrLLMOverloaded) {
				t.Errorf("Complete() = %v, want ErrLLMOverloaded", err)
			}
		})
	}

	// 差し込んだ HTTPClient の中には、こちらが切った接続を、取り消しではなく
	// 「途中で切れた」と返すものがある。切ったのはこちらなので名乗らない。名乗ると
	// ユースケース層が混雑に写し、取り消し（context.Canceled）を辿れなくなって、
	// 取り消したジョブが障害として記録に残る。
	t.Run("こちらが切った接続を、実装が途中で切れたと返す", func(t *testing.T) {
		t.Parallel()

		c, err := llm.New(llm.Config{
			BaseURL: "http://127.0.0.1:1", APIKey: testAPIKey,
			HTTPClient: &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				<-r.Context().Done()
				return nil, io.ErrUnexpectedEOF
			})},
		})
		if err != nil {
			t.Fatalf("New() = %v", err)
		}
		ctx, cancel := context.WithCancel(t.Context())
		cancel()

		_, err = c.Complete(ctx, port.VisionRequest{Text: "x"})
		if err == nil {
			t.Fatal("Complete() = nil, want error")
		}
		if errors.Is(err, port.ErrLLMOverloaded) {
			t.Errorf("Complete() = %v, want not ErrLLMOverloaded（切ったのはこちら）", err)
		}
	})

	t.Run("繋がらない", func(t *testing.T) {
		t.Parallel()

		// 待ち受けを閉じたあとのアドレス。接続を拒まれる。
		srv := httptest.NewServer(http.NotFoundHandler())
		addr := srv.URL
		srv.Close()

		c, err := llm.New(llm.Config{BaseURL: addr, APIKey: testAPIKey})
		if err != nil {
			t.Fatalf("New() = %v", err)
		}
		_, err = c.Complete(t.Context(), port.VisionRequest{Text: "x"})
		if err == nil {
			t.Fatal("Complete() = nil, want error")
		}
		if errors.Is(err, port.ErrLLMOverloaded) {
			t.Errorf("Complete() = %v, want not ErrLLMOverloaded（繋がらないのは設定を見る話）", err)
		}
	})
}

// newBlockingServer は応答を返さないサーバーを返す。
//
// 後片付けで必ずハンドラを解放する。httptest.Server.Close は処理中の
// リクエストを待つので、解放しないとテストが終わらない。
func newBlockingServer(t *testing.T) *httptest.Server {
	t.Helper()

	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(func() {
		close(release)
		srv.Close()
	})

	return srv
}

func TestComplete_Timeout(t *testing.T) {
	t.Parallel()

	srv := newBlockingServer(t)

	c, err := llm.New(llm.Config{
		BaseURL:    srv.URL,
		APIKey:     testAPIKey,
		HTTPClient: &http.Client{Timeout: 50 * time.Millisecond},
	})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	_, err = c.Complete(t.Context(), port.VisionRequest{Text: "x"})
	if err == nil {
		t.Fatal("Complete() = nil, want error")
	}
	// 差し込んだクライアントが自分の上限で切ったのは、接続が切れたのではない
	// （#444）。混雑と名乗ると「時間をおいて」と案内し、延ばす打ち手が見えない。
	if errors.Is(err, port.ErrLLMOverloaded) {
		t.Errorf("Complete() = %v, want not ErrLLMOverloaded", err)
	}
}

// 待つ上限はアダプタでは持たない（ADR 0104）。1 回の呼び出しを待つ上限は
// ユースケース層が ctx で掛ける。ここに固定の上限を残すと、設定で延ばしても
// こちらが先に切る（#430 では 16k に広げた Ollama が 5 分で切れていた）。
// 差し込んだ HTTPClient の Timeout は TestComplete_Timeout のとおり効く。
func TestNew_DefaultHTTPClientDoesNotLimitWaiting(t *testing.T) {
	t.Parallel()

	for name, cfg := range map[string]llm.Config{
		"鍵なし": {BaseURL: "http://localhost:11434"},
		// 鍵を持つと、リダイレクトの検査を足した写しを作る（keepKeyWithinOrigin）。
		"鍵あり": {APIKey: testAPIKey},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, err := llm.New(cfg)
			if err != nil {
				t.Fatalf("New() = %v", err)
			}
			if got := llm.HTTPClientOf(c).Timeout; got != 0 {
				t.Errorf("Timeout = %s, want 0（上限はユースケースが ctx で掛ける）", got)
			}
		})
	}
}

func TestComplete_HonorsContextCancellation(t *testing.T) {
	t.Parallel()

	srv := newBlockingServer(t)

	c, err := llm.New(llm.Config{BaseURL: srv.URL, APIKey: testAPIKey})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	go func() {
		time.Sleep(20 * time.Millisecond)
		cancel()
	}()

	_, err = c.Complete(ctx, port.VisionRequest{Text: "x"})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("Complete() = %v, want context.Canceled", err)
	}
	// 切ったのはこちら。接続が切れたと名乗らない（#444）。
	if errors.Is(err, port.ErrLLMOverloaded) {
		t.Errorf("Complete() = %v, want not ErrLLMOverloaded", err)
	}
}

// 鍵がエラーに混ざると、ログや画面に出た時点で漏れる。
// net/http はリダイレクト先へ元のヘッダを写す。別のホストへ移るときに落とす
// のは Authorization と Cookie だけで、x-api-key は写したまま送る。New で
// BaseURL を検査しても、リダイレクトで鍵が外や平文へ運ばれうる（#226）。
func TestComplete_KeepsAPIKeyWithinOriginOnRedirect(t *testing.T) {
	t.Parallel()

	const base = "https://llm.example.test"
	tests := []struct {
		name    string
		to      string
		apiKey  string
		wantErr bool
	}{
		{"鍵つきで別のホストへ", "https://other.example.test/v1/messages", testAPIKey, true},
		{"鍵つきで同じホストの http へ", "http://llm.example.test/v1/messages", testAPIKey, true},
		{"鍵つきで同じホストの別のポートへ", "https://llm.example.test:8443/v1/messages", testAPIKey, true},
		{"鍵つきで同じオリジンの別の path へ", base + "/v2/messages", testAPIKey, false},
		// 鍵が無ければ運ぶものも無い。ローカルの LLM の使い方を狭めない（ADR 0008）。
		{"鍵なしで別のホストへ", "https://other.example.test/v1/messages", "", false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			rt := &redirectTransport{to: tt.to}
			c, err := llm.New(llm.Config{
				BaseURL:    base,
				APIKey:     tt.apiKey,
				HTTPClient: &http.Client{Transport: rt},
			})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			_, err = c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if gotErr := err != nil; gotErr != tt.wantErr {
				t.Fatalf("Complete() error = %v, wantErr %v", err, tt.wantErr)
			}
			if err != nil && strings.Contains(err.Error(), testAPIKey) {
				t.Errorf("error leaks the api key: %v", err)
			}

			if tt.wantErr {
				if len(rt.sent) != 1 {
					t.Fatalf("リダイレクト先へ送っている: %v", rt.sent)
				}
				return
			}
			if len(rt.sent) != 2 || rt.sent[1].url != tt.to {
				t.Fatalf("sent = %v, want 2 requests ending at %s", rt.sent, tt.to)
			}
			if rt.sent[1].apiKey != tt.apiKey {
				t.Errorf("リダイレクト先の x-api-key = %q, want %q", rt.sent[1].apiKey, tt.apiKey)
			}
		})
	}
}

// 差された http.Client は呼び出し元のもの。書き換えず、呼び出し元の
// CheckRedirect も効かせたままにする。
func TestNew_KeepsCallersRedirectPolicy(t *testing.T) {
	t.Parallel()

	calls := 0
	hc := &http.Client{
		Transport: &redirectTransport{to: "https://llm.example.test/v2/messages"},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			calls++
			return nil
		},
	}
	c, err := llm.New(llm.Config{BaseURL: "https://llm.example.test", APIKey: testAPIKey, HTTPClient: hc})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
		t.Fatalf("Complete() = %v", err)
	}
	if calls != 1 {
		t.Errorf("呼び出し元の CheckRedirect が %d 回呼ばれた, want 1", calls)
	}

	// 呼び出し元の Client に etoki の検査が差し込まれていれば、別のホストへの
	// リダイレクトをここで断る。
	first, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "https://llm.example.test/v1/messages", nil)
	if err != nil {
		t.Fatal(err)
	}
	other, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "https://other.example.test/v1/messages", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := hc.CheckRedirect(other, []*http.Request{first}); err != nil {
		t.Errorf("呼び出し元の Client が書き換わっている: %v", err)
	}
}

type sentRequest struct{ url, apiKey string }

// redirectTransport は最初のリクエストに to への 307 を返し、2 回目からは
// 正常な応答を返す。届いたリクエストの URL と鍵を順に残す。
type redirectTransport struct {
	to   string
	sent []sentRequest
}

func (rt *redirectTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	rt.sent = append(rt.sent, sentRequest{url: r.URL.String(), apiKey: r.Header.Get("x-api-key")})
	if len(rt.sent) == 1 {
		return &http.Response{
			StatusCode: http.StatusTemporaryRedirect,
			Header:     http.Header{"Location": {rt.to}},
			Body:       http.NoBody,
			Request:    r,
		}, nil
	}
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{},
		Body:       io.NopCloser(strings.NewReader(okResponse)),
		Request:    r,
	}, nil
}

func TestComplete_DoesNotLeakAPIKey(t *testing.T) {
	t.Parallel()

	tests := map[string]http.HandlerFunc{
		"エラー応答": func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = io.WriteString(w, `{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}`)
		},
		"壊れた応答": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `not json`)
		},
		"拒否": func(w http.ResponseWriter, _ *http.Request) {
			_, _ = io.WriteString(w, `{"content":[],"stop_reason":"refusal","stop_details":{"category":"cyber"}}`)
		},
	}

	for name, handler := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, handler)

			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}
			if strings.Contains(err.Error(), testAPIKey) {
				t.Errorf("エラーに API キーが含まれている: %v", err)
			}
		})
	}
}

func TestComplete_TrimsTrailingSlashInBaseURL(t *testing.T) {
	t.Parallel()

	var gotPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		_, _ = io.WriteString(w, okResponse)
	}))
	t.Cleanup(srv.Close)

	c, err := llm.New(llm.Config{BaseURL: srv.URL + "/", APIKey: testAPIKey})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	if gotPath != "/v1/messages" {
		t.Errorf("path = %q, want /v1/messages", gotPath)
	}
}

func TestComplete_UsesConfiguredModelAndMaxTokens(t *testing.T) {
	t.Parallel()

	var gotBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &gotBody)
		_, _ = io.WriteString(w, okResponse)
	}))
	t.Cleanup(srv.Close)

	c, err := llm.New(llm.Config{
		BaseURL:   srv.URL,
		APIKey:    testAPIKey,
		Model:     "claude-opus-4-8",
		MaxTokens: 2048,
	})
	if err != nil {
		t.Fatalf("New() = %v", err)
	}
	if _, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"}); err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	if gotBody["model"] != "claude-opus-4-8" {
		t.Errorf("model = %v", gotBody["model"])
	}
	if gotBody["max_tokens"] != float64(2048) {
		t.Errorf("max_tokens = %v, want 2048", gotBody["max_tokens"])
	}
}

func TestConfigFromEnv(t *testing.T) {
	t.Run("設定を読む", func(t *testing.T) {
		t.Setenv("ETOKI_LLM_BASE_URL", "https://example.test")
		t.Setenv("ETOKI_LLM_API_KEY", "key-1")
		t.Setenv("ETOKI_LLM_MODEL", "claude-opus-4-8")
		t.Setenv("ETOKI_LLM_THINKING", "disabled")
		t.Setenv("ETOKI_LLM_EFFORT", "xhigh")

		got := llm.ConfigFromEnv()
		want := llm.Config{
			BaseURL: "https://example.test", APIKey: "key-1", Model: "claude-opus-4-8", Thinking: "disabled",
			Effort: "xhigh",
		}
		if got != want {
			t.Errorf("ConfigFromEnv() = %+v, want %+v", got, want)
		}
	})

	t.Run("未設定なら空のまま既定に倒れる", func(t *testing.T) {
		t.Setenv("ETOKI_LLM_BASE_URL", "")
		t.Setenv("ETOKI_LLM_API_KEY", "key-1")
		t.Setenv("ETOKI_LLM_MODEL", "")
		t.Setenv("ETOKI_LLM_THINKING", "")
		t.Setenv("ETOKI_LLM_EFFORT", "")

		c, err := llm.New(llm.ConfigFromEnv())
		if err != nil {
			t.Fatalf("New() = %v", err)
		}
		if c == nil {
			t.Fatal("New() = nil")
		}
	})
}

// usage を捨てていると、使った量がどこにも残らない（ADR 0031）。#45 で決める
// 上限の根拠になるので、実測が取れることをここで固定する。
func TestComplete_ReadsUsage(t *testing.T) {
	t.Parallel()

	body := `{"content":[{"type":"text","text":"{}"}],"stop_reason":"end_turn",
		"usage":{"input_tokens":1234,"output_tokens":56,
		"cache_creation_input_tokens":7,"cache_read_input_tokens":8}}`

	c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, body)
	})

	resp, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
	if err != nil {
		t.Fatalf("Complete() = %v", err)
	}

	// キャッシュ関連は読まない。cache_control を送っていないので実際には
	// 0 で返るが、載っていても入力に足さないことを固定しておく。足すと、
	// キャッシュを使い始めたときに二重に数える。
	want := port.Usage{InputTokens: 1234, OutputTokens: 56}
	if resp.Usage != want {
		t.Errorf("Usage = %+v, want %+v", resp.Usage, want)
	}
}

// 打ち切り・拒否・本文の無い応答は HTTP 200 で返り、課金されている（#512）。
// 失敗として返しても、使ったぶんは port.UsageError に添えて渡す。捨てると、
// いちばん高くつく失敗（出力の上限いっぱいの打ち切り）が実績のログから消える
// （ADR 0031 の追記）。
//
// **原因の名乗りは消さない。** 添える包みの下に sentinel が残ることも見る。
// 入力と出力は場合ごとに別の値にしてある。取り違えても通らないように。
func TestComplete_CarriesUsageOnFailure(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		body  string
		want  port.Usage
		cause error // nil なら名乗らない
	}{
		{
			name: "max_tokens で打ち切り",
			body: `{"content":[{"type":"text","text":"{"}],"stop_reason":"max_tokens",` +
				`"usage":{"input_tokens":3000,"output_tokens":16000}}`,
			want:  port.Usage{InputTokens: 3000, OutputTokens: 16000},
			cause: port.ErrLLMTruncated,
		},
		{
			name: "model_context_window_exceeded で打ち切り",
			body: `{"content":[{"type":"text","text":"{\"summary\":"}],` +
				`"stop_reason":"model_context_window_exceeded","usage":{"input_tokens":990000,"output_tokens":12}}`,
			want:  port.Usage{InputTokens: 990000, OutputTokens: 12},
			cause: port.ErrLLMTruncated,
		},
		{
			name: "拒否",
			body: `{"content":[],"stop_reason":"refusal","stop_details":{"category":"cyber"},` +
				`"usage":{"input_tokens":2100,"output_tokens":5}}`,
			want:  port.Usage{InputTokens: 2100, OutputTokens: 5},
			cause: port.ErrLLMRefused,
		},
		{
			// 思考だけで本文が無い。考えたぶんの出力も課金されている。
			name: "本文のブロックが無い",
			body: `{"content":[{"type":"thinking","thinking":"..."}],"stop_reason":"end_turn",` +
				`"usage":{"input_tokens":1800,"output_tokens":700}}`,
			want: port.Usage{InputTokens: 1800, OutputTokens: 700},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(w, tt.body)
			})

			_, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
			if err == nil {
				t.Fatal("Complete() = nil, want error")
			}
			var ue *port.UsageError
			if !errors.As(err, &ue) {
				t.Fatalf("Complete() = %v, want *port.UsageError", err)
			}
			if ue.Usage != tt.want {
				t.Errorf("Usage = %+v, want %+v", ue.Usage, tt.want)
			}
			if tt.cause != nil && !errors.Is(err, tt.cause) {
				t.Errorf("errors.Is(%v, %v) = false, want true", err, tt.cause)
			}
		})
	}
}

// usage を返さない相手もいる（ADR 0005 の言う Anthropic 互換のゲートウェイ）。
// 読めないことは失敗ではない。
func TestComplete_ToleratesMissingUsage(t *testing.T) {
	t.Parallel()

	c := newClient(t, func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, okResponse)
	})

	resp, err := c.Complete(t.Context(), port.VisionRequest{Text: "x"})
	if err != nil {
		t.Fatalf("Complete() = %v", err)
	}
	if (resp.Usage != port.Usage{}) {
		t.Errorf("Usage = %+v, want zero", resp.Usage)
	}
}

// roundTripFunc は関数を http.RoundTripper にする。
type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
