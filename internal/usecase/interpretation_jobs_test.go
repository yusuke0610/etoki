package usecase_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// gatedLLM は release が閉じるか ctx が終わるまで応答を返さない LLMClient。
//
// 「解釈が走っている最中」を作るために使う。fakeLLM は即座に返すので、走っている
// 間の振る舞いを確かめられない。
type gatedLLM struct {
	text    string
	err     error
	release chan struct{}

	mu       sync.Mutex
	calls    int
	requests []port.VisionRequest
	started  chan struct{}
	ctxEnded chan struct{}
}

func newGatedLLM(text string) *gatedLLM {
	return &gatedLLM{
		text:     text,
		release:  make(chan struct{}),
		started:  make(chan struct{}, 8),
		ctxEnded: make(chan struct{}, 8),
	}
}

func (g *gatedLLM) Complete(ctx context.Context, req port.VisionRequest) (port.VisionResponse, error) {
	g.mu.Lock()
	g.calls++
	g.requests = append(g.requests, req)
	g.mu.Unlock()
	g.started <- struct{}{}

	select {
	case <-g.release:
	case <-ctx.Done():
		g.ctxEnded <- struct{}{}
		return port.VisionResponse{}, ctx.Err()
	}
	if g.err != nil {
		return port.VisionResponse{}, g.err
	}
	return port.VisionResponse{Text: g.text}, nil
}

// requestTexts は受け取ったメッセージの本文を返す。
func (g *gatedLLM) requestTexts() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	texts := make([]string, 0, len(g.requests))
	for _, r := range g.requests {
		texts = append(texts, r.Text)
	}
	return texts
}

func (g *gatedLLM) callCount() int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.calls
}

// newJobs はジョブを作る。
func newJobs(
	t *testing.T, llm port.LLMClient, opts ...usecase.JobsOption,
) (*usecase.InterpretationJobs, *fakeBoards) {
	t.Helper()

	boards := &fakeBoards{board: newBoard(interpretScene)}
	svc := usecase.NewInterpretationService(
		boards, &fakeMappings{}, llm, newLimiter(), usecase.WithMaxAttempts(1))
	return usecase.NewInterpretationJobs(svc, opts...), boards
}

