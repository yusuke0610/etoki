package httpapi_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// 設定の案内（何を設定すればよいか）は配線から受け取り、本文に載せる（ADR 0083）。
//
// **渡されていなければ環境変数の名前を出さない。** 名前を知っているのは配線
// だけで、httpapi が補うと名前の置き場所が 2 つになる。
// 逆に渡されたのに載らなければ、手元で使う人が何を設定すればよいかを辿れない。
// どちらの向きも、`*_not_configured` を返す口ごとに固定する。
func TestSetupHints(t *testing.T) {
	t.Parallel()

	// 案内文はテストのための値にする。ETOKI_ の名前にしておくと、名前を
	// 決め打ちで書いた実装でも「渡された案内が載った」に見えて通る。
	hints := httpapi.SetupHints{
		LLM:            "hint-for-llm",
		GitHub:         "hint-for-github",
		Auth:           "hint-for-auth",
		AllowedOrigins: "hint-for-origins",
	}

	tests := []struct {
		name   string
		method string
		path   string
		host   string
		status int
		code   apitypes.ErrorCode
		hint   string
	}{
		{
			name: "解釈", method: http.MethodPost,
			path:   "/api/boards/b/annotations/a/interpret",
			status: http.StatusServiceUnavailable, code: apitypes.ErrorCodeLlmNotConfigured,
			hint: hints.LLM,
		},
		{
			name: "図のドラフト", method: http.MethodPost, path: "/api/boards/b/diagram-draft",
			status: http.StatusServiceUnavailable, code: apitypes.ErrorCodeLlmNotConfigured,
			hint: hints.LLM,
		},
		{
			name: "作成", method: http.MethodPost, path: "/api/boards/b/annotations/a/items",
			status: http.StatusServiceUnavailable, code: apitypes.ErrorCodeGithubNotConfigured,
			hint: hints.GitHub,
		},
		{
			name: "作成先の候補", method: http.MethodGet, path: "/api/github/repositories",
			status: http.StatusServiceUnavailable, code: apitypes.ErrorCodeGithubNotConfigured,
			hint: hints.GitHub,
		},
		{
			name: "ログイン", method: http.MethodPost, path: "/api/auth/login",
			status: http.StatusServiceUnavailable, code: apitypes.ErrorCodeAuthNotConfigured,
			hint: hints.Auth,
		},
		{
			name: "MCP の許可", method: http.MethodGet, path: "/api/oauth/grants",
			status: http.StatusServiceUnavailable,
			code:   apitypes.ErrorCodeMcpConnectionsNotConfigured,
			hint:   hints.Auth,
		},
		{
			// ループバック以外の Host。許すオリジンを足すのが案内になる。
			name: "cross-site の拒否", method: http.MethodGet, path: "/api/boards",
			host:   "etoki.example.com",
			status: http.StatusForbidden, code: apitypes.ErrorCodeCrossSiteRejected,
			hint: hints.AllowedOrigins,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			t.Run("渡せば載る", func(t *testing.T) {
				t.Parallel()

				body := requestUnconfigured(t, hints, tc.method, tc.path, tc.host, tc.status, tc.code)
				if !strings.HasSuffix(body, ": "+tc.hint) {
					t.Errorf("error = %q, want suffix %q", body, ": "+tc.hint)
				}
				// 別の機能の案内を混ぜていないこと。共有に LLM の案内が載る、の
				// ような取り違えは接尾辞だけでは見えない。
				for _, other := range []string{
					hints.LLM, hints.GitHub, hints.Auth, hints.AllowedOrigins,
				} {
					if other != tc.hint && strings.Contains(body, other) {
						t.Errorf("error = %q, contains another hint %q", body, other)
					}
				}
			})

			t.Run("渡さなければ名前を出さない", func(t *testing.T) {
				t.Parallel()

				body := requestUnconfigured(t, httpapi.SetupHints{},
					tc.method, tc.path, tc.host, tc.status, tc.code)
				if strings.Contains(body, "ETOKI_") {
					t.Errorf("error = %q, names an environment variable without a hint", body)
				}
				// 案内が無いときに区切りだけ残すと、続きが欠けた文に見える。
				if strings.HasSuffix(strings.TrimSpace(body), ":") {
					t.Errorf("error = %q, ends with a dangling separator", body)
				}
			})
		})
	}
}

