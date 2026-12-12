package retryafter_test

import (
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/retryafter"
)

// Retry-After は秒数と HTTP の日付の 2 通りで来る（RFC 9110 10.2.3）。どちらでも
// なければ、待つ長さを名乗っていないものとして扱う（#443）。推して添えると、
// 待っても通らない長さを画面が言い切る。
func TestParse(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 11, 12, 0, 0, 0, time.UTC)

	tests := []struct {
		name  string
		value string
		want  time.Time // ゼロなら読めない
	}{
		{name: "秒数", value: "30", want: now.Add(30 * time.Second)},
		{name: "前後の空白", value: " 60 ", want: now.Add(time.Minute)},
		{name: "HTTP の日付", value: "Fri, 11 Dec 2026 12:01:30 GMT", want: now.Add(90 * time.Second)},
		{name: "空", value: ""},
		{name: "0 秒は待たなくてよい", value: "0"},
		{name: "負の秒数", value: "-5"},
		{name: "小数", value: "1.5"},
		{name: "数でも日付でもない", value: "soon"},
		{name: "過去の日付", value: "Fri, 11 Dec 2026 11:59:00 GMT"},
		// 秒数を時間にすると桁があふれる値。あふれて過去に回ると、待たなくて
		// よいと読む。
		{name: "あふれる秒数", value: "9223372036854775807"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			got, ok := retryafter.Parse(tt.value, now)
			if want := !tt.want.IsZero(); ok != want {
				t.Fatalf("Parse(%q) ok = %v, want %v (got %v)", tt.value, ok, want, got)
			}
			if ok && !got.Equal(tt.want) {
				t.Errorf("Parse(%q) = %v, want %v", tt.value, got, tt.want)
			}
		})
	}
}