// waitDone はジョブが走り終わるのを待って返す。get は Get を 1 回呼ぶ。
//
// **Get を通して待つ。** 結果はジョブの goroutine が書くので、鍵を握って読む Get を
// 挟まないと、フェイクに積まれた呼び出しやログを読むテストが競合する。
func waitDone[In, R any](
	t *testing.T, get func() (usecase.Job[In, R], error),
) usecase.Job[In, R] {
	t.Helper()

	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		job, err := get()
		if err != nil {
			t.Fatalf("Get() = %v", err)
		}
		if job.Status != usecase.JobRunning {
			return job
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatal("ジョブが終わらない")
	return usecase.Job[In, R]{}
}

// waitJob はジョブが走り終わるのを待って返す。
func waitJob(
	t *testing.T, jobs *usecase.InterpretationJobs, ctx context.Context, id string,
) usecase.InterpretationJob {
	t.Helper()

	return waitDone(t, func() (usecase.InterpretationJob, error) {
		return jobs.Get(ctx, "board-1", id)
	})
}

// interpret は解釈を本番と同じ経路（InterpretationJobs）で走らせ、終わるまで待つ。
//
// 始める時点で弾かれたものはそのエラーを、走って失敗したものはジョブの Err を返す。
// 解釈そのものの振る舞い（出力の検証、再送、プロンプト）を確かめるテストが使う。
// **リクエストの中で待つ口は本番に無い**（ADR 0085）ので、テストにも持たない。
func interpret(
	t *testing.T, svc *usecase.InterpretationService, ctx context.Context,
	boardID, annotationID string, images []port.Image,
) (usecase.InterpretationResult, error) {
	t.Helper()

	jobs := usecase.NewInterpretationJobs(svc)
	job, err := jobs.Start(ctx, boardID, annotationID, images)
	if err != nil {
		return usecase.InterpretationResult{}, err
	}

	job = waitDone(t, func() (usecase.InterpretationJob, error) {
		return jobs.Get(ctx, boardID, job.ID)
	})
	if job.Status == usecase.JobFailed {
		return usecase.InterpretationResult{}, job.Err
	}
	return *job.Result, nil
}

func TestJobs_StartReturnsWithoutWaitingForLLM(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, _ := newJobs(t, llm)
	ctx := t.Context()

	job, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	if job.ID == "" || job.Status != usecase.JobRunning {
		t.Fatalf("job = %+v, want running with ID", job)
	}

	close(llm.release)
	done := waitJob(t, jobs, ctx, job.ID)
	if done.Status != usecase.JobSucceeded || done.Result == nil {
		t.Fatalf("done = %+v, want succeeded with result", done)
	}
	if len(done.Result.Interpretation.Items) != 2 {
		t.Errorf("len(Items) = %d, want 2", len(done.Result.Interpretation.Items))
	}
	if done.Result.ContentHash != currentContentHash(t) {
		t.Errorf("ContentHash = %q, want %q", done.Result.ContentHash, currentContentHash(t))
	}
}

// 画面を離れる（リクエストの ctx が終わる）ことで、解釈が止まってはならない。#307 の本題。
func TestJobs_KeepsRunningAfterRequestContextEnds(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, _ := newJobs(t, llm)

	reqCtx, cancelReq := context.WithCancel(t.Context())
	job, err := jobs.Start(reqCtx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	<-llm.started
	cancelReq()

	select {
	case <-llm.ctxEnded:
		t.Fatal("リクエストの ctx が終わった時点で LLM の呼び出しが止まった")
	case <-time.After(50 * time.Millisecond):
	}

	close(llm.release)
	done := waitJob(t, jobs, t.Context(), job.ID)
	if done.Status != usecase.JobSucceeded {
		t.Errorf("Status = %q, want succeeded", done.Status)
	}
}

func TestJobs_StartAgainWhileRunningReturnsSameJob(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, _ := newJobs(t, llm)
	ctx := t.Context()

	first, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	second, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("2 回目の Start() = %v, want 同じジョブ", err)
	}
	if second.ID != first.ID {
		t.Errorf("2 回目の ID = %q, want %q", second.ID, first.ID)
	}

	close(llm.release)
	waitJob(t, jobs, ctx, first.ID)
	if n := llm.callCount(); n != 1 {
		t.Errorf("LLM 呼び出し回数 = %d, want 1（二度課金しない）", n)
	}
}

func TestJobs_StartAfterFinishedMakesNewJob(t *testing.T) {
	t.Parallel()

	llm := &fakeLLM{responses: []string{validLLMOutput}}
	jobs, _ := newJobs(t, llm)
	ctx := t.Context()

	first, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	waitJob(t, jobs, ctx, first.ID)

	second, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	if second.ID == first.ID {
		t.Error("終わったジョブを実行中として返した")
	}
}

func TestJobs_OtherAnnotationHitsConcurrencyLimit(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, boards := newJobs(t, llm)
	boards.board.Scene = `{"type":"excalidraw","elements":[
		{"id":"annot-1","type":"frame","customData":{"etoki":{"granularity":""}}},
		{"id":"annot-2","type":"frame","customData":{"etoki":{"granularity":""}}}]}`
	ctx := t.Context()

	if _, err := jobs.Start(ctx, "board-1", "annot-1", nil); err != nil {
		t.Fatalf("Start() = %v", err)
	}
	_, err := jobs.Start(ctx, "board-1", "annot-2", nil)
	if !errors.Is(err, usecase.ErrConcurrencyLimited) {
		t.Errorf("別の注釈の Start() = %v, want ErrConcurrencyLimited", err)
	}
	close(llm.release)
}

func TestJobs_RejectsBeforeCreatingJob(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		boardID    string
		annotation string
		want       error
	}{
		{"no board", "nope", "annot-1", usecase.ErrBoardNotFound},
		{"no annotation", "board-1", "nope", usecase.ErrAnnotationNotFound},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			// 回数の枠を 1 にする。無制限のままだと、弾いた Start が枠を食っても
			// 最後の Start が通ってしまう。
			llm := &fakeLLM{responses: []string{validLLMOutput}}
			jobs := usecase.NewInterpretationJobs(usecase.NewInterpretationService(
				&fakeBoards{board: newBoard(interpretScene)}, &fakeMappings{}, llm,
				usecase.NewLLMLimiter(usecase.LLMLimits{RateLimit: 1}), usecase.WithMaxAttempts(1)))
			ctx := t.Context()

			if _, err := jobs.Start(ctx, tt.boardID, tt.annotation, nil); !errors.Is(err, tt.want) {
				t.Errorf("Start() = %v, want %v", err, tt.want)
			}
			if len(llm.requests) != 0 {
				t.Error("弾く入力で LLM を呼んだ")
			}
			list, err := jobs.List(ctx, "board-1")
			if err != nil || len(list) != 0 {
				t.Errorf("List() = %v, %v, want 空", list, err)
			}
			// 弾いた入力は枠を食わない（TestJobs_RejectedStartDoesNotConsumeRate と同じ）。
			if _, err := jobs.Start(ctx, "board-1", "annot-1", nil); err != nil {
				t.Errorf("弾いた後の Start() = %v, want 始められる", err)
			}
		})
	}
}

func TestJobs_FailureKeepsReasonKind(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		llm  port.LLMClient
		want error
	}{
		{"transport", &fakeLLM{err: errors.New("connection refused")}, usecase.ErrLLMUnavailable},
		{"schema", &fakeLLM{responses: []string{invalidLLMOutput}}, usecase.ErrInterpretationFailed},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			jobs, _ := newJobs(t, tt.llm)
			ctx := t.Context()

			job, err := jobs.Start(ctx, "board-1", "annot-1", nil)
			if err != nil {
				t.Fatalf("Start() = %v", err)
			}
			done := waitJob(t, jobs, ctx, job.ID)
			if done.Status != usecase.JobFailed || !errors.Is(done.Err, tt.want) {
				t.Errorf("done = %+v, want failed with %v", done, tt.want)
			}
			if done.Result != nil {
				t.Error("失敗したジョブに Result が入っている")
			}
		})
	}
}

