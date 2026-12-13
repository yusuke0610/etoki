package httpapi_test

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/usecase"
)

// captureLogs はログ出力を受け取るバッファとロガーを返す。
func captureLogs() (*bytes.Buffer, *slog.Logger) {
	var buf bytes.Buffer
	return &buf, slog.New(slog.NewTextHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
}

func TestRequestLogging(t *testing.T) {
	t.Parallel()

	buf, logger := captureLogs()

	boards, mappings := newRepos(t)
	r := httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		Logger:      logger,
	})

	do(t, r, http.MethodGet, "/api/boards", nil)

	out := buf.String()
	if !strings.Contains(out, "msg=request") {
		t.Errorf("リクエストログが出ていない: %q", out)
	}
	if !strings.Contains(out, "path=/api/boards") || !strings.Contains(out, "status=200") {
		t.Errorf("ログに method/path/status が含まれていない: %q", out)
	}
}

// ヘルスチェックは高頻度で叩かれうるうえ情報量がないので落とす。
func TestRequestLogging_SkipsHealthz(t *testing.T) {
	t.Parallel()

	buf, logger := captureLogs()

	boards, mappings := newRepos(t)
	r := httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		Logger:      logger,
	})

	do(t, r, http.MethodGet, "/healthz", nil)

	if out := buf.String(); strings.Contains(out, "msg=request") {
		t.Errorf("healthz がログに出ている: %q", out)
	}
}

// 4xx は呼び出し側の問題なので warn に留める。
func TestRequestLogging_ClientErrorIsWarn(t *testing.T) {
	t.Parallel()

	buf, logger := captureLogs()

	boards, mappings := newRepos(t)
	r := httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		Logger:      logger,
	})

	do(t, r, http.MethodGet, "/api/boards/no-such-id", nil)

	out := buf.String()
	if !strings.Contains(out, "level=WARN") {
		t.Errorf("4xx が WARN になっていない: %q", out)
	}
}

// 500 を返すときは原因をサーバー側に残す。
// レスポンスに内部情報は載せないが、手元で調べられないと困る。
func TestUnhandledErrorIsLogged(t *testing.T) {
	t.Parallel()

	buf, logger := captureLogs()

	// マイグレーションしていない DB を渡すと、全クエリが失敗する。
	// 未初期化のまま起動してしまった状況を再現している。
	boards, mappings := newUnmigratedRepos(t)
	r := httpapi.NewRouter(httpapi.Deps{
		Boards:      usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()),
		Annotations: usecase.NewAnnotationService(boards, mappings),
		Logger:      logger,
	})

	rec := do(t, r, http.MethodGet, "/api/boards", nil)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusInternalServerError)
	}

	out := buf.String()
	if !strings.Contains(out, "unhandled error") {
		t.Errorf("エラーログが出ていない: %q", out)
	}
	if !strings.Contains(out, "no such table") {
		t.Errorf("ログに原因が含まれていない: %q", out)
	}
	// レスポンス側には内部情報を出さない。
	if strings.Contains(rec.Body.String(), "no such table") {
		t.Errorf("レスポンスに内部情報が漏れている: %q", rec.Body.String())
	}
}

// ハンドラの panic は、ログの形を問わず 1 件のログに収まる（#501）。
//
// gin.Recovery は色の前置きをつけた複数行を slog の外に書くので、JSON の形を
// 選んでも panic だけが行ごとに割れる。**ルーターを通して確かめる。**
// 受け口の関数だけを見ると、ルーターに gin.Recovery を戻しても緑のまま。
// Boards を渡さずに一覧を叩き、nil の参照で panic させる。
func TestPanicIsLoggedAsOneEntry(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	logger := slog.New(slog.NewJSONHandler(&buf, &slog.HandlerOptions{Level: slog.LevelDebug}))
	r := httpapi.NewRouter(httpapi.Deps{Logger: logger})

	rec := do(t, r, http.MethodGet, "/api/boards", nil)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", rec.Code)
	}

	var panics []map[string]any
	for line := range strings.Lines(buf.String()) {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("1 行が 1 つの JSON になっていない: %v\n%q", err, line)
		}
		if entry["msg"] == "panic recovered" {
			panics = append(panics, entry)
		}
	}
	if len(panics) != 1 {
		t.Fatalf("panic のログが %d 件, want 1:\n%s", len(panics), buf.String())
	}
	got := panics[0]
	if got["level"] != "ERROR" || got["method"] != http.MethodGet || got["path"] != "/api/boards" {
		t.Errorf("panic のログ = %v, want level=ERROR method=GET path=/api/boards", got)
	}
	if p, _ := got["panic"].(string); !strings.Contains(p, "nil pointer dereference") {
		t.Errorf("panic = %q, want the recovered value", p)
	}
	// スタックが値に入っていること。改行で割れずに 1 行に収まるのは上で見た。
	if s, _ := got["stack"].(string); !strings.Contains(s, "httpapi") {
		t.Errorf("stack = %q, want the handler's frames", s)
	}
}
