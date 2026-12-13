package httpapi_test

import (
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/port"
)

// 届いたか分からない書き込みを、開発者が確かめた結果で解く口（ADR 0126）。

// resolutionItemURL は GitHub で item を開いたときの URL。stubGitHub の
// projectItems に置いた識別子を指す。
const resolutionItemURL = "https://github.com/users/acme/projects/1/views/1?pane=issue&itemId=777"

func resolutionPath(boardID, annotationID string, recordID int64) string {
	return fmt.Sprintf("/api/boards/%s/annotations/%s/unconfirmed/%d/resolution",
		boardID, annotationID, recordID)
}

// unconfirmedOf は注釈の未確定の書き込みを読む。
func unconfirmedOf(t *testing.T, r *gin.Engine, boardID string) (confirmed, unconfirmed []apitypes.SyncItem) {
	t.Helper()

	rec := do(t, r, http.MethodGet, "/api/boards/"+boardID+"/annotations", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d (%s)", rec.Code, rec.Body)
	}
	body := decode[apitypes.BoardAnnotations](t, rec)
	if len(body.Annotations) != 1 {
		t.Fatalf("注釈 = %+v, want 1 件", body.Annotations)
	}
	return body.Annotations[0].Items, body.Annotations[0].UnconfirmedItems
}

// seedUnconfirmedCreation は epic を作り、issue の作成で失敗させて、届いたか
// 分からない作成を 1 件残す。返すのはボードの ID と、その記録の ID。
func seedUnconfirmedCreation(t *testing.T, gh *stubGitHub) (*gin.Engine, string, int64) {
	t.Helper()

	gh.failOnTitle = "Stripe SDK の更新"
	r, _ := newCreateRouter(t, gh)
	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	if rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id))); rec.Code != http.StatusCreated {
		t.Fatalf("create: %d %s", rec.Code, rec.Body)
	}

	_, open := unconfirmedOf(t, r, id)
	// **記録の ID が境界まで届く。** toSyncItem で写し忘れると、画面は確かめる
	// 1 件を指せない。
	if len(open) != 1 || open[0].RecordID <= 0 || open[0].ItemID != "" {
		t.Fatalf("未確定 = %+v, want 記録の ID を持つ作成 1 件", open)
	}
	return r, id, open[0].RecordID
}

func TestResolveUnconfirmedItem_Absent(t *testing.T) {
	t.Parallel()

	r, id, record := seedUnconfirmedCreation(t, &stubGitHub{})

	rec := do(t, r, http.MethodPost, resolutionPath(id, "annot-1", record),
		map[string]any{"resolution": "absent"})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204 (%s)", rec.Code, rec.Body)
	}

	items, open := unconfirmedOf(t, r, id)
	if len(open) != 0 {
		t.Errorf("未確定 = %+v, want 空", open)
	}
	// 無かったものは「GitHub にある」にも入らない。
	if len(items) != 1 || items[0].Title != "決済フローの見直し" {
		t.Errorf("GitHub にある = %+v, want epic だけ", items)
	}
}

func TestResolveUnconfirmedItem_PresentCreation(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{projectItems: map[string][]port.ProjectItem{
		"PVT_1": {{ItemID: "PVTI_found", DatabaseID: 777, DraftIssue: true}},
	}}
	r, id, record := seedUnconfirmedCreation(t, gh)

	rec := do(t, r, http.MethodPost, resolutionPath(id, "annot-1", record),
		map[string]any{"resolution": "present", "itemUrl": resolutionItemURL})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("status = %d, want 204 (%s)", rec.Code, rec.Body)
	}

	items, open := unconfirmedOf(t, r, id)
	if len(open) != 0 {
		t.Errorf("未確定 = %+v, want 空", open)
	}
	if len(items) != 2 || items[1].ItemID != "PVTI_found" || items[1].ItemDatabaseID != 777 ||
		items[1].Title != "Stripe SDK の更新" || !items[1].Confirmed {
		t.Errorf("GitHub にある = %+v, want 確かめた issue が 2 件目に入る", items)
	}
}

