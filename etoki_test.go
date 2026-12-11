package etoki_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki"
	githubauth "github.com/yusuke0610/etoki/internal/adapter/auth/github"
	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

func TestMain(m *testing.M) {
	gin.SetMode(gin.TestMode)
	m.Run()
}

// repos は一時 DB に紐づいたリポジトリ一式を返す。
func repos(t *testing.T) (port.BoardRepository, port.MappingRepository) {
	t.Helper()

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "etoki.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	return sqlite.NewBoardRepository(db), sqlite.NewMappingRepository(db)
}

// options は Addr 以外を埋めた Options を返す。
func options(t *testing.T, addr string) etoki.Options {
	t.Helper()

	boards, mappings := repos(t)
	return etoki.Options{Addr: addr, Boards: boards, Mappings: mappings}
}

func TestNewDefaultsToLoopback(t *testing.T) {
	t.Parallel()

	srv, err := etoki.New(options(t, ""))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if srv.Addr() != etoki.DefaultAddr {
		t.Errorf("Addr() = %q, want %q", srv.Addr(), etoki.DefaultAddr)
	}
}

func TestNewRejectsInvalidAddr(t *testing.T) {
	t.Parallel()

	if _, err := etoki.New(options(t, "not-an-address")); err == nil {
		t.Fatal("New: want error for malformed addr, got nil")
	}
}

// リポジトリは必須。配線が渡し忘れたまま起動しないよう、組み立て時点で弾く。
func TestNewRequiresRepositories(t *testing.T) {
	t.Parallel()

	boards, mappings := repos(t)

	if _, err := etoki.New(etoki.Options{Mappings: mappings}); err == nil {
		t.Error("New: want error when Boards is nil, got nil")
	}
	if _, err := etoki.New(etoki.Options{Boards: boards}); err == nil {
		t.Error("New: want error when Mappings is nil, got nil")
	}
}

func TestHandlerServesHealthz(t *testing.T) {
	t.Parallel()

	srv, err := etoki.New(options(t, ""))
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/healthz", nil)
	// httptest の既定の Host は example.com。cross-site を弾くミドルウェアに
	// 引っかかるので、実際に届く形と揃える。
	req.Host = "127.0.0.1:8080"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusOK)
	}
}

// 組み立てたサーバーに API ルートが載っていること。
func TestHandlerServesBoardAPI(t *testing.T) {
	t.Parallel()

	srv, err := etoki.New(options(t, ""))
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/boards", nil)
	req.Host = "127.0.0.1:8080"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Errorf("status = %d, want %d (%s)", rec.Code, http.StatusOK, rec.Body)
	}
}

// 配ると決めたなら、組み立てたサーバーから画面が出ること。
func TestHandlerServesWebUI(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	const index = "<!doctype html><html lang=\"ja\"><body></body></html>\n"
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(index), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	opts := options(t, "")
	opts.WebDir = dir

	srv, err := etoki.New(opts)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	req.Host = "127.0.0.1:8080"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (%s)", rec.Code, http.StatusOK, rec.Body)
	}
	if rec.Body.String() != index {
		t.Errorf("body = %q, want %q", rec.Body.String(), index)
	}
}

// 指定したのに配れない構成では起動させない。bun run build を忘れた場合も、
// パスを打ち間違えた場合もここで落ちる。実行時に 404 が並ぶ形にすると、
// 原因が画面側にあるのかサーバー側にあるのかを切り分けられない。
func TestNewRejectsWebDirWithoutIndex(t *testing.T) {
	t.Parallel()

	opts := options(t, "")
	opts.WebDir = t.TempDir()

	if _, err := etoki.New(opts); err == nil {
		t.Fatal("New() = nil, want error")
	}
}

func TestRunShutsDownOnContextCancel(t *testing.T) {
	t.Parallel()

	srv, err := etoki.New(options(t, freeAddr(t)))
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()

	waitForListener(t, srv.Addr())
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Run: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return after context cancel")
	}
}

// 止まり始めたことは、合図を受けた時点でログに残る（#501）。
//
// 基盤は停止を合図してから猶予のあとに強制で落とすので、合図がいつ届いたかが
// 無いと、どこまで進んで落とされたかを読めない。**何も処理していないときにも
// 出す。** 以前は作成の記録を待つときだけ、切るまでの長さのあとに 1 行出していた。
func TestRunLogsWhenShutdownStarts(t *testing.T) {
	t.Parallel()

	var buf bytes.Buffer
	srv := etoki.NewServerForTest(freeAddr(t), http.NotFoundHandler(), 5*time.Second, time.Hour)
	srv.SetLoggerForTest(slog.New(slog.NewJSONHandler(&buf, nil)))

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()
	waitForListener(t, srv.Addr())
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not return after context cancel")
	}

	// Run が返ったあとに読むので、書き込みとは競合しない。
	var got []map[string]any
	for line := range strings.Lines(buf.String()) {
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			t.Fatalf("decode %q: %v", line, err)
		}
		got = append(got, entry)
	}
	if len(got) != 1 || got[0]["msg"] != "shutting down" || got[0]["level"] != "INFO" {
		t.Fatalf("logs = %v, want one INFO \"shutting down\"", got)
	}
	// 猶予も添える。基盤の猶予と見比べて、間に合わない構成だと気づけるように。
	if want := float64(5 * time.Second); got[0]["timeout"] != want {
		t.Errorf("timeout = %v, want %v", got[0]["timeout"], want)
	}
}

