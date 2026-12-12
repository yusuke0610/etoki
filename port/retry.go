package port

import (
	"errors"
	"time"
)

// WithRetryAt は、待てば通る見込みの失敗に、待ち終わる時刻を添える（#443、
// ADR 0130）。画面は残りの秒数を「N 秒ほど待ってから」と主文で言う。
//
// **実装は添えなくてよい。** 添えなければ、画面は待つ長さを言わず「時間をおいて」の
// ままになる。**添えるのは、上流が待つ長さを名乗ったとき（HTTP の Retry-After や
// GitHub のレート制限が解ける時刻）だけ。** 推した長さを添えると、待っても
// 通らない長さを利用者に言い切ることになる。
//
// 長さではなく時刻で持つのは、読む時点が添えた時点より遅れうるため。解釈は
// ジョブで走り、失敗は画面が見に来たときに返る（ADR 0085）。長さのままでは、
// 何度見に来ても同じ秒数を言う。
//
// 文言（Error）は err のまま変えない。errors.Is / errors.As は err を辿れる。
// err が nil か at がゼロなら、何も添えずに err を返す。
func WithRetryAt(err error, at time.Time) error {
	if err == nil || at.IsZero() {
		return err
	}
	return &retryAtError{err: err, at: at}
}

// RetryAt は err の連なりに添えられた、待ち終わる時刻を返す。添えられて
// いなければ false。
//
// **過ぎているかは見ない。** 比べる時刻は読む側（応答を返す時点）が持つ。
// 何重にも添えてあれば、いちばん外側のものを返す。
func RetryAt(err error) (time.Time, bool) {
	var r *retryAtError
	if errors.As(err, &r) {
		return r.at, true
	}
	return time.Time{}, false
}

// retryAtError は WithRetryAt が添えたもの。
type retryAtError struct {
	err error
	at  time.Time
}

func (e *retryAtError) Error() string { return e.err.Error() }

func (e *retryAtError) Unwrap() error { return e.err }