// ジョブの失敗はリクエストに結びつかないので、HTTP 層の記録を通らない。
// 原因ごとに分けた sentinel（ADR 0087）も、ジョブの側で呼び出しの失敗として残す。
// 記録の側に足し忘れると、その原因だけ記録から消える。
func TestJobs_LogsEveryLLMCallFailure(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		llm  port.LLMClient
	}{
		{"cause unknown", &fakeLLM{err: errors.New("connection refused")}},
		{"truncated", &fakeLLM{err: fmt.Errorf("stop: %w", port.ErrLLMTruncated)}},
		{"refused", &fakeLLM{err: fmt.Errorf("stop: %w", port.ErrLLMRefused)}},
		{"overloaded", &fakeLLM{err: fmt.Errorf("529: %w", port.ErrLLMOverloaded)}},
		// 1 回の上限（下の 30ms）まで応えない。
		{"timed out", &causeLLM{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			buf, logger := captureLogs()
			svc := usecase.NewInterpretationService(
				&fakeBoards{board: newBoard(interpretScene)}, &fakeMappings{},
				tt.llm, newLimiter(),
				usecase.WithMaxAttempts(1), usecase.WithCallTimeout(30*time.Millisecond),
				usecase.WithLogger(logger))
			jobs := usecase.NewInterpretationJobs(svc)
			ctx := t.Context()

			job, err := jobs.Start(ctx, "board-1", "annot-1", nil)
			if err != nil {
				t.Fatalf("Start() = %v", err)
			}
			// 記録は結果を書くのと同じロックの中で残すので、終わったと読めた時点で
			// 書き終わっている。
			waitJob(t, jobs, ctx, job.ID)

			if got := buf.String(); !strings.Contains(got, `level=ERROR msg="llm call failed"`) {
				t.Errorf("log = %q, want llm call failed", got)
			}
		})
	}
}

func TestJobs_GetDoesNotConsume(t *testing.T) {
	t.Parallel()

	jobs, _ := newJobs(t, &fakeLLM{responses: []string{validLLMOutput}})
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	waitJob(t, jobs, ctx, job.ID)

	for range 2 {
		got, err := jobs.Get(ctx, "board-1", job.ID)
		if err != nil || got.Result == nil {
			t.Fatalf("Get() = %+v, %v, 何度読んでも結果が取れる", got, err)
		}
	}
}

func TestJobs_ExpiresFinishedJobsAfterRetention(t *testing.T) {
	t.Parallel()

	var mu sync.Mutex
	now := time.Date(2026, 10, 19, 9, 0, 0, 0, time.UTC)
	clock := func() time.Time {
		mu.Lock()
		defer mu.Unlock()
		return now
	}
	jobs, _ := newJobs(t, &fakeLLM{responses: []string{validLLMOutput}},
		usecase.WithJobClock(clock), usecase.WithJobRetention(time.Hour))
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	waitJob(t, jobs, ctx, job.ID)

	mu.Lock()
	now = now.Add(59 * time.Minute)
	mu.Unlock()
	if _, err := jobs.Get(ctx, "board-1", job.ID); err != nil {
		t.Fatalf("59 分後の Get() = %v, want 取れる", err)
	}

	mu.Lock()
	now = now.Add(2 * time.Minute)
	mu.Unlock()
	if _, err := jobs.Get(ctx, "board-1", job.ID); !errors.Is(err, usecase.ErrJobNotFound) {
		t.Errorf("61 分後の Get() = %v, want ErrJobNotFound", err)
	}
}

func TestJobs_RunningJobIsNotExpired(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	now := time.Date(2026, 10, 19, 9, 0, 0, 0, time.UTC)
	var mu sync.Mutex
	jobs, _ := newJobs(t, llm,
		usecase.WithJobClock(func() time.Time { mu.Lock(); defer mu.Unlock(); return now }),
		usecase.WithJobRetention(time.Hour))
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	mu.Lock()
	now = now.Add(3 * time.Hour)
	mu.Unlock()

	if _, err := jobs.Get(ctx, "board-1", job.ID); err != nil {
		t.Errorf("走っているジョブの Get() = %v, want 取れる", err)
	}
	close(llm.release)
}

func TestJobs_ListIsScopedToBoard(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, _ := newJobs(t, llm)
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)

	list, err := jobs.List(ctx, "board-1")
	if err != nil || len(list) != 1 || list[0].ID != job.ID || list[0].Input.AnnotationID != "annot-1" {
		t.Fatalf("List() = %+v, %v, want 1 件", list, err)
	}
	if list[0].Status != usecase.JobRunning {
		t.Errorf("Status = %q, want running", list[0].Status)
	}

	// 同じ ID でも別のボードの URL からは引けない。
	if _, err := jobs.Get(ctx, "board-2", job.ID); !errors.Is(err, usecase.ErrBoardNotFound) {
		t.Errorf("別ボードの Get() = %v, want ErrBoardNotFound", err)
	}
	close(llm.release)
}