// 停止の猶予は、作成が記録を終えるまでの最長を覆う（ADR 0056、#170）。
//
// **これが崩れると失われるのは 1 件ではなく run ごと。** 書き込み中の 1 件は
// 取り消しから切り離して待つので（ADR 0051）、猶予が先に尽きるとプロセスが
// 終わり、その run で先に作れていた項目の記録まで消える。GitHub には draft
// issue があるのに etoki は何も知らない、という ADR 0009 がいちばん避けたかった
// 状態に戻る。
//
// 実際に 75 秒待つわけにはいかないので、定数どうしの関係で固定する。猶予を
// 固定値（以前の 10 秒）に書き戻すと落ちる。
func TestShutdownBudgetCoversCreationDrain(t *testing.T) {
	t.Parallel()

	shutdown, cancelAfter := etoki.ShutdownBudgetForTest()

	if want := cancelAfter + usecase.MaxCreationDrain; shutdown < want {
		t.Errorf("shutdownTimeout = %v, want >= %v（切るまで %v + 後始末 %v）",
			shutdown, want, cancelAfter, usecase.MaxCreationDrain)
	}
	// 切るのは猶予の中でなければ意味が無い。等しくすると後始末の時間が残らない。
	if cancelAfter >= shutdown {
		t.Errorf("cancelRequestsAfter = %v, want < shutdownTimeout %v", cancelAfter, shutdown)
	}
}

// 取り消しのあとも走り続けるハンドラを、猶予の中なら待ち切る。
//
// **ctx を切ることと、ハンドラを打ち切ることは別。** `Shutdown` は処理中の
// ハンドラが返るのを待つので、切り離して書き込みを続ける作成（ADR 0051）は
// 最後まで進んで記録できる。猶予を超えて打ち切る実装に変えると落ちる。
func TestRunWaitsForHandlersThatOutliveTheCancel(t *testing.T) {
	t.Parallel()

	const (
		cancelAfter = 50 * time.Millisecond
		// 切られたあとも走り続ける「書き込み中の 1 件 + 記録」のぶん。
		drain    = 250 * time.Millisecond
		shutdown = cancelAfter + drain + 250*time.Millisecond
	)

	entered := make(chan struct{})
	recorded := make(chan struct{})
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		// ctx は見ない。始めた 1 件は取り消しから切り離して待つ（ADR 0051）。
		time.Sleep(drain)
		close(recorded)
		w.WriteHeader(http.StatusNoContent)
	})

	srv := etoki.NewServerForTest(freeAddr(t), h, shutdown, cancelAfter)

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()
	waitForListener(t, srv.Addr())

	go func() {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+srv.Addr()+"/", nil)
		if err != nil {
			return
		}
		if resp, err := http.DefaultClient.Do(req); err == nil {
			_ = resp.Body.Close()
		}
	}()

	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("handler was not entered")
	}
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Run: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Run did not return")
	}

	// **Run が返ったときには記録まで終わっている。** 先に返る実装だと、
	// この時点ではまだ書き込みの途中で、プロセスが終われば記録は残らない。
	select {
	case <-recorded:
	default:
		t.Error("Run が記録の前に返った（猶予を超えて打ち切っている）")
	}
}

// 停止の猶予が尽きる前に、処理中のリクエストの ctx を切る（ADR 0051、#140）。
//
// Shutdown は処理中のハンドラを待つだけなので、切らないと作成は猶予を超えて
// 走り続け、プロセスごと終わって記録が残らない。ctx が切れれば作成は次の 1 件に
// 手を付けずに止まり、残りの猶予で run を記録できる。
func TestRunCancelsInFlightRequestsBeforeShutdownTimeout(t *testing.T) {
	t.Parallel()

	entered := make(chan struct{})
	sawCancel := make(chan bool, 1)
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(entered)
		select {
		case <-r.Context().Done():
			sawCancel <- true
		case <-time.After(10 * time.Second):
			sawCancel <- false
		}
		w.WriteHeader(http.StatusNoContent)
	})

	// 猶予は長く、切るまでは短く取る。切らない実装だと猶予いっぱい待って
	// Shutdown がタイムアウトする。
	srv := etoki.NewServerForTest(freeAddr(t), h, 5*time.Second, 50*time.Millisecond)

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()
	waitForListener(t, srv.Addr())

	go func() {
		req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+srv.Addr()+"/", nil)
		if err != nil {
			return
		}
		if resp, err := http.DefaultClient.Do(req); err == nil {
			_ = resp.Body.Close()
		}
	}()

	select {
	case <-entered:
	case <-time.After(5 * time.Second):
		t.Fatal("handler was not entered")
	}
	cancel()

	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Run: %v, want 猶予内に停止する", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not return before the shutdown timeout")
	}

	if !<-sawCancel {
		t.Error("処理中のリクエストの ctx が切れていない")
	}
}

