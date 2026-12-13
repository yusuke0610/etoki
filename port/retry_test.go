package port_test

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/port"
)

// 待ち終わる時刻は、文言を変えずに添え、包んでも辿れる（#443、ADR 0130）。
// 文言が変わると、画面が畳んで見せる詳細とログの読み方が、待ち時間の有無で
// 揺れる。辿れないと、ユースケース層が sentinel で包んだ時点で落ちる。
func TestWithRetryAt(t *testing.T) {
	t.Parallel()

	at := time.Date(2026, 12, 11, 12, 0, 30, 0, time.UTC)
	base := fmt.Errorf("%w: messages api: 429", port.ErrLLMOverloaded)

	t.Run("文言を変えず、sentinel も辿れる", func(t *testing.T) {
		t.Parallel()

		err := port.WithRetryAt(base, at)
		if err.Error() != base.Error() {
			t.Errorf("Error() = %q, want %q", err.Error(), base.Error())
		}
		if !errors.Is(err, port.ErrLLMOverloaded) {
			t.Errorf("errors.Is(%v, ErrLLMOverloaded) = false, want true", err)
		}
	})

	t.Run("包んだ先からも引ける", func(t *testing.T) {
		t.Parallel()

		wrapped := fmt.Errorf("%w: %w", errors.New("etoki: draft issue creation did not complete"),
			port.WithRetryAt(base, at))
		got, ok := port.RetryAt(wrapped)
		if !ok || !got.Equal(at) {
			t.Errorf("RetryAt() = (%v, %v), want (%v, true)", got, ok, at)
		}
	})

	t.Run("包み直して付け直したら外側を採る", func(t *testing.T) {
		t.Parallel()

		later := at.Add(time.Minute)
		err := port.WithRetryAt(fmt.Errorf("again: %w", port.WithRetryAt(base, at)), later)
		got, ok := port.RetryAt(err)
		if !ok || !got.Equal(later) {
			t.Errorf("RetryAt() = (%v, %v), want (%v, true)", got, ok, later)
		}
	})

	t.Run("添えていなければ引けない", func(t *testing.T) {
		t.Parallel()

		if got, ok := port.RetryAt(base); ok {
			t.Errorf("RetryAt() = (%v, true), want (_, false)", got)
		}
		if got, ok := port.RetryAt(nil); ok {
			t.Errorf("RetryAt(nil) = (%v, true), want (_, false)", got)
		}
	})

	t.Run("nil には添えない", func(t *testing.T) {
		t.Parallel()

		if err := port.WithRetryAt(nil, at); err != nil {
			t.Errorf("WithRetryAt(nil) = %v, want nil", err)
		}
	})

	t.Run("ゼロの時刻は添えない", func(t *testing.T) {
		t.Parallel()

		err := port.WithRetryAt(base, time.Time{})
		if got, ok := port.RetryAt(err); ok {
			t.Errorf("RetryAt() = (%v, true), want (_, false)", got)
		}
	})
}