// 開けるボードが 2 枚あっても、一覧に出るのはそのボードのジョブだけ。利用者で
// 絞らなくなった（ADR 0124）ので、分けているのはボードだけになる。上の
// テストの別ボードは引き当てられずに 404 で返るので、一覧の絞りまで届かない。
func TestJobs_ListDoesNotMixBoards(t *testing.T) {
	t.Parallel()

	first, second := *newBoard(interpretScene), *newBoard(interpretScene)
	second.ID = "board-2"
	llm := newGatedLLM(validLLMOutput)
	svc := usecase.NewInterpretationService(
		shelf(first, second), &fakeMappings{}, llm, newLimiter(), usecase.WithMaxAttempts(1))
	jobs := usecase.NewInterpretationJobs(svc)
	ctx := t.Context()

	if _, err := jobs.Start(ctx, "board-1", "annot-1", nil); err != nil {
		t.Fatalf("Start() = %v", err)
	}

	list, err := jobs.List(ctx, "board-2")
	if err != nil {
		t.Fatalf("List(board-2) = %v", err)
	}
	if len(list) != 0 {
		t.Errorf("List(board-2) = %+v, want 空（board-1 のジョブが混ざっている）", list)
	}
	close(llm.release)
}

func TestJobs_ListOmitsResult(t *testing.T) {
	t.Parallel()

	jobs, _ := newJobs(t, &fakeLLM{responses: []string{validLLMOutput}})
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	waitJob(t, jobs, ctx, job.ID)

	list, _ := jobs.List(ctx, "board-1")
	if len(list) != 1 || list[0].Status != usecase.JobSucceeded || list[0].Result != nil {
		t.Errorf("List() = %+v, want 成功・結果なし", list)
	}
}

func TestJobs_DiscardRunningCancelsAndFreesSlot(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, _ := newJobs(t, llm)
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	<-llm.started

	if err := jobs.Discard(ctx, "board-1", job.ID); err != nil {
		t.Fatalf("Discard() = %v", err)
	}
	select {
	case <-llm.ctxEnded:
	case <-time.After(5 * time.Second):
		t.Fatal("取り消しても LLM の呼び出しの ctx が終わらない")
	}
	if _, err := jobs.Get(ctx, "board-1", job.ID); !errors.Is(err, usecase.ErrJobNotFound) {
		t.Errorf("取り消した後の Get() = %v, want ErrJobNotFound", err)
	}

	// 枠が戻って、また始められる。
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, err := jobs.Start(ctx, "board-1", "annot-1", nil)
		if err == nil {
			break
		}
		if !errors.Is(err, usecase.ErrConcurrencyLimited) || time.Now().After(deadline) {
			t.Fatalf("取り消した後の Start() = %v, want 枠が戻る", err)
		}
		time.Sleep(2 * time.Millisecond)
	}
	close(llm.release)
}

func TestJobs_DiscardFinishedDropsResult(t *testing.T) {
	t.Parallel()

	jobs, _ := newJobs(t, &fakeLLM{responses: []string{validLLMOutput}})
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	waitJob(t, jobs, ctx, job.ID)

	if err := jobs.Discard(ctx, "board-1", job.ID); err != nil {
		t.Fatalf("Discard() = %v", err)
	}
	if err := jobs.Discard(ctx, "board-1", job.ID); !errors.Is(err, usecase.ErrJobNotFound) {
		t.Errorf("2 回目の Discard() = %v, want ErrJobNotFound", err)
	}
}

// ジョブの上限は、1 回の上限とは別に掛かる。応えない LLM に枠を握らせ続けない
// ための歯止め（ADR 0085）で、ふつうは 1 回の上限が先に切る（ADR 0104）ので、
// ここではジョブの上限だけを縮めて確かめる。
func TestJobs_TimeoutEndsStuckCall(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, _ := newJobs(t, llm, usecase.WithJobTimeout(30*time.Millisecond))
	ctx := t.Context()

	job, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	done := waitJob(t, jobs, ctx, job.ID)
	if done.Status != usecase.JobFailed {
		t.Errorf("Status = %q, want failed（応えない LLM に枠を握らせ続けない）", done.Status)
	}
	if !errors.Is(done.Err, context.DeadlineExceeded) {
		t.Errorf("Err = %v, want to reach context.DeadlineExceeded", done.Err)
	}
}