func TestRunReportsListenFailure(t *testing.T) {
	t.Parallel()

	addr := freeAddr(t)

	// ポートを掴んだまま同じアドレスで起動させ、bind 失敗が
	// エラーとして返ることを確かめる。
	var lc net.ListenConfig
	ln, err := lc.Listen(t.Context(), "tcp", addr)
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	defer func() { _ = ln.Close() }()

	srv, err := etoki.New(options(t, addr))
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	switch err := srv.Run(t.Context()); {
	case err == nil:
		t.Error("Run: want error for occupied port, got nil")
	case errors.Is(err, http.ErrServerClosed):
		t.Errorf("Run: unexpected ErrServerClosed: %v", err)
	}
}

// 何も送ってこないキープアライブの接続は、期限が来たらサーバーが切る（#64）。
// 切らないと、開いたままの接続が数の上限なく積み上がる。
func TestRunClosesIdleConnections(t *testing.T) {
	t.Parallel()

	h := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	srv := etoki.NewServerForTest(freeAddr(t), h, time.Second, time.Second)
	srv.SetConnTimeoutsForTest(time.Second, 100*time.Millisecond)
	runForTest(t, srv)

	conn := dialForTest(t, srv.Addr())
	if _, err := conn.Write([]byte("GET / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")); err != nil {
		t.Fatalf("write: %v", err)
	}
	// 応答の 1 つ目を読み切る（ステータス行と空行まで。本文は 204 なので無い）。
	if _, err := readUntil(conn, "\r\n\r\n"); err != nil {
		t.Fatalf("read response: %v", err)
	}

	// アイドルの期限を過ぎるまで黙る。切られていれば EOF、切られていなければ
	// こちらの読み込みの期限が先に来る。
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatalf("set deadline: %v", err)
	}
	_, err := conn.Read(make([]byte, 1))
	if ne := net.Error(nil); errors.As(err, &ne) && ne.Timeout() {
		t.Fatal("idle connection was kept open")
	}
	if err == nil {
		t.Fatal("read returned data on an idle connection")
	}
}

// 本文を送り切らない接続も、読み込みの期限で切る（#64）。本文の大きさの上限
// （#147）は送られてきた量を縛るだけで、送り終えるまでの長さは縛らない。
func TestRunCutsSlowRequestBodies(t *testing.T) {
	t.Parallel()

	readErr := make(chan error, 1)
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := io.ReadAll(r.Body)
		readErr <- err
	})
	srv := etoki.NewServerForTest(freeAddr(t), h, time.Second, time.Second)
	srv.SetConnTimeoutsForTest(200*time.Millisecond, time.Second)
	runForTest(t, srv)

	conn := dialForTest(t, srv.Addr())
	// 100 バイトあると言って 10 バイトだけ送り、あとは黙る。
	if _, err := conn.Write([]byte("POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n" +
		"Content-Length: 100\r\n\r\n0123456789")); err != nil {
		t.Fatalf("write: %v", err)
	}

	select {
	case err := <-readErr:
		if err == nil {
			t.Fatal("handler read the whole body, want a timeout")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("slow body was not cut by the read timeout")
	}
}

// **読み込みの期限は、本文を読み終えたあとのハンドラを切らない。** 解釈は分単位で
// 待ち、作成は接続が切れたかどうかを ctx で見て止まる（ADR 0051）。期限で ctx まで
// 切れると、接続は生きているのに作成が途中で止まる。net/http は本文を読み終えると
// 読み込みの期限を外すので、ここで固定する。
func TestRunReadTimeoutDoesNotCancelLongHandlers(t *testing.T) {
	t.Parallel()

	const readTimeout = 100 * time.Millisecond

	canceled := make(chan bool, 1)
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
			canceled <- true
		case <-time.After(4 * readTimeout):
			canceled <- false
		}
		w.WriteHeader(http.StatusNoContent)
	})
	srv := etoki.NewServerForTest(freeAddr(t), h, time.Second, time.Second)
	srv.SetConnTimeoutsForTest(readTimeout, time.Second)
	runForTest(t, srv)

	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
		"http://"+srv.Addr()+"/", strings.NewReader("{}"))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do: %v", err)
	}
	_ = resp.Body.Close()

	if <-canceled {
		t.Error("request ctx was canceled by the read timeout while the handler was running")
	}
}

