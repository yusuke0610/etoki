package usecase_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// llmCallers は LLM を叩く 2 つの経路。**写し替えはどちらも同じ**であることを、
// 同じ表で回して確かめる。片方だけ写すと、同じ打ち切りが経路によって別の
// code になる（ADR 0087）。
var llmCallers = map[string]func(t *testing.T, llm *fakeLLM) error{
	"解釈": func(t *testing.T, llm *fakeLLM) error {
		svc, _ := newInterpretService(t, newBoard(interpretScene), llm)
		_, err := interpret(t, svc, t.Context(), "board-1", "annot-1", nil)
		return err
	},
	"図の生成": func(t *testing.T, llm *fakeLLM) error {
		svc, _ := newDiagramService(t, llm)
		_, err := generate(t, svc, t.Context(), "board-1", req("段取り"))
		return err
	},
}

// LLM の呼び出しの失敗に関わる sentinel。どれが真になるかを全部見る。
var llmFailureSentinels = map[string]error{
	"usecase.ErrLLMUnavailable":       usecase.ErrLLMUnavailable,
	"usecase.ErrLLMTruncated":         usecase.ErrLLMTruncated,
	"usecase.ErrLLMRefused":           usecase.ErrLLMRefused,
	"usecase.ErrLLMOverloaded":        usecase.ErrLLMOverloaded,
	"usecase.ErrLLMTimedOut":          usecase.ErrLLMTimedOut,
	"usecase.ErrInterpretationFailed": usecase.ErrInterpretationFailed,
	"usecase.ErrDiagramFailed":        usecase.ErrDiagramFailed,
	"port.ErrLLMTruncated":            port.ErrLLMTruncated,
	"port.ErrLLMRefused":              port.ErrLLMRefused,
	"port.ErrLLMOverloaded":           port.ErrLLMOverloaded,
}

// port の sentinel はユースケース層の sentinel に写し替える。**入れ子にしない。**
// port の sentinel まで errors.Is で見えると、httpapi の表は並び順で写し先を
// 決めることになる。ErrLLMUnavailable と同時に真になると、llm_unavailable と
// 新しい code のどちらに写るかが表の並び順しだいになる。
//
// どれも再送しない。打ち切りも拒否も混雑も、修正指示で直る問題ではない。
func TestLLMCallError_MapsCauseWithoutNesting(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		cause error
		want  string
	}{
		{
			name:  "打ち切り",
			cause: fmt.Errorf("%w: stopped at 1504 output tokens, before our limit of 16000", port.ErrLLMTruncated),
			want:  "usecase.ErrLLMTruncated",
		},
		{
			name:  "拒否",
			cause: fmt.Errorf("%w: model refused the request: cyber", port.ErrLLMRefused),
			want:  "usecase.ErrLLMRefused",
		},
		{
			name:  "上流の混雑",
			cause: fmt.Errorf("%w: messages api: 529 overloaded_error: Overloaded", port.ErrLLMOverloaded),
			want:  "usecase.ErrLLMOverloaded",
		},
		{
			// 使用量を添える包み（port.UsageError）の下でも名乗りは辿れる（#512）。
			// 辿れないと、使用量を添えた打ち切りだけが llm_unavailable に落ちる。
			name: "使用量を添えた打ち切り",
			cause: &port.UsageError{
				Usage: port.Usage{InputTokens: 3000, OutputTokens: 16000},
				Err:   fmt.Errorf("%w: reached our limit of 16000 output tokens", port.ErrLLMTruncated),
			},
			want: "usecase.ErrLLMTruncated",
		},
		{
			// 差し込んだ実装が自前の上限（HTTP クライアントの Timeout など）で切れた。
			// 時間切れ（llm_timed_out）はユースケース層が掛けた上限に当たったとき
			// だけで、実装の時間切れは名乗らない失敗と同じに落ちる（#444）。
			name:  "実装の自前の時間切れ",
			cause: fmt.Errorf("call messages api: %w", context.DeadlineExceeded),
			want:  "usecase.ErrLLMUnavailable",
		},
		{
			// 外部の LLMClient 実装は sentinel を返さなくてよい。返さなければ
			// いままでどおり llm_unavailable に落ちる。
			name:  "名乗らない失敗",
			cause: errors.New("api key is invalid"),
			want:  "usecase.ErrLLMUnavailable",
		},
	}

	for caller, call := range llmCallers {
		for _, tt := range tests {
			t.Run(caller+"/"+tt.name, func(t *testing.T) {
				t.Parallel()

				llm := &fakeLLM{err: tt.cause}
				err := call(t, llm)
				if err == nil {
					t.Fatal("err = nil, want error")
				}

				for name, sentinel := range llmFailureSentinels {
					if got := errors.Is(err, sentinel); got != (name == tt.want) {
						t.Errorf("errors.Is(%v, %s) = %v, want %v", err, name, got, name == tt.want)
					}
				}
				// 原因の手掛かり（誰が切ったか等）は文言に残す。
				if !strings.Contains(err.Error(), tt.cause.Error()) {
					t.Errorf("err = %q, want to contain %q", err, tt.cause)
				}
				if len(llm.requests) != 1 {
					t.Errorf("LLM 呼び出し回数 = %d, want 1（再送しない）", len(llm.requests))
				}
			})
		}
	}
}