func TestJobs_FreesSlotWhenFinished(t *testing.T) {
	t.Parallel()

	llm := &fakeLLM{responses: []string{validLLMOutput}}
	jobs, _ := newJobs(t, llm)
	ctx := t.Context()

	first, _ := jobs.Start(ctx, "board-1", "annot-1", nil)
	waitJob(t, jobs, ctx, first.ID)

	// 終わった直後に別のジョブを始められる（枠の解放は結果の書き込みより後なので
	// 少しだけ待つ）。
	deadline := time.Now().Add(5 * time.Second)
	for {
		_, err := jobs.Start(ctx, "board-1", "annot-1", nil)
		if err == nil {
			return
		}
		if !errors.Is(err, usecase.ErrConcurrencyLimited) || time.Now().After(deadline) {
			t.Fatalf("Start() = %v, want 枠が戻る", err)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

type panicLLM struct{}

func (panicLLM) Complete(context.Context, port.VisionRequest) (port.VisionResponse, error) {
	panic("adapter bug")
}

func TestJobs_PanicInLLMFailsTheJobAndFreesSlot(t *testing.T) {
	t.Parallel()

	jobs, _ := newJobs(t, panicLLM{})
	ctx := t.Context()

	job, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	done := waitJob(t, jobs, ctx, job.ID)
	if done.Status != usecase.JobFailed {
		t.Errorf("Status = %q, want failed（プロセスを落とさず、このジョブの失敗にする）", done.Status)
	}
}

// 走っている最中に保存で解釈の入力が変わったら、そのジョブを返さない（ADR 0085）。
//
// **前のジョブを捨てずに始め直す。** 捨ててからだと、鍵が注釈 ID だけでも新しい
// ジョブになって通る。枠は 1 つなので、返さなければ 429 に当たり、返すと err は
// nil になる。
func TestJobs_StartWhileRunningComparesSavedInput(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name     string
		from, to string
		sameJob  bool
	}{
		{name: "子のテキストを変えた", from: "返金導線が無い", to: "返金導線を足す"},
		// 名前はハッシュから外れたが（ADR 0079、#303）、解釈の入力には残っている。
		{name: "囲みの名前を変えた", from: `"name":"決済まわり"`, to: `"name":"決済の整理"`},
		{name: "粒度を変えた", from: `"granularity":""`, to: `"granularity":"epic"`},
		// 解釈に渡すのは折り返す前の文字。折り返したあとの文字が同じでも、
		// 渡すものが違えば別の入力。
		{
			name: "折り返す前の文字だけ変えた",
			from: `"text":"返金導線が無い",`,
			to:   `"text":"返金導線が無い","originalText":"返金導線がない",`,
		},
		// 折り返したあとの文字は、プロンプトにも作成が照合する content_hash にも
		// 入らない（ADR 0129）。箱の幅を変えただけの保存は同じ入力。
		{
			name:    "折り返したあとの文字だけ変えた",
			from:    `"text":"返金導線が無い",`,
			to:      `"text":"返金導線が\n無い","originalText":"返金導線が無い",`,
			sameJob: true,
		},
		// どこにもつないでいない線は、テキストにもつながりにも出ない。画像は鍵に
		// 入れないので、同じ入力として扱う。
		{
			name:    "線だけ足した",
			from:    `{"id":"t9"`,
			to:      `{"id":"a1","type":"arrow","frameId":"annot-1"},{"id":"t9"`,
			sameJob: true,
		},
		// つないだ矢印は解釈の入力に載る（ADR 0096）。テキストが同じでも別の入力。
		{
			name: "矢印をつないだ",
			from: `{"id":"t9"`,
			to: `{"id":"a1","type":"arrow","frameId":"annot-1",` +
				`"startBinding":{"elementId":"t1"},"endBinding":{"elementId":"t2"}},{"id":"t9"`,
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			llm := newGatedLLM(validLLMOutput)
			jobs, boards := newJobs(t, llm)
			ctx := t.Context()

			first, err := jobs.Start(ctx, "board-1", "annot-1", nil)
			if err != nil {
				t.Fatalf("Start() = %v", err)
			}
			// 画面が保存のあとに比べる 2 つ（ADR 0123）。ジョブが読んだ値と、
			// 注釈の状態に出る値は、同じ保存済みシーンなら等しい。
			if got := stateInput(t, ctx, boards); first.Input.InterpretationInput == "" ||
				got != first.Input.InterpretationInput {
				t.Fatalf("状態の interpretationInput = %q, ジョブ = %q, want 等しい（空でない）",
					got, first.Input.InterpretationInput)
			}

			changed := strings.Replace(interpretScene, tt.from, tt.to, 1)
			if changed == interpretScene {
				t.Fatalf("シーンが変わっていない（%q が無い）", tt.from)
			}
			boards.board.Scene = changed

			// 鍵が同じ入力と読むものは、保存のあとも解釈を残す。違うと読むものは捨てる。
			if got := stateInput(t, ctx, boards); (got == first.Input.InterpretationInput) != tt.sameJob {
				t.Errorf("保存後の interpretationInput の一致 = %v, want %v",
					got == first.Input.InterpretationInput, tt.sameJob)
			}

			second, err := jobs.Start(ctx, "board-1", "annot-1", nil)
			if tt.sameJob {
				if err != nil || second.ID != first.ID {
					t.Errorf("Start() = (%q, %v), want 同じジョブ %q", second.ID, err, first.ID)
				}
			} else if !errors.Is(err, usecase.ErrConcurrencyLimited) {
				t.Errorf("Start() = (%q, %v), want ErrConcurrencyLimited（古い入力のジョブを返さない）",
					second.ID, err)
			}

			close(llm.release)
			waitJob(t, jobs, ctx, first.ID)
		})
	}
}

// ボードの背景はジョブの鍵には入るが（ADR 0093）、解釈の入力の要約には入れない。
// 背景はシーンの保存で変わらず、書き換えても引いた解釈は捨てない（ADR 0123）。
func TestJobs_InterpretationInputLeavesOutPremise(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, boards := newJobs(t, llm)
	ctx := t.Context()

	first, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	boards.board.Premise = "Go と React で作る社内ツール"

	// 背景が変われば鍵は変わる。走っている古い背景のジョブは返らない。
	second, err := jobs.Start(ctx, "board-1", "annot-1", nil)
	if !errors.Is(err, usecase.ErrConcurrencyLimited) {
		t.Fatalf("Start() = (%q, %v), want ErrConcurrencyLimited（背景が違うジョブを返さない）",
			second.ID, err)
	}
	if got := stateInput(t, ctx, boards); got != first.Input.InterpretationInput {
		t.Errorf("背景を変えたあとの interpretationInput = %q, want %q（背景は入れない）",
			got, first.Input.InterpretationInput)
	}

	close(llm.release)
	waitJob(t, jobs, ctx, first.ID)
}

// stateInput は注釈の状態の一覧から annot-1 の interpretationInput を引く。
func stateInput(t *testing.T, ctx context.Context, boards *fakeBoards) string {
	t.Helper()

	states, _, err := usecase.NewAnnotationService(boards, &fakeMappings{}).ListStates(ctx, "board-1")
	if err != nil {
		t.Fatalf("ListStates() = %v", err)
	}
	for _, s := range states {
		if s.Annotation.ID == "annot-1" {
			return s.InterpretationInput
		}
	}
	t.Fatalf("annot-1 が状態の一覧に無い")
	return ""
}

// finishJob は annot の解釈を 1 回走らせて、終わったジョブを返す。
func finishJob(
	t *testing.T, jobs *usecase.InterpretationJobs, annot string, images ...port.Image,
) usecase.InterpretationJob {
	t.Helper()

	job, err := jobs.Start(t.Context(), "board-1", annot, images)
	if err != nil {
		t.Fatalf("Start(%s) = %v", annot, err)
	}
	return waitJob(t, jobs, t.Context(), job.ID)
}

// jobIDs は一覧に残っているジョブの ID を集める。
func jobIDs(t *testing.T, jobs *usecase.InterpretationJobs) map[string]bool {
	t.Helper()

	list, err := jobs.List(t.Context(), "board-1")
	if err != nil {
		t.Fatalf("List() = %v", err)
	}
	ids := make(map[string]bool, len(list))
	for _, job := range list {
		ids[job.ID] = true
	}
	return ids
}

// 受け取ったあとも残す（ADR 0148）ので、数で絞らないと引き直すたびに溜まる。
// **時計を止めて見る。** 時刻だけで順を決めると、同じ時刻に終わったジョブの
// どれが消えるかが決まらない。
func TestJobs_KeepsLatestFinishedJobsPerAnnotation(t *testing.T) {
	t.Parallel()

	boards := &fakeBoards{board: newBoard(`{"type":"excalidraw","elements":[
		{"id":"annot-1","type":"frame","customData":{"etoki":{"granularity":""}}},
		{"id":"annot-2","type":"frame","customData":{"etoki":{"granularity":""}}}]}`)}
	svc := usecase.NewInterpretationService(boards, &fakeMappings{},
		&fakeLLM{responses: []string{validLLMOutput}}, newLimiter(), usecase.WithMaxAttempts(1))
	now := time.Date(2026, 12, 24, 9, 0, 0, 0, time.UTC)
	jobs := usecase.NewInterpretationJobs(svc, usecase.WithJobClock(func() time.Time { return now }))

	other := finishJob(t, jobs, "annot-2")
	var ids []string
	for range usecase.MaxFinishedJobs {
		ids = append(ids, finishJob(t, jobs, "annot-1").ID)
	}

	// ちょうど上限までは 1 件も捨てない。
	kept := jobIDs(t, jobs)
	for i, id := range ids {
		if !kept[id] {
			t.Fatalf("上限ちょうどで %d 件目が消えた", i+1)
		}
	}

	ids = append(ids, finishJob(t, jobs, "annot-1").ID)
	kept = jobIDs(t, jobs)
	if kept[ids[0]] {
		t.Error("上限を超えても、いちばん古い結果が残っている")
	}
	for i, id := range ids[1:] {
		if !kept[id] {
			t.Errorf("新しいほうの %d 件目が消えた", i+2)
		}
	}
	// 別の絵の結果は数に入れない。古くても残る。
	if !kept[other.ID] {
		t.Error("別の絵の結果まで捨てている")
	}
}

// 注釈の ID はボードをまたぐと一意ではない（取り込んだシーンが同じ ID を持つ）。
func TestJobs_KeepsFinishedJobsPerBoard(t *testing.T) {
	t.Parallel()

	first, second := *newBoard(interpretScene), *newBoard(interpretScene)
	second.ID = "board-2"
	svc := usecase.NewInterpretationService(shelf(first, second), &fakeMappings{},
		&fakeLLM{responses: []string{validLLMOutput}}, newLimiter(), usecase.WithMaxAttempts(1))
	jobs := usecase.NewInterpretationJobs(svc)

	kept := finishJob(t, jobs, "annot-1")
	for range usecase.MaxFinishedJobs {
		job, err := jobs.Start(t.Context(), "board-2", "annot-1", nil)
		if err != nil {
			t.Fatalf("Start(board-2) = %v", err)
		}
		waitDone(t, func() (usecase.InterpretationJob, error) {
			return jobs.Get(t.Context(), "board-2", job.ID)
		})
	}

	if !jobIDs(t, jobs)[kept.ID] {
		t.Error("別のボードの結果に押し出されて消えた")
	}
}

// 失敗は数えない。失敗が続いただけで、払って得た結果が押し出される。
//
// **最後にもう一度成功させる。** 数えて落とすのは成功したときなので、失敗だけを
// 続けても、失敗まで数える実装が通る。
func TestJobs_FailuresDoNotPushOutResults(t *testing.T) {
	t.Parallel()

	responses := []string{validLLMOutput}
	for range usecase.MaxFinishedJobs {
		responses = append(responses, "壊れた出力")
	}
	responses = append(responses, validLLMOutput)
	jobs, _ := newJobs(t, &fakeLLM{responses: responses})

	first := finishJob(t, jobs, "annot-1")
	if first.Status != usecase.JobSucceeded {
		t.Fatalf("1 回目 = %q, want succeeded", first.Status)
	}
	for range usecase.MaxFinishedJobs {
		if job := finishJob(t, jobs, "annot-1"); job.Status != usecase.JobFailed {
			t.Fatalf("2 回目以降 = %q, want failed", job.Status)
		}
	}
	if last := finishJob(t, jobs, "annot-1"); last.Status != usecase.JobSucceeded {
		t.Fatalf("最後 = %q, want succeeded", last.Status)
	}

	if !jobIDs(t, jobs)[first.ID] {
		t.Error("失敗に押し出されて、成功した結果が消えた")
	}
}

// 保存で絵が変わったか、解釈のあとに run が増えた結果は、作成に使えない。画面は
// 開き直したときに戻さない（ADR 0148）。
func TestJobs_MarksOutdatedResults(t *testing.T) {
	t.Parallel()

	run := func(boardID, annotationID string) port.SyncRun {
		return port.SyncRun{BoardID: boardID, AnnotationID: annotationID}
	}
	tests := []struct {
		name string
		// before は解釈の前から在る run。
		before []port.SyncRun
		// change は解釈が終わったあとに起きること。
		change func(t *testing.T, boards *fakeBoards, mappings *fakeMappings)
		want   bool
	}{
		{name: "何も変わっていない"},
		{name: "前から run があり、増えていない", before: []port.SyncRun{run("board-1", "annot-1")}},
		{
			name: "保存で文字が変わった",
			change: func(_ *testing.T, boards *fakeBoards, _ *fakeMappings) {
				boards.board.Scene = strings.Replace(interpretScene, "返金導線が無い", "返金導線を足す", 1)
			},
			want: true,
		},
		{
			name: "保存で注釈が消えた",
			change: func(_ *testing.T, boards *fakeBoards, _ *fakeMappings) {
				boards.board.Scene = `{"elements":[]}`
			},
			want: true,
		},
		{
			name: "背景だけを書き換えた。シーンは変わっていない",
			change: func(_ *testing.T, boards *fakeBoards, _ *fakeMappings) {
				boards.board.Premise = "Go と React で作る社内ツール"
			},
		},
		{
			name: "一度も作っていなかった絵から作った",
			change: func(t *testing.T, _ *fakeBoards, mappings *fakeMappings) {
				recordRun(t, mappings, run("board-1", "annot-1"))
			},
			want: true,
		},
		{
			name:   "前に作った絵から、解釈のあとにまた作った",
			before: []port.SyncRun{run("board-1", "annot-1")},
			change: func(t *testing.T, _ *fakeBoards, mappings *fakeMappings) {
				recordRun(t, mappings, run("board-1", "annot-1"))
			},
			want: true,
		},
		{
			name: "作ったのは別の絵と別のボード",
			change: func(t *testing.T, _ *fakeBoards, mappings *fakeMappings) {
				recordRun(t, mappings, run("board-1", "annot-2"))
				recordRun(t, mappings, run("board-2", "annot-1"))
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			boards := &fakeBoards{board: newBoard(interpretScene)}
			mappings := &fakeMappings{}
			for _, r := range tt.before {
				recordRun(t, mappings, r)
			}
			svc := usecase.NewInterpretationService(boards, mappings,
				&fakeLLM{responses: []string{validLLMOutput}}, newLimiter(), usecase.WithMaxAttempts(1))
			jobs := usecase.NewInterpretationJobs(svc)

			job := finishJob(t, jobs, "annot-1")
			if job.Status != usecase.JobSucceeded || job.Outdated {
				t.Fatalf("終わった直後 = (%q, outdated %v), want (succeeded, false)", job.Status, job.Outdated)
			}
			if tt.change != nil {
				tt.change(t, boards, mappings)
			}

			got, err := jobs.Get(t.Context(), "board-1", job.ID)
			if err != nil {
				t.Fatalf("Get() = %v", err)
			}
			if got.Outdated != tt.want {
				t.Errorf("Get().Outdated = %v, want %v", got.Outdated, tt.want)
			}
			// 印を付けるだけで、払った結果は捨てない。
			if got.Result == nil {
				t.Error("Get().Result が消えている")
			}
			list, err := jobs.List(t.Context(), "board-1")
			if err != nil || len(list) != 1 {
				t.Fatalf("List() = %+v, %v, want 1 件", list, err)
			}
			if list[0].Outdated != tt.want {
				t.Errorf("List()[0].Outdated = %v, want %v", list[0].Outdated, tt.want)
			}
		})
	}
}

// 一覧が、ジョブより古いシーンと比べないこと。ボードを読んでからジョブを引くと、
// そのあいだに別のタブが保存して絵解いた結果を、保存の前の絵と比べて使えないと言う。
// ID を指す取得では起きない。ID を知っている時点で、読んだシーンは保存されている。
func TestJobs_ComparesWithSceneReadAfterJobs(t *testing.T) {
	t.Parallel()

	jobs, boards := newJobs(t, &fakeLLM{responses: []string{validLLMOutput}})
	var saved usecase.InterpretationJob
	boards.afterFind = func() {
		boards.afterFind = nil
		boards.board.Scene = strings.Replace(interpretScene, "返金導線が無い", "返金導線を足す", 1)
		saved = finishJob(t, jobs, "annot-1")
	}

	list, err := jobs.List(t.Context(), "board-1")
	if err != nil {
		t.Fatalf("List() = %v", err)
	}
	if saved.ID == "" {
		t.Fatal("一覧を引くあいだに保存と解釈が挟まっていない")
	}
	for _, job := range list {
		if job.Outdated {
			t.Errorf("保存のあとに読んだ結果 %s に outdated が付いた", job.ID)
		}
	}
}

// 走っているジョブには印を付けない。画面は終わるまで見に行き、終わった取得で知る。
func TestJobs_RunningJobIsNotMarkedOutdated(t *testing.T) {
	t.Parallel()

	llm := newGatedLLM(validLLMOutput)
	jobs, boards := newJobs(t, llm)

	job, err := jobs.Start(t.Context(), "board-1", "annot-1", nil)
	if err != nil {
		t.Fatalf("Start() = %v", err)
	}
	boards.board.Scene = `{"elements":[]}`

	got, err := jobs.Get(t.Context(), "board-1", job.ID)
	if err != nil || got.Status != usecase.JobRunning || got.Outdated {
		t.Errorf("走っているあいだの Get() = (%q, outdated %v, %v), want (running, false)",
			got.Status, got.Outdated, err)
	}

	close(llm.release)
	if got := waitJob(t, jobs, t.Context(), job.ID); !got.Outdated {
		t.Error("終わったあとの Outdated = false, want true")
	}
}

// 印は成功したジョブだけに付ける。失敗したジョブは結果を持たないので、使えるか
// どうかが無い。成功したものと並んでいても付けない。
func TestJobs_FailedJobIsNotMarkedOutdated(t *testing.T) {
	t.Parallel()

	jobs, boards := newJobs(t, &fakeLLM{responses: []string{validLLMOutput, "壊れた出力"}})
	succeeded := finishJob(t, jobs, "annot-1")
	failed := finishJob(t, jobs, "annot-1")
	boards.board.Scene = `{"elements":[]}`

	list, err := jobs.List(t.Context(), "board-1")
	if err != nil || len(list) != 2 {
		t.Fatalf("List() = %+v, %v, want 2 件", list, err)
	}
	want := map[string]bool{succeeded.ID: true, failed.ID: false}
	for _, job := range list {
		if job.Outdated != want[job.ID] {
			t.Errorf("%s のジョブの Outdated = %v, want %v", job.Status, job.Outdated, want[job.ID])
		}
	}
}

func recordRun(t *testing.T, mappings *fakeMappings, run port.SyncRun) {
	t.Helper()

	if _, err := mappings.SaveRun(t.Context(), run); err != nil {
		t.Fatalf("SaveRun() = %v", err)
	}
}

// ジョブは、読んだ画像の要約を名乗る。画像なしなら空。
func TestJobs_CarriesImageDigest(t *testing.T) {
	t.Parallel()

	jobs, _ := newJobs(t, &fakeLLM{responses: []string{validLLMOutput}})

	img := port.Image{MediaType: "image/png", Data: []byte("\x89PNG\r\n\x1a\n")}
	if got := finishJob(t, jobs, "annot-1", img).Input.ImageDigest; got != usecase.ImageDigest([]port.Image{img}) {
		t.Errorf("ImageDigest = %q, want 送った画像の要約", got)
	}
	if got := finishJob(t, jobs, "annot-1").Input.ImageDigest; got != "" {
		t.Errorf("画像なしの ImageDigest = %q, want 空", got)
	}
}

// 画像の要約を、画面と同じ値にする。
//
// **回帰止め。切れると何が起きるか。** 計算は Go（ここ）と TypeScript
// （web/src/excalidraw/image.ts）の 2 箇所にある。片方だけ変えると、変えていない
// 絵の結果まで「違う」と読み、保存のたびに捨てる（ADR 0148）。
// **web/src/excalidraw/imageDigest.test.ts が同じファイルを読む。**
func TestImageDigest_MatchesSharedRule(t *testing.T) {
	t.Parallel()

	raw, err := os.ReadFile("../../testdata/image-digest.json")
	if err != nil {
		t.Fatalf("共有のテストデータを読めない: %v", err)
	}
	var rule struct {
		Cases []struct {
			Name      string `json:"name"`
			MediaType string `json:"mediaType"`
			Data      []byte `json:"data"`
			Digest    string `json:"digest"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &rule); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if len(rule.Cases) == 0 {
		t.Fatal("cases が空。読む先を間違えている")
	}

	for _, c := range rule.Cases {
		got := usecase.ImageDigest([]port.Image{{MediaType: c.MediaType, Data: c.Data}})
		if got != c.Digest {
			t.Errorf("%s: imageDigest = %q, want %q", c.Name, got, c.Digest)
		}
	}
}