// runForTest は srv を走らせ、テストの終わりに止める。
func runForTest(t *testing.T, srv *etoki.Server) {
	t.Helper()

	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan error, 1)
	go func() { done <- srv.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		// 止めたあとの Run は nil を返す（Shutdown が通った）。ここで捨てると、
		// 片付けが失敗しても気づけない。
		if err := <-done; err != nil {
			t.Errorf("Run after cancel: %v", err)
		}
	})
	waitForListener(t, srv.Addr())
}

// dialForTest は addr に生の TCP でつなぐ。HTTP クライアントを通すと、接続の
// 使い回しと読み込みが隠れて、切られたかどうかを見られない。
func dialForTest(t *testing.T, addr string) net.Conn {
	t.Helper()

	var d net.Dialer
	conn, err := d.DialContext(t.Context(), "tcp", addr)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

// readUntil は sep が現れるまで読む。
func readUntil(conn net.Conn, sep string) (string, error) {
	if err := conn.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		return "", err
	}
	var got []byte
	buf := make([]byte, 256)
	for !strings.Contains(string(got), sep) {
		n, err := conn.Read(buf)
		got = append(got, buf[:n]...)
		if err != nil {
			return string(got), err
		}
	}
	return string(got), nil
}

// freeAddr は空きポートを 1 つ確保して即座に解放し、そのアドレスを返す。
// 固定ポートを使うとテストの並行実行で衝突するため。
func freeAddr(t *testing.T) string {
	t.Helper()

	var lc net.ListenConfig
	ln, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	addr := ln.Addr().String()
	if err := ln.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	return addr
}

// waitForListener は addr が接続を受け付けるまで待つ。
func waitForListener(t *testing.T, addr string) {
	t.Helper()

	dialer := net.Dialer{Timeout: 100 * time.Millisecond}
	deadline := time.Now().Add(5 * time.Second)

	for time.Now().Before(deadline) {
		conn, err := dialer.DialContext(t.Context(), "tcp", addr)
		if err == nil {
			if err := conn.Close(); err != nil {
				t.Fatalf("close: %v", err)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("server did not start listening on %s", addr)
}

// 実行の上限は 0 を「無制限」と読ませない（ADR 0044）。未設定（既定 1）と
// 0（無制限）で意味が逆向きになるため、設定するなら 1 以上を要求する。
// 窓だけを設定した場合も落とす。効かない設定を黙って受けると、設定した
// つもりの上限が外れる。
func TestNewRejectsBrokenLLMLimits(t *testing.T) {
	t.Parallel()

	cases := map[string]etoki.LLMLimits{
		"同時実行が負":       {MaxConcurrent: -1},
		"回数が負":         {RateLimit: -1},
		"窓が負":          {RateLimit: 1, RateWindow: -time.Second},
		"窓だけで回数の上限が無い": {RateWindow: time.Hour},
	}

	for name, limits := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, "")
			opts.LLMLimits = limits

			if _, err := etoki.New(opts); err == nil {
				t.Fatalf("New(%+v) = nil, want error", limits)
			}
		})
	}
}

// 未設定はそのまま通る。既定の構成では回数の上限が無く、同時実行だけが効く。
func TestNewAcceptsUnsetLLMLimits(t *testing.T) {
	t.Parallel()

	if _, err := etoki.New(options(t, "")); err != nil {
		t.Fatalf("New: %v", err)
	}
}

// 1 回の呼び出しを待つ上限の負の値は落とす。0 は既定（ADR 0104）。黙って受けると、
// 設定したつもりの上限が既定に戻る。
func TestNewRejectsNegativeLLMCallTimeout(t *testing.T) {
	t.Parallel()

	opts := options(t, "")
	opts.LLMCallTimeout = -time.Second
	if _, err := etoki.New(opts); err == nil {
		t.Fatal("New = nil, want error")
	}
}

// stuckLLM は ctx が終わるまで応えない LLMClient。
type stuckLLM struct{}

func (stuckLLM) Complete(ctx context.Context, _ port.VisionRequest) (port.VisionResponse, error) {
	<-ctx.Done()
	return port.VisionResponse{}, ctx.Err()
}