// 実装が添えた待ち終わりの時刻（port.WithRetryAt）は、包み直しても落とさない
// （#443、ADR 0130）。混雑を名乗った失敗は元のエラーを %v で文言だけにするので、
// 付け直さないと画面に届かない。
func TestLLMCallError_KeepsRetryAt(t *testing.T) {
	t.Parallel()

	at := time.Date(2026, 12, 11, 12, 0, 30, 0, time.UTC)
	tests := []struct {
		name  string
		cause error
		want  error
	}{
		{
			name:  "混雑を名乗る",
			cause: port.WithRetryAt(fmt.Errorf("%w: messages api: 529", port.ErrLLMOverloaded), at),
			want:  usecase.ErrLLMOverloaded,
		},
		{
			name: "使用量を添えた包みの下",
			cause: &port.UsageError{Err: port.WithRetryAt(
				fmt.Errorf("%w: messages api: 429", port.ErrLLMOverloaded), at)},
			want: usecase.ErrLLMOverloaded,
		},
		{
			// 名乗らない失敗は元のエラーを %w で包むので、そのまま辿れる。code で
			// 絞らない（どの code に写っても、実装が名乗った待ち時間は載せる）。
			name:  "名乗らない失敗",
			cause: port.WithRetryAt(errors.New("busy"), at),
			want:  usecase.ErrLLMUnavailable,
		},
	}

	for caller, call := range llmCallers {
		for _, tt := range tests {
			t.Run(caller+"/"+tt.name, func(t *testing.T) {
				t.Parallel()

				err := call(t, &fakeLLM{err: tt.cause})
				if !errors.Is(err, tt.want) {
					t.Errorf("err = %v, want %v", err, tt.want)
				}
				if got, ok := port.RetryAt(err); !ok || !got.Equal(at) {
					t.Errorf("RetryAt(%v) = (%v, %v), want (%v, true)", err, got, ok, at)
				}
			})
		}
	}
}

// 名乗らない失敗は元のエラーを包んだまま返す。httpapi は context.Canceled を
// 辿って「待っていた相手がいなくなった」を障害と分けている（#253）。%v に
// 揃えると、リロードのたびに 502 と Error が記録に残る。
func TestLLMCallError_KeepsCancellationReachable(t *testing.T) {
	t.Parallel()

	for caller, call := range llmCallers {
		t.Run(caller, func(t *testing.T) {
			t.Parallel()

			err := call(t, &fakeLLM{err: fmt.Errorf("call messages api: %w", context.Canceled)})
			if !errors.Is(err, usecase.ErrLLMUnavailable) {
				t.Errorf("err = %v, want ErrLLMUnavailable", err)
			}
			if !errors.Is(err, context.Canceled) {
				t.Errorf("err = %v, want to reach context.Canceled", err)
			}
		})
	}
}

