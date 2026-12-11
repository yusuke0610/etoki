package main

import (
	"fmt"
	"io"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/yusuke0610/etoki"
	githubauth "github.com/yusuke0610/etoki/internal/adapter/auth/github"
	"github.com/yusuke0610/etoki/internal/adapter/github"
	"github.com/yusuke0610/etoki/internal/adapter/llm"
)

// このファイルは環境変数を読むものを置く。名前を知っているのは配線だけで
// （ADR 0083）、usage と README の表は readme_test.go が結んでいる。

// envPublicURL は認可から戻ってくる先の組み立てに使う。
const envPublicURL = "ETOKI_PUBLIC_URL"

// envWebDir はビルド済みフロントエンドの置き場所。未設定なら画面を配らない。
const envWebDir = "ETOKI_WEB_DIR"

// envAllowedOrigins はループバック以外に追加で許すオリジン（カンマ区切り）。
const envAllowedOrigins = "ETOKI_ALLOWED_ORIGINS"

// envLLMTimeout は LLM の 1 回の呼び出しを待つ上限（ADR 0104）。時間切れの本文に
// 添える案内（SetupHints.LLMCallTimeout、#444）も同じ名前を指す。
const envLLMTimeout = "ETOKI_LLM_TIMEOUT"

// envLogFormat はログの形を選ぶ（ADR 0128）。
const envLogFormat = "ETOKI_LOG_FORMAT"

// ログの形。text は人が端末で読む形、json は基盤のログの仕組みが 1 行ずつ読む形。
const (
	logFormatText = "text"
	logFormatJSON = "json"
)

// defaultLogFormat は ETOKI_LOG_FORMAT が未設定のときの形。手元の開発（`make dev`）
// では読むのが人なので、テキストに置く（ADR 0128）。
const defaultLogFormat = logFormatText

// defaultDBPath は ETOKI_DB_PATH が未設定のときに使う SQLite ファイル。
const defaultDBPath = "etoki.db"

func dbPath() string {
	if p := os.Getenv("ETOKI_DB_PATH"); p != "" {
		return p
	}
	return defaultDBPath
}

// llmLimits は環境変数から実行の上限を組み立てる（ADR 0044）。
//
// **未設定と 0 を区別する。** 未設定は「既定のまま」、0 は設定の誤りとして
// 落とす。0 を無制限と読ませると、未設定（既定 1）と 0（無制限）で意味が
// 逆向きになる。矛盾の判定そのものは etoki.New が持つので、ここは読み取りだけ。
func llmLimits() (etoki.LLMLimits, error) {
	maxConcurrent, err := positiveInt("ETOKI_LLM_MAX_CONCURRENT")
	if err != nil {
		return etoki.LLMLimits{}, err
	}
	rateLimit, err := positiveInt("ETOKI_LLM_RATE_LIMIT")
	if err != nil {
		return etoki.LLMLimits{}, err
	}
	window, err := positiveDuration("ETOKI_LLM_RATE_WINDOW")
	if err != nil {
		return etoki.LLMLimits{}, err
	}

	return etoki.LLMLimits{
		MaxConcurrent: maxConcurrent,
		RateLimit:     rateLimit,
		RateWindow:    window,
	}, nil
}

// llmCallTimeout は LLM の 1 回の呼び出しを待つ上限を読む（ADR 0104）。未設定なら
// 0 で、既定（etoki.DefaultLLMCallTimeout）のままになる。
func llmCallTimeout() (time.Duration, error) {
	return positiveDuration(envLLMTimeout)
}

// positiveInt は 1 以上の整数として環境変数を読む。未設定なら 0。
//
// **読めない値を既定に倒さない。** 倒すと、設定したつもりの上限が黙って外れる
// （中核思想 3）。
func positiveInt(name string) (int, error) {
	raw := os.Getenv(name)
	if raw == "" {
		return 0, nil
	}

	n, err := strconv.Atoi(raw)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", name, err)
	}
	if n < 1 {
		return 0, fmt.Errorf("%s must be at least 1, got %q", name, raw)
	}
	return n, nil
}

// positiveDuration は正の長さ（time.ParseDuration の書き方）として環境変数を
// 読む。未設定なら 0。読めない値と 0 以下は、positiveInt と同じ理由で落とす。
func positiveDuration(name string) (time.Duration, error) {
	raw := os.Getenv(name)
	if raw == "" {
		return 0, nil
	}

	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, fmt.Errorf("%s: %w", name, err)
	}
	if d <= 0 {
		return 0, fmt.Errorf("%s must be positive, got %q", name, raw)
	}
	return d, nil
}

// setupHints は「設定されていない」ときに添える案内を、各アダプタが読む
// 環境変数の名前から組む（ADR 0083）。
//
// **名前を知っているのはここだけにする。** サーバーの本文にも画面の文言にも
// 書き写さない。写すと名前を変えた日に、存在しない変数を案内し続ける。
func setupHints() etoki.SetupHints {
	return etoki.SetupHints{
		// どちらかがあれば組み立てる（newLLMClient）。
		LLM:    fmt.Sprintf("set %s or %s", llm.EnvAPIKey, llm.EnvBaseURL),
		GitHub: "set " + github.EnvToken,
		Auth: fmt.Sprintf("set %s, %s and %s",
			githubauth.EnvClientID, githubauth.EnvClientSecret, githubauth.EnvAllowedUserID),
		AllowedOrigins: fmt.Sprintf("set %s if etoki is also opened from another origin", envAllowedOrigins),
		PublicURL:      "set " + envPublicURL,
		LLMCallTimeout: fmt.Sprintf("set %s to wait longer for one call", envLLMTimeout),
	}
}

// splitList はカンマ区切りの環境変数を要素に分ける。空要素は捨てる。
func splitList(raw string) []string {
	var out []string
	for _, part := range strings.Split(raw, ",") {
		if v := strings.TrimSpace(part); v != "" {
			out = append(out, v)
		}
	}
	return out
}

// logFormat はログの形を読む。未設定なら既定（テキスト）。
//
// **読めない値を既定に倒さない。** `JSON` や `structured` を黙ってテキストに
// 倒すと、基盤では重さもフィールドも拾えないまま動き続け、ログを読む段に
// なって初めて気づく（positiveInt と同じ理由）。
func logFormat() (string, error) {
	switch raw := os.Getenv(envLogFormat); raw {
	case "":
		return defaultLogFormat, nil
	case logFormatText, logFormatJSON:
		return raw, nil
	default:
		return "", fmt.Errorf("%s must be %s or %s, got %q", envLogFormat, logFormatText, logFormatJSON, raw)
	}
}

// newLogger は形に合わせて slog のロガーを組み立てる。format は logFormat が
// 返した値に限る。
//
// **キーは slog の既定（time / level / msg）のまま出す。** 基盤が重さをどの
// キーで読むかは最初のデプロイで確かめてから決める（#501）。特定の基盤が
// 特別に扱う名前を決め打ちにしない（ADR 0108）。
func newLogger(w io.Writer, format string) *slog.Logger {
	opts := &slog.HandlerOptions{Level: slog.LevelInfo}
	if format == logFormatJSON {
		return slog.New(slog.NewJSONHandler(w, opts))
	}
	return slog.New(slog.NewTextHandler(w, opts))
}