// 1 回の呼び出しを待つ上限は、解釈と図のドラフト生成の両方に届く（ADR 0104）。
// ユースケース層のテストは Options から先を見ないので、詰め替えで片方に渡し
// 忘れるとここでしか気づけない。渡し忘れた側は既定の 5 分まで待ち続ける。
func TestNewPassesLLMCallTimeoutToBothJobs(t *testing.T) {
	t.Parallel()

	opts := options(t, "")
	opts.LLM = stuckLLM{}
	opts.LLMCallTimeout = 50 * time.Millisecond
	scene := `{"type":"excalidraw","elements":[
		{"id":"annot-1","type":"frame","name":"決済まわり","customData":{"etoki":{"granularity":""}}},
		{"id":"t1","type":"text","text":"返金導線が無い","frameId":"annot-1"}]}`
	if err := opts.Boards.Create(t.Context(), port.Board{ID: "b1", Name: "設計会", Scene: scene}, ""); err != nil {
		t.Fatalf("Create: %v", err)
	}
	srv, err := etoki.New(opts)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	type job struct {
		ID     string `json:"id"`
		Status string `json:"status"`
		Error  *struct {
			Code  string `json:"code"`
			Error string `json:"error"`
		} `json:"error"`
	}
	do := func(t *testing.T, method, path, body string) job {
		t.Helper()

		req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Host = "127.0.0.1:8080"
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)

		want := http.StatusOK
		if method == http.MethodPost {
			want = http.StatusAccepted
		}
		if rec.Code != want {
			t.Fatalf("%s %s: status = %d, want %d (%s)", method, path, rec.Code, want, rec.Body)
		}
		var j job
		if err := json.Unmarshal(rec.Body.Bytes(), &j); err != nil {
			t.Fatalf("%s %s: decode: %v (%s)", method, path, err, rec.Body)
		}
		return j
	}

	// 枠は解釈と図で 1 つを共有する（ADR 0044）ので、1 つずつ終わらせてから次へ進む。
	for _, tc := range []struct {
		name, start, jobs, body string
	}{
		{"解釈", "/api/boards/b1/annotations/annot-1/interpret", "/api/boards/b1/interpretation-jobs/", "{}"},
		{"図の生成", "/api/boards/b1/diagram-draft", "/api/boards/b1/diagram-jobs/", `{"kind":"todo","prompt":"段取り"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			started := do(t, http.MethodPost, tc.start, tc.body)

			deadline := time.Now().Add(5 * time.Second)
			got := started
			for got.Status == "running" {
				if time.Now().After(deadline) {
					t.Fatal("ジョブが終わらない（1 回の上限が届いていない）")
				}
				time.Sleep(10 * time.Millisecond)
				got = do(t, http.MethodGet, tc.jobs+started.ID, "")
			}
			// 1 回の上限に当たった時間切れは llm_timed_out（ADR 0127）。
			if got.Status != "failed" || got.Error == nil || got.Error.Code != "llm_timed_out" {
				t.Fatalf("job = %+v, want failed with llm_timed_out", got)
			}
			if !strings.Contains(got.Error.Error, "no response within 50ms") {
				t.Errorf("error = %q, want the limit that was reached", got.Error.Error)
			}
		})
	}
}

// 認証なしでループバック以外にバインドしたら、起動を止める（#492）。
//
// 以前は警告だけで動かしていた（issue #148）。Cloud Run に秘密の値を 1 つ渡し
// 忘れただけでこの組み合わせになり、届く人は誰でも全ボードを読み書きできる。
//
// **止まらないほうも固定する。** 常に止める実装でも「止まる」側だけなら通る。
func TestNewRefusesExposureWithoutAuth(t *testing.T) {
	t.Parallel()

	cases := map[string]struct {
		addr string
		auth bool
		want bool
	}{
		"既定（ループバック）":    {addr: "", want: false},
		"127.0.0.1 を明示": {addr: "127.0.0.1:8080", want: false},
		"localhost":     {addr: "localhost:8080", want: false},
		"IPv6 のループバック":  {addr: "[::1]:8080", want: false},
		"0.0.0.0":       {addr: "0.0.0.0:8080", want: true},
		"ホストを省いた全インターフェース": {addr: ":8080", want: true},
		"LAN のアドレス":        {addr: "192.168.1.10:8080", want: true},
		"公開しても認証があれば止めない":  {addr: "0.0.0.0:8080", auth: true, want: false},
		"ループバック + 認証も止めない": {addr: "", auth: true, want: false},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, tc.addr)
			if tc.auth {
				opts.Auth = fakeAuthenticator(t)
				// 外で待ち受けるには https の公開 URL も要る
				// （TestNewRequiresHTTPSPublicURLBeyondLoopback）。ここでは認証だけを見る。
				opts.PublicURL = "https://etoki.example"
			}

			srv, err := etoki.New(opts)
			if got := errors.Is(err, etoki.ErrExposedWithoutAuth); got != tc.want {
				t.Fatalf("New() = %v, refused = %t, want %t", err, got, tc.want)
			}
			if tc.want && srv != nil {
				t.Error("止めたのに Server を返している")
			}
			if !tc.want && err != nil {
				t.Fatalf("New() = %v, want nil", err)
			}
		})
	}
}

// 止めるときの案内にも、設定の仕方は配線から受け取ったものだけを載せる
// （ADR 0083）。名前を知っているのは配線だけなので、渡されていなければ名前を
// 出さない。
func TestNewRefusesExposureWithSetupHint(t *testing.T) {
	t.Parallel()

	cases := map[string]struct {
		hint string
		// want は案内に載っているべき文字列。空なら確かめない。
		want string
	}{
		"案内を渡した":    {hint: "hint-for-auth", want: "configure authentication (hint-for-auth)"},
		"案内を渡していない": {hint: ""},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, "0.0.0.0:8080")
			opts.SetupHints = etoki.SetupHints{Auth: tc.hint}

			_, err := etoki.New(opts)
			if !errors.Is(err, etoki.ErrExposedWithoutAuth) {
				t.Fatalf("New() = %v, want ErrExposedWithoutAuth", err)
			}

			msg := err.Error()
			// 何が起きる構成なのかと、打ち手を 2 つとも言う（認証を設定する、
			// ループバックに戻す）。片方が欠けると、残った打ち手しか選べない。
			for _, want := range []string{
				"0.0.0.0:8080", "every board",
				"configure authentication", "or bind to " + etoki.DefaultAddr,
			} {
				if !strings.Contains(msg, want) {
					t.Errorf("error = %q, want it to contain %q", msg, want)
				}
			}
			if tc.want != "" && !strings.Contains(msg, tc.want) {
				t.Errorf("error = %q, want it to contain %q", msg, tc.want)
			}
			if tc.want == "" && strings.Contains(msg, "ETOKI_") {
				t.Errorf("error = %q, names an environment variable", msg)
			}
		})
	}
}

// ループバック以外で待ち受けるなら、https の公開 URL を求める（#507）。
//
// etoki は TLS を自分で終えないので、外で https になるのは手前で終える構成だけ。
// そこで公開 URL が無いと、ログインの戻り先を http で組み、cookie に Secure が
// 付かない。**止まらないほうも固定する。** 常に止める実装でも「止まる」側だけ
// なら通る。
func TestNewRequiresHTTPSPublicURLBeyondLoopback(t *testing.T) {
	t.Parallel()

	cases := map[string]struct {
		addr      string
		publicURL string
		want      bool
	}{
		"外で公開 URL が無い":       {addr: "0.0.0.0:8080", want: true},
		"外で http の公開 URL":    {addr: "0.0.0.0:8080", publicURL: "http://etoki.example", want: true},
		"LAN でも http は通さない":  {addr: "192.168.1.10:8080", publicURL: "http://192.168.1.10:8080", want: true},
		"外で https の公開 URL":   {addr: "0.0.0.0:8080", publicURL: "https://etoki.example", want: false},
		"大文字の HTTPS も https": {addr: "0.0.0.0:8080", publicURL: "HTTPS://etoki.example", want: false},
		"ループバックなら無くてよい":      {addr: "127.0.0.1:8080", want: false},
		"ループバックなら http でよい":  {addr: "127.0.0.1:8080", publicURL: "http://127.0.0.1:5173", want: false},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, tc.addr)
			// 認証なしで外に開く構成は ErrExposedWithoutAuth が先に止める。
			// ここでは認証ありの構成で、公開 URL の判定だけを見る。
			opts.Auth = fakeAuthenticator(t)
			opts.PublicURL = tc.publicURL

			srv, err := etoki.New(opts)
			if got := errors.Is(err, etoki.ErrExposedWithoutPublicURL); got != tc.want {
				t.Fatalf("New() = %v, refused = %t, want %t", err, got, tc.want)
			}
			if tc.want && srv != nil {
				t.Error("止めたのに Server を返している")
			}
			if !tc.want && err != nil {
				t.Fatalf("New() = %v, want nil", err)
			}
		})
	}
}

// 止めるときの案内も、設定の仕方は配線から受け取ったものだけを載せる
// （ADR 0083）。何が起きる構成なのかと、打ち手を 2 つとも言う。
func TestNewRefusesMissingPublicURLWithSetupHint(t *testing.T) {
	t.Parallel()

	cases := map[string]struct {
		hint string
		// want は案内に載っているべき文字列。空なら確かめない。
		want string
	}{
		"案内を渡した":    {hint: "hint-for-public-url", want: "(hint-for-public-url)"},
		"案内を渡していない": {hint: ""},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, "0.0.0.0:8080")
			opts.Auth = fakeAuthenticator(t)
			opts.SetupHints = etoki.SetupHints{PublicURL: tc.hint}

			_, err := etoki.New(opts)
			if !errors.Is(err, etoki.ErrExposedWithoutPublicURL) {
				t.Fatalf("New() = %v, want ErrExposedWithoutPublicURL", err)
			}

			msg := err.Error()
			for _, want := range []string{
				"0.0.0.0:8080", "an http URL", "would not be Secure",
				"pass the https URL etoki is opened at", "or bind to " + etoki.DefaultAddr,
			} {
				if !strings.Contains(msg, want) {
					t.Errorf("error = %q, want it to contain %q", msg, want)
				}
			}
			if tc.want != "" && !strings.Contains(msg, tc.want) {
				t.Errorf("error = %q, want it to contain %q", msg, tc.want)
			}
			if tc.want == "" && strings.Contains(msg, "ETOKI_") {
				t.Errorf("error = %q, names an environment variable", msg)
			}
		})
	}
}

// 公開 URL と許すオリジンの書き損じは、起動の時点で止める（#507）。ループバック
// でも止める。以前は許すオリジンの書き損じを黙って捨て、全部 403 になってから
// 気づくことになっていた。**どちらの設定の誤りかを言う。**
func TestNewRejectsMalformedOrigins(t *testing.T) {
	t.Parallel()

	cases := map[string]struct {
		publicURL string
		allowed   []string
		want      string
	}{
		"スキームの無い許すオリジン":      {allowed: []string{"etoki-abc.run.app"}, want: "invalid allowed origin"},
		"パス付きの許すオリジン":        {allowed: []string{"https://ok.example", "https://etoki.example/app"}, want: "invalid allowed origin"},
		"パス付きの公開 URL":        {publicURL: "https://etoki.example/etoki", want: "invalid public url"},
		"前に空白のある公開 URL":      {publicURL: " https://etoki.example", want: "invalid public url"},
		"資格情報の付いた公開 URL":     {publicURL: "https://user:secret@etoki.example", want: "invalid public url"},
		"クエリの付いた許すオリジン":      {allowed: []string{"https://etoki.example?x=1"}, want: "invalid allowed origin"},
		"https でも http でもない": {publicURL: "ftp://etoki.example", want: "invalid public url"},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, "")
			opts.PublicURL = tc.publicURL
			opts.AllowedOrigins = tc.allowed

			srv, err := etoki.New(opts)
			if err == nil {
				t.Fatal("New() = nil, want an error")
			}
			if srv != nil {
				t.Error("止めたのに Server を返している")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Errorf("error = %q, want it to contain %q", err, tc.want)
			}
			if strings.Contains(err.Error(), "secret") {
				t.Errorf("error = %q, leaks the credentials", err)
			}
		})
	}
}

// 公開 URL のオリジンは、許すオリジンに書かなくても許す（#507）。揃えた公開
// URL が、ログインの戻り先にも届く。
//
// 書いたのは大文字・既定のポート・末尾の / つき。揃えずに渡す実装は、Host の
// 照合（etoki.example:443 のまま）で 403 になるか、戻り先が書いたままになる。
func TestNewAllowsPublicURLOriginWithoutAllowedOrigins(t *testing.T) {
	t.Parallel()

	opts := options(t, "0.0.0.0:8080")
	opts.Auth = fakeAuthenticator(t)
	opts.PublicURL = "HTTPS://Etoki.Example:443/"
	srv, err := etoki.New(opts)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	send := func(host, origin string) *httptest.ResponseRecorder {
		req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/auth/login", nil)
		req.Host = host
		req.Header.Set("Origin", origin)
		rec := httptest.NewRecorder()
		srv.Handler().ServeHTTP(rec, req)
		return rec
	}

	rec := send("etoki.example", "https://etoki.example")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d (%s)", rec.Code, http.StatusOK, rec.Body)
	}
	var got struct {
		AuthorizeURL string `json:"authorizeUrl"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body)
	}
	authorize, err := url.Parse(got.AuthorizeURL)
	if err != nil {
		t.Fatalf("parse %q: %v", got.AuthorizeURL, err)
	}
	if want := "https://etoki.example/api/auth/callback"; authorize.Query().Get("redirect_uri") != want {
		t.Errorf("redirect_uri = %q, want %q", authorize.Query().Get("redirect_uri"), want)
	}

	// 許したのは公開 URL のオリジンだけ。ほかのオリジンは開かない。
	if rec := send("etoki.example", "https://evil.example"); rec.Code != http.StatusForbidden {
		t.Errorf("別のオリジン: status = %d, want %d", rec.Code, http.StatusForbidden)
	}
}

