package httpapi

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// 待ち時間は、応答を返す時点から数えた秒数で載せる（#443、ADR 0130）。解釈は
// ジョブで走り、失敗は画面が見に来たときに返るので、添えた時点の長さのままでは
// 何度見に来ても同じ秒数を言う。
//
// 端数は切り上げる。切り捨てると、言った秒数で押し直してもまだ早い。
func TestRetryAfterSeconds(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	busy := fmt.Errorf("%w: 529", usecase.ErrLLMOverloaded)

	tests := []struct {
		name string
		err  error
		want int // 0 なら載せない
	}{
		{name: "ちょうどの秒数", err: port.WithRetryAt(busy, now.Add(30*time.Second)), want: 30},
		{name: "端数は切り上げる", err: port.WithRetryAt(busy, now.Add(29*time.Second+time.Millisecond)), want: 30},
		{name: "1 秒に満たない", err: port.WithRetryAt(busy, now.Add(time.Millisecond)), want: 1},
		// 遠い時刻では差が time.Duration の上限で止まる。切り上げで桁があふれて
		// 負に回らないこと。
		{name: "遠い時刻", err: port.WithRetryAt(busy, now.Add(math.MaxInt64)), want: int(math.MaxInt64/int64(time.Second)) + 1},
		{name: "ちょうど今", err: port.WithRetryAt(busy, now)},
		{name: "過ぎている", err: port.WithRetryAt(busy, now.Add(-time.Second))},
		{name: "添えていない", err: busy},
		{name: "nil", err: nil},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			got := retryAfterSeconds(tt.err, now)
			switch {
			case tt.want == 0 && got != nil:
				t.Errorf("retryAfterSeconds() = %d, want nil", *got)
			case tt.want != 0 && (got == nil || *got != tt.want):
				t.Errorf("retryAfterSeconds() = %v, want %d", got, tt.want)
			}
		})
	}
}

// etoki 自身の上限（ADR 0044）には待ち時間を載せない。待つ長さを言わないと
// 決めた上限で、上流が名乗った長さとは相手が違う。code で絞るのはここだけ。
func TestErrorResponse_OmitsWaitForOwnLimits(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)
	at := now.Add(30 * time.Second)

	for _, code := range []apitypes.ErrorCode{
		apitypes.ErrorCodeRateLimited, apitypes.ErrorCodeConcurrencyLimited,
	} {
		err := port.WithRetryAt(errors.New("limited"), at)
		if got := errorResponse(code, "x", err, now); got.RetryAfterSeconds != nil {
			t.Errorf("%s: retryAfterSeconds = %d, want nil", code, *got.RetryAfterSeconds)
		}
	}

	// ほかの code では載る。上で載らないのが、組み立てが載せないせいでないことを確かめる。
	err := port.WithRetryAt(errors.New("busy"), at)
	if got := errorResponse(apitypes.ErrorCodeLlmOverloaded, "x", err, now); got.RetryAfterSeconds == nil || *got.RetryAfterSeconds != 30 {
		t.Errorf("llm_overloaded: retryAfterSeconds = %v, want 30", got.RetryAfterSeconds)
	}
}

// 表を引いて返す口も待ち時間を載せる。作成で 1 件目より前に止まった
// creation_incomplete（502）はここを通る。上流が名乗ったものなら、どの code に
// 写っても載せる。
func TestRespondMapped_CarriesWait(t *testing.T) {
	t.Parallel()

	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)

	err := port.WithRetryAt(fmt.Errorf("%w: github api: 403: secondary rate limit", usecase.ErrCreationIncomplete),
		time.Now().Add(time.Minute))
	if !(&handlers{}).respondMapped(c, err) {
		t.Fatal("respondMapped() = false, want true")
	}

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502", rec.Code)
	}
	var got apitypes.ErrorResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Code != apitypes.ErrorCodeCreationIncomplete {
		t.Errorf("code = %q, want creation_incomplete", got.Code)
	}
	if got.RetryAfterSeconds == nil || *got.RetryAfterSeconds <= 0 || *got.RetryAfterSeconds > 60 {
		t.Errorf("retryAfterSeconds = %v, want within (0, 60]", got.RetryAfterSeconds)
	}
}