// 弾くものは status と code の組で返し、何も書かない。
func TestResolveUnconfirmedItem_Rejects(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name       string
		gh         stubGitHub
		annotation string
		record     string // 空なら seed した記録の ID
		body       map[string]any
		status     int
		code       apitypes.ErrorCode
	}{
		{name: "結果が無い", body: map[string]any{},
			status: http.StatusBadRequest, code: apitypes.ErrorCodeInvalidInput},
		{name: "知らない結果", body: map[string]any{"resolution": "maybe"},
			status: http.StatusBadRequest, code: apitypes.ErrorCodeInvalidInput},
		{name: "記録の ID が数でない", record: "abc", body: map[string]any{"resolution": "absent"},
			status: http.StatusBadRequest, code: apitypes.ErrorCodeInvalidInput},
		{name: "在った作成に URL が無い", body: map[string]any{"resolution": "present"},
			status: http.StatusBadRequest, code: apitypes.ErrorCodeInvalidInput},
		{name: "別の注釈", annotation: "annot-2", body: map[string]any{"resolution": "absent"},
			status: http.StatusNotFound, code: apitypes.ErrorCodeNotFound},
		{name: "無い記録", record: "99999", body: map[string]any{"resolution": "absent"},
			status: http.StatusNotFound, code: apitypes.ErrorCodeNotFound},
		{name: "Project に無い",
			body:   map[string]any{"resolution": "present", "itemUrl": resolutionItemURL},
			status: http.StatusUnprocessableEntity, code: apitypes.ErrorCodeItemNotInProject},
		{name: "draft issue でない",
			gh:     stubGitHub{projectItems: map[string][]port.ProjectItem{"PVT_1": {{ItemID: "PVTI_issue", DatabaseID: 777}}}},
			body:   map[string]any{"resolution": "present", "itemUrl": resolutionItemURL},
			status: http.StatusUnprocessableEntity, code: apitypes.ErrorCodeItemNotDraftIssue},
		// 作った epic（stubGitHub が PVTI_a と振る）を指す。
		{name: "記録済みの item",
			gh:     stubGitHub{projectItems: map[string][]port.ProjectItem{"PVT_1": {{ItemID: "PVTI_a", DatabaseID: 777, DraftIssue: true}}}},
			body:   map[string]any{"resolution": "present", "itemUrl": resolutionItemURL},
			status: http.StatusConflict, code: apitypes.ErrorCodeItemAlreadyRecorded},
		{name: "引けなかった", gh: stubGitHub{findErr: errors.New("github: boom")},
			body:   map[string]any{"resolution": "present", "itemUrl": resolutionItemURL},
			status: http.StatusBadGateway, code: apitypes.ErrorCodeGithubUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			gh := tc.gh
			r, id, record := seedUnconfirmedCreation(t, &gh)
			annotation := tc.annotation
			if annotation == "" {
				annotation = "annot-1"
			}
			path := resolutionPath(id, annotation, record)
			if tc.record != "" {
				path = "/api/boards/" + id + "/annotations/" + annotation + "/unconfirmed/" + tc.record + "/resolution"
			}

			rec := do(t, r, http.MethodPost, path, tc.body)
			if rec.Code != tc.status {
				t.Fatalf("status = %d, want %d (%s)", rec.Code, tc.status, rec.Body)
			}
			if got := decode[apitypes.ErrorResponse](t, rec); got.Code != tc.code {
				t.Errorf("code = %q, want %q", got.Code, tc.code)
			}

			if _, open := unconfirmedOf(t, r, id); len(open) != 1 {
				t.Errorf("未確定 = %+v, want 1 件のまま（弾いたのに書いた）", open)
			}
		})
	}
}

// GitHub が断った理由は、上流の失敗（github_unavailable）より先に引く。
//
// ErrItemLookupFailed は理由の sentinel と一緒に届くので、表の並びを入れ替えると
// 権限や再ログインの案内が「GitHub に繋がらない」に化ける（errors.go の表）。
func TestResolveUnconfirmedItem_LookupFailures(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		err    error
		status int
		code   apitypes.ErrorCode
	}{
		{fmt.Errorf("%w: github graphql: FORBIDDEN", port.ErrForbidden),
			http.StatusForbidden, apitypes.ErrorCodeForbiddenProject},
		{fmt.Errorf("%w: github api: 401", port.ErrNotAuthenticated),
			http.StatusUnauthorized, apitypes.ErrorCodeLoginRequired},
	} {
		r, id, record := seedUnconfirmedCreation(t, &stubGitHub{findErr: tc.err})

		rec := do(t, r, http.MethodPost, resolutionPath(id, "annot-1", record),
			map[string]any{"resolution": "present", "itemUrl": resolutionItemURL})
		if rec.Code != tc.status {
			t.Fatalf("%v: status = %d, want %d (%s)", tc.err, rec.Code, tc.status, rec.Body)
		}
		if got := decode[apitypes.ErrorResponse](t, rec); got.Code != tc.code {
			t.Errorf("%v: code = %q, want %q", tc.err, got.Code, tc.code)
		}
		// 弾いた記録は未確定のまま残り、確定にも移らない。
		items, open := unconfirmedOf(t, r, id)
		if len(open) != 1 || open[0].RecordID != record {
			t.Errorf("%v: 未確定 = %+v, want 記録 %d が残る", tc.err, open, record)
		}
		if len(items) != 1 {
			t.Errorf("%v: GitHub にある = %+v, want epic だけ", tc.err, items)
		}
	}
}

// GitHub を組み立てていない構成では、作成と同じく 503 で開かない。
func TestResolveUnconfirmedItem_GitHubNotConfigured(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, nil)
	id := createBoard(t, r, "設計会")

	rec := do(t, r, http.MethodPost, resolutionPath(id, "annot-1", 1), map[string]any{"resolution": "absent"})
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (%s)", rec.Code, rec.Body)
	}
	if got := decode[apitypes.ErrorResponse](t, rec); got.Code != apitypes.ErrorCodeGithubNotConfigured {
		t.Errorf("code = %q, want github_not_configured", got.Code)
	}
}