// 案内は Options からルーターまで届く。httpapi 側のテストは Deps から先しか
// 見ないので、詰め替えで落とすとここでしか気づけない。
func TestNewPassesSetupHintsToRouter(t *testing.T) {
	t.Parallel()

	opts := options(t, "")
	opts.SetupHints = etoki.SetupHints{LLM: "hint-for-llm"}
	srv, err := etoki.New(opts)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost,
		"/api/boards/b/diagram-draft", strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	req.Host = "127.0.0.1:8080"
	rec := httptest.NewRecorder()
	srv.Handler().ServeHTTP(rec, req)

	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want %d (%s)", rec.Code, http.StatusServiceUnavailable, rec.Body)
	}
	if !strings.Contains(rec.Body.String(), "hint-for-llm") {
		t.Errorf("body = %s, want the LLM hint", rec.Body)
	}
}

// unusedGitHub は「GitHub を設定した」状態を作るためだけの GitHubClient。
//
// 中身は呼ばない（呼べば埋め込んだ nil で落ちる）。New が見るのは nil かどうか
// だけで、ここで確かめたいのはその分岐。
type unusedGitHub struct{ port.GitHubClient }

// 作成先を選ばずにボードを作れるのは、GitHub を組み立てていない構成だけ
// （ADR 0090）。GitHub のある構成で省けると、「ボードの作成にはリポジトリへの
// アクセス権が要る」（ADR 0017 の要件 1）が外れる。判定はユースケース層に
// あり、どちらに倒すかを決めるのは New なので、分岐はここでしか確かめられない。
func TestNew_CreatesBoardsWithoutTargetOnlyWithoutGitHub(t *testing.T) {
	t.Parallel()

	for name, tc := range map[string]struct {
		github port.GitHubClient
		want   int
	}{
		"GitHub なし": {github: nil, want: http.StatusCreated},
		"GitHub あり": {github: unusedGitHub{}, want: http.StatusBadRequest},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, "")
			opts.GitHub = tc.github
			srv, err := etoki.New(opts)
			if err != nil {
				t.Fatalf("New: %v", err)
			}

			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost,
				"/api/boards", strings.NewReader(`{"name":"設計会"}`))
			req.Header.Set("Content-Type", "application/json")
			req.Host = "127.0.0.1:8080"
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, req)

			if rec.Code != tc.want {
				t.Fatalf("status = %d, want %d (%s)", rec.Code, tc.want, rec.Body)
			}
		})
	}
}

