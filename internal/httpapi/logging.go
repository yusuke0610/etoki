package httpapi

import (
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"runtime/debug"
	"syscall"
	"time"

	"github.com/gin-gonic/gin"
)

// requestLogger はリクエストを 1 行ずつ記録する。
//
// gin 標準の Logger ではなく自前で持つのは、アプリ側のエラーログと同じ
// slog に流して出力先とフォーマットを揃えるため。
//
// 記録は c.Next() の後で行う。利用者を解決するのは後段のミドルウェアなので、
// 先に書くと「誰が」が入らない。
func requestLogger(logger *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		start := time.Now()

		c.Next()

		// ヘルスチェックは高頻度で叩かれうるうえ情報量がないので落とす。
		if c.Request.URL.Path == "/healthz" {
			return
		}

		attrs := []slog.Attr{
			slog.String("method", c.Request.Method),
			slog.String("path", c.Request.URL.Path),
			slog.Int("status", c.Writer.Status()),
			slog.Duration("took", time.Since(start)),
		}
		// 誰が何をしたかを残す。ADR 0004 が「共有すると壊れる」として挙げた
		// 監査ログの不在は、これで埋まる（ADR 0016）。専用の表は作らない。
		// 全リクエストを 1 行ずつ記録している以上、足りないのは「誰が」だけ。
		if user, ok := currentUser(c); ok {
			attrs = append(attrs, slog.String("user", user.Login))
		}

		logger.LogAttrs(c.Request.Context(), levelFor(c.Writer.Status()), "request", attrs...)
	}
}

// levelFor はステータスコードからログレベルを決める。
// 5xx だけを error にし、4xx は呼び出し側の問題なので warn に留める。
func levelFor(status int) slog.Level {
	switch {
	case status >= 500:
		return slog.LevelError
	case status >= 400:
		return slog.LevelWarn
	default:
		return slog.LevelInfo
	}
}

// recoverPanics はハンドラの panic を受けて 500 を返し、slog に 1 件で残す。
//
// **gin.Recovery を使わないのは、slog の外に書くから**（#501）。あちらは色の
// 前置きをつけた複数行を自分の writer に書くので、JSON の形を選んでも panic
// だけが 1 件のログにならず、1 行ずつ読む基盤では行ごとに割れる。スタックは
// 属性の値に入れる。値の中の改行は、テキストでも JSON でもエスケープされる。
//
// 切れた接続（EPIPE / ECONNRESET / http.ErrAbortHandler）の扱いは gin.Recovery に
// 揃える。不具合ではないのでスタックを残さず warn に留め、書けない応答に 500 を
// 書かない。
func recoverPanics(logger *slog.Logger) gin.HandlerFunc {
	return func(c *gin.Context) {
		defer func() {
			rec := recover()
			if rec == nil {
				return
			}
			attrs := []slog.Attr{
				slog.String("method", c.Request.Method),
				slog.String("path", c.Request.URL.Path),
			}
			if err, ok := rec.(error); ok && brokenConnection(err) {
				logger.LogAttrs(c.Request.Context(), slog.LevelWarn, "connection lost while responding",
					append(attrs, slog.String("error", err.Error()))...)
				_ = c.Error(err)
				c.Abort()
				return
			}
			logger.LogAttrs(c.Request.Context(), slog.LevelError, "panic recovered",
				append(attrs,
					slog.String("panic", fmt.Sprint(rec)),
					slog.String("stack", string(debug.Stack())))...)
			c.AbortWithStatus(http.StatusInternalServerError)
		}()
		c.Next()
	}
}

// brokenConnection は、応答を書いている途中で相手との接続が切れたことを表す
// エラーかを返す。
func brokenConnection(err error) bool {
	return errors.Is(err, syscall.EPIPE) ||
		errors.Is(err, syscall.ECONNRESET) ||
		errors.Is(err, http.ErrAbortHandler)
}
