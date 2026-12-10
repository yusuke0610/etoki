package httpapi

import (
	"bytes"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"syscall"
	"testing"

	"github.com/gin-gonic/gin"
)

// 応答の途中で切れた接続は不具合ではないので、スタックを残さず warn の 1 行に
// 留め、書けない応答に 500 を書かない（gin.Recovery と同じ扱い）。
//
// ルーターに切れた接続を起こすハンドラは無いので、受け口だけを組んで確かめる。
// ルーターが受け口を使っていることは TestPanicIsLoggedAsOneEntry が見ている。
func TestRecoverPanics_BrokenConnectionIsWarnWithoutStack(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))

	r := gin.New()
	r.Use(recoverPanics(logger))
	r.GET("/gone", func(*gin.Context) {
		panic(fmt.Errorf("write tcp: %w", syscall.EPIPE))
	})

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/gone", nil))

	out := buf.String()
	if strings.Count(out, "\n") != 1 {
		t.Fatalf("ログが 1 行でない:\n%s", out)
	}
	for _, want := range []string{"level=WARN", `msg="connection lost while responding"`, "path=/gone", "broken pipe"} {
		if !strings.Contains(out, want) {
			t.Errorf("ログに %q が無い: %s", want, out)
		}
	}
	if strings.Contains(out, "stack=") {
		t.Errorf("切れた接続にスタックを残している: %s", out)
	}
	// 書けない応答に 500 を書いていない。recorder の既定（200）のまま。
	if rec.Code == http.StatusInternalServerError {
		t.Errorf("status = %d, want no 500 written", rec.Code)
	}
}