// fakeAuthenticator は「認証を設定した」状態を作るための Authenticator。
//
// New が見るのは nil かどうかだけ。GitHub には繋がないが、ログインの開始
// （state を書いて認可画面の URL を返す）までは通せるよう、DB はマイグレーション
// しておく（TestNewAllowsPublicURLOriginWithoutAllowedOrigins）。
func fakeAuthenticator(t *testing.T) *etoki.Authenticator {
	t.Helper()

	provider, err := githubauth.New(githubauth.Config{
		ClientID: "id", ClientSecret: "secret", AllowedUserID: "583231",
	})
	if err != nil {
		t.Fatalf("githubauth.New: %v", err)
	}

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "auth.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	auth, err := etoki.NewAuthenticator(provider, sqlite.NewSessionRepository(db),
		provider.AllowedSubject())
	if err != nil {
		t.Fatalf("NewAuthenticator: %v", err)
	}
	return auth
}

// 通す相手を決めずに組み立てると、誰もログインできないまま起動する（#492）。
// 設定の書き忘れとして組み立ての時点で落とす。
func TestNewAuthenticator_RequiresAllowedSubject(t *testing.T) {
	t.Parallel()

	provider, err := githubauth.New(githubauth.Config{
		ClientID: "id", ClientSecret: "secret", AllowedUserID: "583231",
	})
	if err != nil {
		t.Fatalf("githubauth.New: %v", err)
	}
	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "auth.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if auth, err := etoki.NewAuthenticator(provider, sqlite.NewSessionRepository(db), ""); err == nil {
		t.Fatalf("NewAuthenticator(\"\") = %v, want error", auth)
	}
}