// loggingLLMCallers は llmCallers と同じ 2 つの経路を、実績ログを捕まえて走らせる。
var loggingLLMCallers = map[string]func(t *testing.T, llm *fakeLLM) (string, error){
	"解釈": func(t *testing.T, llm *fakeLLM) (string, error) {
		svc, buf := newLoggingInterpretService(t, llm, 3)
		_, err := interpret(t, svc, t.Context(), "board-1", "annot-1", nil)
		return buf.String(), err
	},
	"図の生成": func(t *testing.T, llm *fakeLLM) (string, error) {
		buf, logger := captureLogs()
		svc, _ := newDiagramService(t, llm, usecase.WithDiagramLogger(logger))
		_, err := generate(t, svc, t.Context(), "board-1", req("段取り"))
		return buf.String(), err
	},
}

// 打ち切りや拒否も課金されている（#512）。LLMClient が失敗に使用量を添えたら
// （port.UsageError）、実行 1 回ぶんに積んで残す。積まないと、いちばん高くつく
// 失敗（出力の上限いっぱいの打ち切り）が 0 トークンと残る（ADR 0031 の追記）。
//
// 途中の回で落ちる場合も見る。それまでの回のぶんに足すこと（上書きしないこと）を
// 確かめるため。入力と出力は回ごとに別の値にしてある。
func TestLLMRetry_LogsUsageCarriedByFailedCall(t *testing.T) {
	t.Parallel()

	truncated := &port.UsageError{
		Usage: port.Usage{InputTokens: 3000, OutputTokens: 16000},
		Err:   fmt.Errorf("%w: reached our limit of 16000 output tokens", port.ErrLLMTruncated),
	}
	refused := &port.UsageError{
		Usage: port.Usage{InputTokens: 2100, OutputTokens: 5},
		Err:   fmt.Errorf("%w: model refused the request", port.ErrLLMRefused),
	}

	tests := []struct {
		name string
		llm  func() *fakeLLM
		// want は実績ログに出る項目。
		want []string
		// cause は返るエラーが名乗る sentinel。使用量を添えても写し替えは変わらない。
		cause error
	}{
		{
			name:  "1 回目で打ち切り",
			llm:   func() *fakeLLM { return &fakeLLM{errs: []error{truncated}} },
			want:  []string{"attempts=1", "inputTokens=3000", "outputTokens=16000", "ok=false"},
			cause: usecase.ErrLLMTruncated,
		},
		{
			name: "読めない出力のあとで拒否",
			llm: func() *fakeLLM {
				return &fakeLLM{
					// 解釈でも図の生成でも読めない出力。修正指示を添えて投げ直す。
					responses: []string{"図は描けません"},
					usages:    []port.Usage{{InputTokens: 1000, OutputTokens: 100}},
					errs:      []error{nil, refused},
				}
			},
			want:  []string{"attempts=2", "inputTokens=3100", "outputTokens=105", "ok=false"},
			cause: usecase.ErrLLMRefused,
		},
	}

	for caller, call := range loggingLLMCallers {
		for _, tt := range tests {
			t.Run(caller+"/"+tt.name, func(t *testing.T) {
				t.Parallel()

				out, err := call(t, tt.llm())
				if !errors.Is(err, tt.cause) {
					t.Fatalf("err = %v, want %v", err, tt.cause)
				}
				for _, want := range tt.want {
					if !strings.Contains(out, want) {
						t.Errorf("実績ログに %s が無い: %q", want, out)
					}
				}
			})
		}
	}
}
