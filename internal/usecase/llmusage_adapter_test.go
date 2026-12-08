package usecase_test

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	llmadapter "github.com/yusuke0610/etoki/internal/adapter/llm"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// #512 の再現。実物のアダプタを、使用量つきで打ち切りを返す相手につなぎ、実績の
// ログまで通す。
//
// 打ち切りは HTTP 200 で返り、出力の上限いっぱい（既定 16000）を払っている。
// ここが 0 と残ると、いちばん高くつく失敗が実績のログに見えない（ADR 0031 の
// 追記）。**偽物の LLMClient だけでは守れない。** 使用量を添える側（アダプタ）と
// 拾う側（llmRetry）の片方が添え方を変えても、両方の単体テストは緑のまま通る。
func TestLLMUsage_RealAdapterReportsTruncatedUsage(t *testing.T) {
	t.Parallel()

	callers := map[string]func(t *testing.T, client port.LLMClient) (string, error){
		"解釈": func(t *testing.T, client port.LLMClient) (string, error) {
			buf, logger := captureLogs()
			svc := usecase.NewInterpretationService(
				&fakeBoards{board: newBoard(interpretScene)}, &fakeMappings{}, client, newLimiter(),
				usecase.WithMaxAttempts(3), usecase.WithLogger(logger))
			_, err := interpret(t, svc, t.Context(), "board-1", "annot-1", nil)
			return buf.String(), err
		},
		"図の生成": func(t *testing.T, client port.LLMClient) (string, error) {
			buf, logger := captureLogs()
			svc := usecase.NewDiagramService(
				&fakeBoards{board: newBoard(interpretScene)}, client, newLimiter(),
				usecase.WithDiagramLogger(logger))
			_, err := generate(t, svc, t.Context(), "board-1", req("段取り"))
			return buf.String(), err
		},
	}

	for name, call := range callers {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, _ = io.WriteString(w, `{"content":[{"type":"text","text":"{\"summary\":"}],`+
					`"stop_reason":"max_tokens","usage":{"input_tokens":3000,"output_tokens":16000}}`)
			}))
			t.Cleanup(srv.Close)

			client, err := llmadapter.New(llmadapter.Config{BaseURL: srv.URL})
			if err != nil {
				t.Fatalf("New() = %v", err)
			}

			out, err := call(t, client)
			if !errors.Is(err, usecase.ErrLLMTruncated) {
				t.Fatalf("err = %v, want ErrLLMTruncated", err)
			}
			for _, want := range []string{"attempts=1", "inputTokens=3000", "outputTokens=16000", "ok=false"} {
				if !strings.Contains(out, want) {
					t.Errorf("実績ログに %s が無い: %q", want, out)
				}
			}
		})
	}
}