// 認証ありの構成で `/mcp` を開くのは、許可の保存先を渡したときだけ（ADR 0076）。
// 渡さなければこれまでどおり 503（ADR 0071）。渡せば、トークンを求める 401 に
// なり、MCP のクライアントは認可の流れを始められる。
func TestNew_OpensMCPWithOAuthGrants(t *testing.T) {
	t.Parallel()

	for name, tc := range map[string]struct {
		withGrants bool
		want       int
	}{
		"保存先なし": {withGrants: false, want: http.StatusServiceUnavailable},
		"保存先あり": {withGrants: true, want: http.StatusUnauthorized},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			opts := options(t, "")
			opts.Auth = fakeAuthenticator(t)
			if tc.withGrants {
				db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "grants.db"))
				if err != nil {
					t.Fatalf("Open: %v", err)
				}
				t.Cleanup(func() { _ = db.Close() })
				opts.OAuthGrants = sqlite.NewOAuthGrantRepository(db)
			}
			srv, err := etoki.New(opts)
			if err != nil {
				t.Fatalf("New: %v", err)
			}

			req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/mcp",
				strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
			req.Host = "127.0.0.1:8080"
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Accept", "application/json, text/event-stream")
			rec := httptest.NewRecorder()
			srv.Handler().ServeHTTP(rec, req)

			if rec.Code != tc.want {
				t.Errorf("status = %d, want %d (%s)", rec.Code, tc.want, rec.Body)
			}
		})
	}
}
