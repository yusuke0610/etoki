// Package retryafter は HTTP の Retry-After を読む（#443、ADR 0130）。
//
// LLM と GitHub の両方のアダプタが読む。片方に置くと、もう片方が他のアダプタに
// 依存することになるので、internal/baseurl と同じく切り出してある。
package retryafter

import (
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// Parse は Retry-After の値を、待ち終わる時刻にする。待つ長さを読めなければ
// false を返す。
//
// 秒数と HTTP の日付の両方を読む（RFC 9110 10.2.3）。**0 秒・過去の日付・読めない
// 値は false。** 待たなくてよいか、待つ長さを名乗っていないかのどちらかで、
// どちらでも画面が言える長さは無い。
func Parse(value string, now time.Time) (time.Time, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return time.Time{}, false
	}

	if secs, err := strconv.ParseInt(value, 10, 64); err == nil {
		// 時間に直すと桁があふれる値は読まない。あふれて負に回ると、待たなくて
		// よいと読み違える。
		if secs <= 0 || secs > math.MaxInt64/int64(time.Second) {
			return time.Time{}, false
		}
		return now.Add(time.Duration(secs) * time.Second), true
	}

	at, err := http.ParseTime(value)
	if err != nil || !at.After(now) {
		return time.Time{}, false
	}
	return at, true
}