// requestUnconfigured は、任意の依存をすべて nil にしたルーターに 1 回投げ、
// status と code を確かめてから error 本文を返す。
func requestUnconfigured(
	t *testing.T, hints httpapi.SetupHints,
	method, path, host string, status int, code apitypes.ErrorCode,
) string {
	t.Helper()

	boards, mappings := newRepos(t)
	r := httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		SetupHints:  hints,
	})

	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	req.Host = loopbackHost
	if host != "" {
		req.Host = host
	}
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != status {
		t.Fatalf("status = %d, want %d (%s)", rec.Code, status, rec.Body)
	}
	got := decode[apitypes.ErrorResponse](t, rec)
	if got.Code != code {
		t.Fatalf("code = %q, want %q", got.Code, code)
	}
	return got.Error
}

// 時間切れ（llm_timed_out）の本文には、待つ上限の設定の案内を添える（#444）。
// 画面の主文は「起動する側で待つ上限を延ばす」と言葉で言い、設定の名前は配線が
// 渡した案内として畳んだ詳細にだけ載る（ADR 0083 と同じ置き方）。
//
// **ほかの失敗には添えない。** 鍵の誤り（llm_unavailable）にまで「上限を延ばせ」と
// 添えると、待っても直らない失敗で待つ上限を延ばしにいく。
func TestSetupHints_LLMCallTimeoutOnTimedOutJobs(t *testing.T) {
	t.Parallel()

	hints := httpapi.SetupHints{LLM: "hint-for-llm", LLMCallTimeout: "hint-for-llm-timeout"}

	tests := []struct {
		name  string
		llm   port.LLMClient
		hints httpapi.SetupHints
		code  apitypes.ErrorCode
		hint  string // 空なら添えない
	}{
		{name: "時間切れ", llm: &blockingLLM{}, hints: hints,
			code: apitypes.ErrorCodeLlmTimedOut, hint: hints.LLMCallTimeout},
		{name: "時間切れで案内を渡していない", llm: &blockingLLM{}, hints: httpapi.SetupHints{},
			code: apitypes.ErrorCodeLlmTimedOut},
		{name: "時間切れでない失敗", llm: &stubLLM{err: errors.New("invalid x-api-key")}, hints: hints,
			code: apitypes.ErrorCodeLlmUnavailable},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			boards, mappings := newRepos(t)
			r := httpapi.NewRouter(httpapi.Deps{
				Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
				Annotations: usecase.NewAnnotationService(boards, mappings),
				Diagrams: usecase.NewDiagramService(boards, tt.llm, newLimiter(),
					usecase.WithDiagramMaxAttempts(1), usecase.WithDiagramCallTimeout(30*time.Millisecond)),
				SetupHints: tt.hints,
			})
			id := createBoard(t, r, "設計会")

			job := generateAndWait(t, r, id, diagramBody("段取り"))
			if job.Error == nil {
				t.Fatalf("job = %+v, want failed with error", job)
			}
			if job.Error.Code != tt.code {
				t.Fatalf("code = %q, want %q", job.Error.Code, tt.code)
			}
			body := job.Error.Error
			if tt.hint != "" && !strings.HasSuffix(body, ": "+tt.hint) {
				t.Errorf("error = %q, want suffix %q", body, ": "+tt.hint)
			}
			if tt.hint == "" && strings.Contains(body, hints.LLMCallTimeout) {
				t.Errorf("error = %q, carries the timeout hint", body)
			}
			// 案内が無くても、上限の値は載る（どれだけ延ばせばよいかの手掛かり）。
			if tt.code == apitypes.ErrorCodeLlmTimedOut && !strings.Contains(body, "no response within 30ms") {
				t.Errorf("error = %q, want the limit", body)
			}
			if strings.Contains(body, "ETOKI_") {
				t.Errorf("error = %q, names an environment variable by itself", body)
			}
		})
	}
}

// blockingLLM は ctx が終わるまで応えない LLMClient。
type blockingLLM struct{}

func (blockingLLM) Complete(ctx context.Context, _ port.VisionRequest) (port.VisionResponse, error) {
	<-ctx.Done()
	return port.VisionResponse{}, ctx.Err()
}
