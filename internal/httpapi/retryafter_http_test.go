package httpapi_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/port"
)

// waitWithin は載った秒数が (0, max] に収まるかを見る。応答を返すまでに時間が
// 経つので、ちょうどの値は TestRetryAfterSeconds で見る。
func waitWithin(t *testing.T, got *apitypes.RetryAfterSeconds, maxSecs int) {
	t.Helper()

	if got == nil {
		t.Fatalf("retryAfterSeconds = nil, want within (0, %d]", maxSecs)
	}
	if *got <= 0 || *got > maxSecs {
		t.Errorf("retryAfterSeconds = %d, want within (0, %d]", *got, maxSecs)
	}
}

// 上流が待つ長さを名乗った失敗は、どの口から返っても待ち時間を載せる
// （#443、ADR 0130）。**code で絞らない。** 解釈のジョブ・作成の部分失敗・
// 作成先の一覧のどれでも載る。表を引いて返す口（respondMapped）は
// TestRespondMapped_CarriesWait が見る。
func TestRetryAfterSeconds_ReachesEveryUpstreamFailure(t *testing.T) {
	t.Parallel()

	t.Run("解釈のジョブ（llm_overloaded）", func(t *testing.T) {
		t.Parallel()

		busy := port.WithRetryAt(fmt.Errorf("%w: messages api: 529", port.ErrLLMOverloaded),
			time.Now().Add(30*time.Second))
		r := newInterpretRouter(t, &stubLLM{err: busy})

		id := createBoard(t, r, "設計会")
		saveAnnotatedScene(t, r, id)

		job := interpretAndWait(t, r, id, "annot-1", nil)
		if job.Error == nil || job.Error.Code != apitypes.ErrorCodeLlmOverloaded {
			t.Fatalf("job.error = %+v, want llm_overloaded", job.Error)
		}
		waitWithin(t, job.Error.RetryAfterSeconds, 30)
	})

	t.Run("途中で止まる（部分失敗）", func(t *testing.T) {
		t.Parallel()

		gh := &rateLimitedGitHub{at: time.Now().Add(time.Minute)}
		gh.failOnTitle = "Stripe SDK の更新"
		r, _ := newCreateRouter(t, gh)

		id := createTargetedBoard(t, r, "設計会")
		saveAnnotatedScene(t, r, id)

		rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
		if rec.Code != http.StatusCreated {
			t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
		}
		got := decode[apitypes.CreatedRun](t, rec)
		if !got.Incomplete {
			t.Fatal("incomplete = false, want true")
		}
		waitWithin(t, got.RetryAfterSeconds, 60)
	})

	t.Run("作成先の一覧（github_unavailable）", func(t *testing.T) {
		t.Parallel()

		limited := port.WithRetryAt(errors.New("github api: 403: secondary rate limit"),
			time.Now().Add(time.Minute))
		r, _ := newCreateRouter(t, &stubGitHub{listErr: limited})

		rec := do(t, r, http.MethodGet, "/api/github/repositories", nil)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("status = %d, want 502 (%s)", rec.Code, rec.Body)
		}
		got := decode[apitypes.ErrorResponse](t, rec)
		if got.Code != apitypes.ErrorCodeGithubUnavailable {
			t.Errorf("code = %q, want github_unavailable", got.Code)
		}
		waitWithin(t, got.RetryAfterSeconds, 60)
	})
}

// 名乗らなければ載せない。いつも載せると、画面は上流が言っていない長さを言う。
func TestRetryAfterSeconds_OmittedWhenNotNamed(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{listErr: errors.New("github api: 502: Bad Gateway")})

	rec := do(t, r, http.MethodGet, "/api/github/repositories", nil)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (%s)", rec.Code, rec.Body)
	}
	if got := decode[apitypes.ErrorResponse](t, rec); got.RetryAfterSeconds != nil {
		t.Errorf("retryAfterSeconds = %d, want nil", *got.RetryAfterSeconds)
	}
}

// rateLimitedGitHub は failOnTitle の項目で、待ち時間を名乗った失敗を返す。
type rateLimitedGitHub struct {
	stubGitHub
	at time.Time
}

func (g *rateLimitedGitHub) CreateDraftIssue(
	ctx context.Context, projectID string, item port.DraftIssue,
) (port.ProjectItemRef, error) {
	if item.Title == g.failOnTitle {
		return port.ProjectItemRef{}, port.WithRetryAt(
			errors.New("github api: 403: You have exceeded a secondary rate limit"), g.at)
	}
	return g.stubGitHub.CreateDraftIssue(ctx, projectID, item)
}
