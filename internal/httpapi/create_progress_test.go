package httpapi_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/port"
)

// hookedGitHub は draft issue を 1 件書いている最中に onCreate を呼ぶ。
type hookedGitHub struct {
	*stubGitHub
	onCreate func()
}

func (g *hookedGitHub) CreateDraftIssue(
	ctx context.Context, projectID string, item port.DraftIssue,
) (port.ProjectItemRef, error) {
	g.onCreate()
	return g.stubGitHub.CreateDraftIssue(ctx, projectID, item)
}

// 作成の応答を待つあいだに、別のリクエストで件数を読めること（ADR 0150）。
func TestGetCreationProgress(t *testing.T) {
	t.Parallel()

	gh := &hookedGitHub{stubGitHub: &stubGitHub{}}
	r, _ := newCreateRouter(t, gh)
	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	read := func() apitypes.CreationProgress {
		rec := do(t, r, http.MethodGet, itemsPath(id, "annot-1")+"/progress", nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
		}
		return decode[apitypes.CreationProgress](t, rec)
	}

	var seen []apitypes.CreationProgress
	gh.onCreate = func() { seen = append(seen, read()) }

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
	}

	want := apitypes.CreationProgress{Running: true, Done: 1, Total: 2}
	if len(seen) != 2 || seen[1] != want {
		t.Errorf("2 件めを書いているときの進み具合 = %+v, want 最後が %+v", seen, want)
	}
	if got := read(); got != (apitypes.CreationProgress{}) {
		t.Errorf("終わったあとの進み具合 = %+v, want 走っていない", got)
	}
}

func TestGetCreationProgress_UnknownBoard(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})
	rec := do(t, r, http.MethodGet, itemsPath("nope", "annot-1")+"/progress", nil)
	if rec.Code != http.StatusNotFound {
		t.Errorf("status = %d, want 404 (%s)", rec.Code, rec.Body)
	}
}
