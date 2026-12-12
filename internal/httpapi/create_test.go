package httpapi_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// stubGitHub は draft issue を作ったことにする GitHubClient。
type stubGitHub struct {
	seq int
	// updates は UpdateDraftIssue が呼ばれた回数。止めた回に書き換えていない
	// ことを見る（seq は作成しか数えない）。
	updates     int
	failOnTitle string
	fields      []port.ProjectField
	// repos と projects は作成先の候補一覧が返すもの。
	repos    []port.Repository
	projects []port.Project
	// truncated は候補を取り切らずに辿るのをやめたこと（ADR 0054）。
	truncated bool
	// listErr が非 nil なら候補一覧が失敗する。
	listErr error
	// canWrite は CanWriteProject が返す値。
	canWrite bool
	// fieldsErr が非 nil なら ListProjectFields が失敗する。
	fieldsErr error
	// projectItems は FindProjectItem が引ける item（ADR 0126）。キーは
	// Project の ID。実物と同じく Project ごとに引くので、作成先を取り違えると
	// 見つからない。
	projectItems map[string][]port.ProjectItem
	// findErr が非 nil なら FindProjectItem が失敗する。
	findErr error
	// drafts は GitHub に在る draft issue のいまの内容。作成と更新で書き、
	// ReadDraftIssue が読む（ADR 0125）。
	drafts map[string]port.DraftIssue
	// converted は GitHub で issue に変換された item（#434）。readErr は読みの失敗。
	converted map[string]bool
	readErr   error
	// parents は item ごとに Parent フィールドへ書いた値。
	parents map[string]string
	// rejectOnTitle の draft issue は rejectErr で断る。GitHub が受理して
	// いないと言い切れる失敗（port.ErrNotAccepted、#438）を作るために使う。
	rejectOnTitle string
	rejectErr     error
}

func (s *stubGitHub) FindProjectItem(
	_ context.Context, projectID string, databaseID int64,
) (port.ProjectItemLookup, error) {
	if s.findErr != nil {
		return port.ProjectItemLookup{}, s.findErr
	}
	for _, it := range s.projectItems[projectID] {
		if it.DatabaseID == databaseID {
			found := it
			return port.ProjectItemLookup{Item: &found}, nil
		}
	}
	return port.ProjectItemLookup{}, nil
}

func (s *stubGitHub) putDraft(itemID string, d port.DraftIssue) {
	if s.drafts == nil {
		s.drafts = make(map[string]port.DraftIssue)
	}
	s.drafts[itemID] = d
}

func (s *stubGitHub) ReadDraftIssue(_ context.Context, itemID string) (port.DraftIssue, error) {
	if s.readErr != nil {
		return port.DraftIssue{}, s.readErr
	}
	if s.converted[itemID] {
		return port.DraftIssue{}, fmt.Errorf("github: item %s is not a draft issue (Issue): %w",
			itemID, port.ErrDraftConverted)
	}
	d, ok := s.drafts[itemID]
	if !ok {
		return port.DraftIssue{}, fmt.Errorf("github: item %s is not a draft issue (not found): %w",
			itemID, port.ErrDraftGone)
	}
	return d, nil
}

func (s *stubGitHub) CanWriteProject(context.Context, string) (bool, error) {
	return s.canWrite, nil
}

func (s *stubGitHub) ListRepositories(context.Context) (port.RepositoryList, error) {
	return port.RepositoryList{Repositories: s.repos, Truncated: s.truncated}, s.listErr
}

func (s *stubGitHub) ListRepositoryProjects(context.Context, string, string) ([]port.Project, error) {
	return s.projects, s.listErr
}

func (s *stubGitHub) ListProjectFields(context.Context, string) ([]port.ProjectField, error) {
	if s.fieldsErr != nil {
		return nil, s.fieldsErr
	}
	if s.fields != nil {
		return s.fields, nil
	}
	return []port.ProjectField{
		{ID: "F_kind", Name: "Kind", DataType: "SINGLE_SELECT", Options: []port.ProjectFieldOption{
			{ID: "O_epic", Name: "epic"}, {ID: "O_issue", Name: "issue"},
		}},
		{ID: "F_parent", Name: "Parent", DataType: "TEXT"},
	}, nil
}

func (s *stubGitHub) UpdateDraftIssue(
	_ context.Context, itemID string, item port.DraftIssue,
) (port.ProjectItemRef, error) {
	s.updates++
	if item.Title == s.failOnTitle {
		return port.ProjectItemRef{}, errors.New("github: boom")
	}
	s.putDraft(itemID, item)
	return port.ProjectItemRef{ItemID: itemID}, nil
}

func (s *stubGitHub) CreateDraftIssue(
	_ context.Context, _ string, item port.DraftIssue,
) (port.ProjectItemRef, error) {
	if item.Title == s.failOnTitle {
		return port.ProjectItemRef{}, errors.New("github: boom")
	}
	if s.rejectOnTitle != "" && item.Title == s.rejectOnTitle {
		return port.ProjectItemRef{}, s.rejectErr
	}
	s.seq++
	s.putDraft("PVTI_"+string(rune('a'+s.seq-1)), item)
	return port.ProjectItemRef{
		ItemID:     "PVTI_" + string(rune('a'+s.seq-1)),
		DatabaseID: int64(500 + s.seq),
	}, nil
}

func (s *stubGitHub) SetItemFieldValue(_ context.Context, _, itemID string, v port.FieldValue) error {
	if v.FieldID == "F_parent" && v.Text != nil {
		if s.parents == nil {
			s.parents = make(map[string]string)
		}
		s.parents[itemID] = *v.Text
	}
	return nil
}

// repeatByte は同じバイトを尽きずに返す。上限を超える本文を、手元に全部は
// 持たずに作る。
type repeatByte byte

func (b repeatByte) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = byte(b)
	}
	return len(p), nil
}

// createBody は解釈結果をそのまま送るリクエストボディ。
func createBody(contentHash string) map[string]any {
	return map[string]any{
		"summary":     "決済まわりの課題出し",
		"contentHash": contentHash,
		"items": []map[string]any{
			{"localId": "e1", "kind": "epic", "title": "決済フローの見直し", "body": "全体の方針"},
			{"localId": "i1", "kind": "issue", "title": "Stripe SDK の更新", "parentLocalId": "e1"},
		},
	}
}

// newCreateRouter は作成サービス付きのルーターを返す。
// gh が nil なら作成サービスを組み立てず、503 を返す構成になる。
func newCreateRouter(t *testing.T, gh port.GitHubClient) (*gin.Engine, port.MappingRepository) {
	t.Helper()

	boards, mappings := newRepos(t)

	// 作成先の固定を守るには、判定する側と前提を崩す側が同じ排他を見る必要が
	// ある。本番の配線（etoki.New）と同じく 1 つを共有させる。
	locks := usecase.NewBoardLocks()

	seq := 0
	boardSvc := usecase.NewBoardService(boards, mappings, locks,
		usecase.WithClock(func() time.Time { return fixedTime }),
		usecase.WithIDGenerator(func() string {
			seq++
			return "board-" + string(rune('0'+seq))
		}),
	)

	deps := httpapi.Deps{
		Boards:      boardSvc,
		Annotations: usecase.NewAnnotationService(boards, mappings),
	}
	if gh != nil {
		deps.Creations = usecase.NewCreationService(boards, mappings, gh, locks,
			usecase.WithCreationClock(func() time.Time { return fixedTime }))
		deps.Catalog = usecase.NewGitHubCatalogService(gh, usecase.ProjectFieldNames{}, nil)
	}

	return httpapi.NewRouter(deps), mappings
}

// newCreateRouterWithBoards は newCreateRouter と同じものに、ボードの
// リポジトリを添えて返す。
//
// 作成先が未選択のボードは API では作れなくなった（ADR 0017）。移行前の
// ボードだけがその形で残るので、API を通さずに作るしかない。
func newCreateRouterWithBoards(
	t *testing.T, gh port.GitHubClient,
) (*gin.Engine, port.BoardRepository) {
	t.Helper()

	boards, mappings := newRepos(t)
	locks := usecase.NewBoardLocks()

	deps := httpapi.Deps{
		Boards: usecase.NewBoardService(boards, mappings, locks,
			usecase.WithClock(func() time.Time { return fixedTime })),
		Annotations: usecase.NewAnnotationService(boards, mappings),
	}
	if gh != nil {
		deps.Creations = usecase.NewCreationService(boards, mappings, gh, locks,
			usecase.WithCreationClock(func() time.Time { return fixedTime }))
	}

	return httpapi.NewRouter(deps), boards
}

// createTargetedBoard はボードを作り、draft issue の作成先まで設定する。
//
// 作成先が未選択のボードには作れない（ADR 0014）。作成そのものを見るテストは
// 全部ここを通す。
func createTargetedBoard(t *testing.T, r *gin.Engine, name string) string {
	t.Helper()

	id := createBoard(t, r, name)

	rec := do(t, r, http.MethodPut, "/api/boards/"+id+"/target", map[string]string{
		"repositoryOwner": "acme",
		"repositoryName":  "web",
		"projectId":       "PVT_1",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("set target: %d %s", rec.Code, rec.Body)
	}

	return id
}

func itemsPath(boardID, annotationID string) string {
	return "/api/boards/" + boardID + "/annotations/" + annotationID + "/items"
}

func TestCreateItems(t *testing.T) {
	t.Parallel()

	r, mappings := newCreateRouter(t, &stubGitHub{})

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
	}

	got := decode[map[string]any](t, rec)
	items, _ := got["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("len(items) = %d, want 2", len(items))
	}
	if got["incomplete"] != nil {
		t.Errorf("incomplete = %v, want 未設定", got["incomplete"])
	}

	// item の数値の識別子が境界まで届く（ADR 0057）。toSyncItem で写し忘れると、
	// 記録には在るのに画面が item ごとのリンクを組めない。
	for i, raw := range items {
		item, _ := raw.(map[string]any)
		want := float64(500 + i + 1)
		if item["itemDatabaseId"] != want {
			t.Errorf("items[%d].itemDatabaseId = %v, want %v", i, item["itemDatabaseId"], want)
		}
	}

	// run が記録され、状態が created に変わる。ここが繋がって初めて
	// 3 状態判定が uncreated 以外に遷移する。
	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run == nil {
		t.Fatal("run が記録されていない")
	}
	if len(run.Items) != 2 {
		t.Errorf("len(run.Items) = %d, want 2", len(run.Items))
	}

	states := listAnnotations(t, r, id).Annotations
	if len(states) != 1 {
		t.Fatalf("len(states) = %d, want 1", len(states))
	}
	if states[0]["state"] != "created" {
		t.Errorf("state = %v, want created", states[0]["state"])
	}
}

// 再実行しても過去の run は消さない（ADR 0007）。
func TestCreateItems_KeepsPastRuns(t *testing.T) {
	t.Parallel()

	r, mappings := newCreateRouter(t, &stubGitHub{})

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("1 回目の status = %d, want 201 (%s)", rec.Code, rec.Body)
	}
	first := decode[map[string]any](t, rec)
	// 2 回目は 1 回目の run を前提にする（画面が作成の応答の runId を次の前提に
	// するのと同じ、ADR 0122）。
	body := createBody(currentHash(t, r, id))
	body["baseRunId"] = first["runId"]
	rec = do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("2 回目の status = %d, want 201 (%s)", rec.Code, rec.Body)
	}
	second := decode[map[string]any](t, rec)

	if first["runId"] == second["runId"] {
		t.Errorf("2 回目が同じ run を上書きしている: %v", first["runId"])
	}

	// 最新は 2 回目。過去の run は消えていない。
	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if float64(run.ID) != second["runId"] {
		t.Errorf("最新 run = %d, want %v", run.ID, second["runId"])
	}
}

// エラーだけ返すと、開発者は何も作られていないと誤解して再実行し重複を増やす。
func TestCreateItems_ReportsPartialCreation(t *testing.T) {
	t.Parallel()

	r, mappings := newCreateRouter(t, &stubGitHub{failOnTitle: "Stripe SDK の更新"})

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
	}

	got := decode[map[string]any](t, rec)
	if got["incomplete"] != true {
		t.Errorf("incomplete = %v, want true", got["incomplete"])
	}
	if got["error"] == nil || got["error"] == "" {
		t.Error("何が失敗したのか返っていない")
	}

	// **こけた 1 件も応答に載る**（ADR 0056）。確定した 1 件と、届いたか
	// 分からない 1 件。画面はこの印で「作った」と「分からない」を書き分ける。
	items, _ := got["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("len(items) = %d, want 2", len(items))
	}
	confirmed := map[string]any{}
	for _, raw := range items {
		it, _ := raw.(map[string]any)
		confirmed[it["title"].(string)] = it["confirmed"]
	}
	if confirmed["決済フローの見直し"] != true {
		t.Errorf("確定した 1 件の confirmed = %v, want true", confirmed["決済フローの見直し"])
	}
	if confirmed["Stripe SDK の更新"] != false {
		t.Errorf("こけた 1 件の confirmed = %v, want false", confirmed["Stripe SDK の更新"])
	}

	// 作れたぶんは記録する。記録漏れは追跡不能を生む（ADR 0009 / 0056）。
	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run == nil || len(run.Items) != 2 {
		t.Errorf("部分的な run が記録されていない: %+v", run)
	}
}

// 1 件目を GitHub が受理していないと言い切れるなら、run を残さず、原因どおりの
// code で返す（ADR 0056 の追記、#438）。注釈は作成済みにならず、同じ下書きから
// 送り直せる。
func TestCreateItems_RejectedFirstWriteCreatesNothing(t *testing.T) {
	t.Parallel()

	for _, tt := range []struct {
		name   string
		err    error
		status int
		code   apitypes.ErrorCode
		hint   string
	}{
		{
			// 待ち時間は畳んだ本文に残る。
			name: "レート制限",
			err: fmt.Errorf("%w: github api: 403: You have exceeded a secondary rate limit "+
				"(rate limited, retry-after: 60)", port.ErrNotAccepted),
			status: http.StatusBadGateway,
			code:   apitypes.ErrorCodeCreationIncomplete,
			hint:   "retry-after: 60",
		},
		{
			name:   "権限",
			err:    fmt.Errorf("%w: %w: github graphql: FORBIDDEN", port.ErrForbidden, port.ErrNotAccepted),
			status: http.StatusForbidden,
			code:   apitypes.ErrorCodeForbiddenProject,
			hint:   "FORBIDDEN",
		},
		{
			name: "401",
			err: fmt.Errorf("%w: %w: github api: 401: Bad credentials",
				port.ErrNotAuthenticated, port.ErrNotAccepted),
			status: http.StatusUnauthorized,
			code:   apitypes.ErrorCodeLoginRequired,
			hint:   "Bad credentials",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			r, mappings := newCreateRouter(t, &stubGitHub{
				rejectOnTitle: "決済フローの見直し", rejectErr: tt.err,
			})

			id := createTargetedBoard(t, r, "設計会")
			saveAnnotatedScene(t, r, id)

			rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
			if rec.Code != tt.status {
				t.Fatalf("status = %d, want %d (%s)", rec.Code, tt.status, rec.Body)
			}
			got := decode[apitypes.ErrorResponse](t, rec)
			if got.Code != tt.code {
				t.Errorf("code = %q, want %q", got.Code, tt.code)
			}
			if !strings.Contains(got.Error, tt.hint) {
				t.Errorf("error = %q, want %q を含む", got.Error, tt.hint)
			}

			run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
			if err != nil {
				t.Fatalf("FindLatestRun: %v", err)
			}
			if run != nil {
				t.Errorf("run = %+v, want 記録なし（GitHub に何も無い）", run)
			}
		})
	}
}

// 2 件目以降を断られたら、作れたぶんの run を返し、断られた 1 件は載せない
// （ADR 0056 の追記、#438）。画面はそれを作っていないものとして選んだまま残す。
func TestCreateItems_LeavesRejectedWriteOutOfResponse(t *testing.T) {
	t.Parallel()

	r, mappings := newCreateRouter(t, &stubGitHub{
		rejectOnTitle: "Stripe SDK の更新",
		rejectErr:     fmt.Errorf("%w: github api: 429: rate limited", port.ErrNotAccepted),
	})

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
	}
	got := decode[apitypes.CreatedRun](t, rec)
	if !got.Incomplete || !strings.Contains(got.Error, "429") {
		t.Errorf("incomplete = %v, error = %q, want 途中で断られた理由", got.Incomplete, got.Error)
	}
	if len(got.Items) != 1 || got.Items[0].Title != "決済フローの見直し" || !got.Items[0].Confirmed {
		t.Errorf("items = %+v, want 確定した 1 件だけ", got.Items)
	}

	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run == nil || len(run.Items) != 1 {
		t.Errorf("run = %+v, want 確定した 1 件の記録", run)
	}
}

// cancelingGitHub は 1 件目の draft issue を作った直後にリクエストを切る。
// GitHub 側では作れた直後に、ブラウザがタブを閉じた並び（#140）。
type cancelingGitHub struct {
	stubGitHub
	cancel context.CancelFunc
}

func (g *cancelingGitHub) CreateDraftIssue(
	ctx context.Context, p string, item port.DraftIssue,
) (port.ProjectItemRef, error) {
	// 実物の HTTP クライアントも、切れた ctx では失敗する。
	if err := ctx.Err(); err != nil {
		return port.ProjectItemRef{}, err
	}
	ref, err := g.stubGitHub.CreateDraftIssue(ctx, p, item)
	g.cancel()
	return ref, err
}

func (g *cancelingGitHub) SetItemFieldValue(ctx context.Context, p, id string, v port.FieldValue) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return g.stubGitHub.SetItemFieldValue(ctx, p, id, v)
}

// 作成中に接続が切れても、GitHub に作れたぶんは実物の DB に残る（ADR 0051）。
// 記録に切れた ctx を渡すと、sqlite の BeginTx が context canceled で失敗し、
// 作ったのに run が無い状態に落ちる。
func TestCreateItems_RecordsRunWhenRequestIsCanceled(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	r, mappings := newCreateRouter(t, &cancelingGitHub{cancel: cancel})

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	body := createBody(currentHash(t, r, id))

	// 応答は届かない（接続が切れている）ので、残ったものを DB から見る。
	_ = doWithContext(t, ctx, r, http.MethodPost, itemsPath(id, "annot-1"), body)

	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run == nil {
		t.Fatal("GitHub に作ったのに run が記録されていない")
	}
	if run.Outcome != port.OutcomeIncomplete {
		t.Errorf("Outcome = %q, want %q", run.Outcome, port.OutcomeIncomplete)
	}
	if len(run.Items) != 1 || run.Items[0].ItemID != "PVTI_a" {
		t.Errorf("Items = %+v, want PVTI_a の 1 件", run.Items)
	}
}

// 作成の本文は、既定の上限（64 KiB）ではなく項目の上限から導いた上限で読む
// （issue #147）。
//
// **正本は項目の上限（domain.MaxItems / MaxTitleRunes / MaxBodyRunes）。** 既定の
// ままだと、数十件の項目が数千字の本文を持つだけで 413 になり、項目の上限の
// 内側にある解釈が作れない。LLM がそのまま返した解釈でも届く大きさ。
func TestCreateItems_ReadsBodyWithinTheItemLimits(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, _ := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	// 既定の上限を超えるが、項目の上限には十分収まる大きさ（約 140 KiB）。
	// epic 1 件と、その下の issue。
	const n = 24
	items := []map[string]any{
		{"localId": "e1", "kind": "epic", "title": "決済フローの見直し", "body": strings.Repeat("あ", 2000)},
	}
	for i := range n - 1 {
		items = append(items, map[string]any{
			"localId":       fmt.Sprintf("i%d", i),
			"kind":          "issue",
			"title":         fmt.Sprintf("課題 %d", i),
			"body":          strings.Repeat("あ", 2000),
			"parentLocalId": "e1",
		})
	}
	body := createBody(currentHash(t, r, id))
	body["items"] = items

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
	}
	if gh.seq != n {
		t.Errorf("作った件数 = %d, want %d", gh.seq, n)
	}
}

// 作成の本文にも上限はある（issue #147）。広げるのは項目の上限までで、外すわけ
// ではない。
//
// **未設定の 503 より後に見る。** 設定していない機能は本文を読む前に断るのが
// 正しいので、GitHub を設定したルーターで確かめる。
func TestCreateItems_RejectsBodyBeyondTheItemLimits(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	// 項目の上限いっぱい（件数 × (title + body) × JSON で 1 文字 6 バイト）を
	// 確実に超える大きさ。1 フィールドで超えさせ、手元には全部を持たない。
	size := int64(domain.MaxItems)*int64(domain.MaxTitleRunes+domain.MaxBodyRunes)*6 + 1<<20
	prefix := `{"contentHash":"` + currentHash(t, r, id) + `","items":[],"summary":"`
	reader := io.MultiReader(strings.NewReader(prefix),
		io.LimitReader(repeatByte('x'), size), strings.NewReader(`"}`))

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, itemsPath(id, "annot-1"), reader)
	req.Header.Set("Content-Type", "application/json")
	req.Host = loopbackHost
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413 (%s)", rec.Code, rec.Body)
	}
	if code := decode[apitypes.ErrorResponse](t, rec).Code; code != apitypes.ErrorCodeRequestTooLarge {
		t.Errorf("code = %q, want %q", code, apitypes.ErrorCodeRequestTooLarge)
	}
	// 弾いた操作は「書かれていないこと」も断言する。検証の前に作ってしまう
	// 実装は、エラーの検査だけでは素通りする。
	if gh.seq != 0 {
		t.Errorf("弾いたのに GitHub に作っている: %d 件", gh.seq)
	}
	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run != nil {
		t.Errorf("弾いたのに run が残っている: %+v", run)
	}
}

// 1 回の作成で扱える項目数には上限がある（domain.MaxItems、issue #147）。
//
// **作成はボード単位の排他を取ったまま進む。** 上限が無いと、1 回のリクエストで
// そのボードの作成と作成先の変更を任意の長さ止められる。
func TestCreateItems_RejectsTooManyItems(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, _ := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	items := make([]map[string]any, 0, domain.MaxItems+1)
	for i := range domain.MaxItems + 1 {
		items = append(items, map[string]any{
			"localId": fmt.Sprintf("i%d", i),
			"kind":    "issue",
			"title":   fmt.Sprintf("課題 %d", i),
		})
	}
	body := createBody(currentHash(t, r, id))
	body["items"] = items

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body)
	}
	// **弾いたのに 1 件も作っていないことまで見る。** 途中まで作ってから
	// 弾く実装は、ステータスの検査だけでは素通りする。draft issue は消せない
	// （ADR 0009）。
	if gh.seq != 0 {
		t.Errorf("弾いたのに GitHub に作っている: %d 件", gh.seq)
	}
}

func TestCreateItems_WithoutGitHub(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, nil)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (%s)", rec.Code, rec.Body)
	}
	// 未設定は 1 つの code に畳まない。設定するものが違うので、畳むと画面が
	// 「何を設定すればよいか」を言えなくなる（#48 が使う）。
	if code := decode[apitypes.ErrorResponse](t, rec).Code; code != apitypes.ErrorCodeGithubNotConfigured {
		t.Errorf("code = %q, want %q", code, apitypes.ErrorCodeGithubNotConfigured)
	}
}

// 設定不足であって、リクエストの誤りではない。
func TestCreateItems_MissingProjectFields(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{fields: []port.ProjectField{
		{ID: "F_title", Name: "Title", DataType: "TITLE"},
	}}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422 (%s)", rec.Code, rec.Body)
	}
	if msg := decode[map[string]string](t, rec)["error"]; msg == "" {
		t.Error("何を作ればよいのか返っていない")
	}

	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run != nil {
		t.Errorf("作成していないのに run が記録されている: %+v", run)
	}
}

// フロントを経由しない呼び出しでもリクエストの内容は信用しない。
func TestCreateItems_RejectsInvalidBody(t *testing.T) {
	t.Parallel()

	tests := map[string]map[string]any{
		"contentHash が無い": {
			"summary":     "s",
			"contentHash": "",
			"items":       []map[string]any{{"localId": "e1", "kind": "epic", "title": "t"}},
		},
		"summary が空": {
			"items": []map[string]any{{"localId": "e1", "kind": "epic", "title": "t"}},
		},
		"epic が親を持つ": {
			"summary": "s",
			"items": []map[string]any{
				{"localId": "e1", "kind": "epic", "title": "t1"},
				{"localId": "e2", "kind": "epic", "title": "t2", "parentLocalId": "e1"},
			},
		},
		"種別が不正": {
			"summary": "s",
			"items":   []map[string]any{{"localId": "p1", "kind": "project", "title": "t"}},
		},
		// 解釈では「作るものは無い」という答えだが、作る依頼としては中身が無い
		// （ADR 0103）。
		"項目が空": {
			"summary": "s",
			"items":   []map[string]any{},
		},
	}

	for name, body := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			r, mappings := newCreateRouter(t, &stubGitHub{})

			id := createTargetedBoard(t, r, "設計会")
			saveAnnotatedScene(t, r, id)
			if _, ok := body["contentHash"]; !ok {
				body["contentHash"] = currentHash(t, r, id)
			}

			rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body)
			}

			run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
			if err != nil {
				t.Fatalf("FindLatestRun: %v", err)
			}
			if run != nil {
				t.Errorf("検証を通っていないのに run が記録されている: %+v", run)
			}
		})
	}
}

// previousItemId はリクエストから来る。確かめずに通すと、任意の node ID を書いて
// 無関係な draft issue を書き換えられる（ADR 0026）。
func TestCreateItems_RejectsUnknownPreviousItem(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	body := createBody(currentHash(t, r, id))
	items, _ := body["items"].([]map[string]any)
	items[0]["previousItemId"] = "PVTI_someone_else"

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
	}

	// 1 件も作らず 1 件も更新しない。半分だけ進めると、取り消せないのに
	// どこまで進んだのかが分からなくなる。
	if gh.seq != 0 {
		t.Errorf("見知らぬ更新先なのに GitHub を呼んでいる: %d 回", gh.seq)
	}
	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run != nil {
		t.Errorf("止めたのに run が記録されている: %+v", run)
	}
}

// GitHub で直された draft issue は、確かめずに上書きしない（ADR 0125）。409 の
// 本文に直された項目のいまの内容が載り、その版を送り返せば上書きできる。
func TestCreateItems_StopsWhenEditedOnGitHub(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	hash := currentHash(t, r, id)

	first := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(hash))
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目の作成: %d %s", first.Code, first.Body)
	}
	// 書き換えは 1 回目の run を前提にする（ADR 0122）。
	baseRunID := decode[map[string]any](t, first)["runId"]
	// 作った issue（2 件目）を GitHub で直す。
	gh.putDraft("PVTI_b", port.DraftIssue{Title: "Stripe SDK の更新", Body: "受け入れ条件を足した"})

	update := func(overwriteVersion string) *httptest.ResponseRecorder {
		t.Helper()
		body := createBody(hash)
		body["baseRunId"] = baseRunID
		items, _ := body["items"].([]map[string]any)
		items[0]["previousItemId"] = "PVTI_a"
		items[1]["previousItemId"] = "PVTI_b"
		items[1]["body"] = "etoki が書き直した本文"
		if overwriteVersion != "" {
			items[1]["overwriteVersion"] = overwriteVersion
		}
		return do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	}

	rec := update("")
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
	}
	conflict := decode[apitypes.CreationConflict](t, rec)
	if conflict.Code != apitypes.ErrorCodeEditedOnGithub {
		t.Errorf("code = %q, want %q", conflict.Code, apitypes.ErrorCodeEditedOnGithub)
	}
	if len(conflict.EditedItems) != 1 {
		t.Fatalf("editedItems = %+v, want 直された 1 件", conflict.EditedItems)
	}
	edited := conflict.EditedItems[0]
	if edited.ItemID != "PVTI_b" || edited.Title != "Stripe SDK の更新" || edited.Body != "受け入れ条件を足した" {
		t.Errorf("editedItems[0] = %+v, want GitHub のいまの内容", edited)
	}
	if edited.Version == "" {
		t.Error("version が空。上書きを選んで送り返す値が無い")
	}
	// 止めたら書かない。直された内容が残っている。
	if got := gh.drafts["PVTI_b"].Body; got != "受け入れ条件を足した" {
		t.Errorf("GitHub の本文 = %q, want 直された内容のまま", got)
	}
	runs, err := mappings.ListRunsByAnnotation(t.Context(), id, "annot-1", 10)
	if err != nil {
		t.Fatalf("ListRunsByAnnotation: %v", err)
	}
	if len(runs) != 1 {
		t.Errorf("run の数 = %d, want 1（止めた回は記録しない）", len(runs))
	}

	// 見せた版を送り返すと上書きする。
	rec = update(edited.Version)
	if rec.Code != http.StatusCreated {
		t.Fatalf("上書きを選んだ送り直し: %d %s", rec.Code, rec.Body)
	}
	if got := gh.drafts["PVTI_b"].Body; got != "etoki が書き直した本文" {
		t.Errorf("GitHub の本文 = %q, want 送った内容で上書き", got)
	}
}

// 書き換える前に読めなければ、何も書かずに 502 で返す。何も書いていないので
// creation_incomplete ではない。
func TestCreateItems_DraftUnreadableIsBadGateway(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	hash := currentHash(t, r, id)

	first := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(hash))
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目の作成: %d %s", first.Code, first.Body)
	}
	// 書き換えは 1 回目の run を前提にする（ADR 0122）。
	baseRunID := decode[map[string]any](t, first)["runId"]
	// GitHub に繋がらず読めない。
	gh.readErr = errors.New("github: connection reset by peer")

	body := createBody(hash)
	body["baseRunId"] = baseRunID
	items, _ := body["items"].([]map[string]any)
	items[0]["previousItemId"] = "PVTI_a"
	seq, updates := gh.seq, gh.updates

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (%s)", rec.Code, rec.Body)
	}
	got := decode[apitypes.ErrorResponse](t, rec)
	if got.Code != apitypes.ErrorCodeGithubUnavailable {
		t.Errorf("code = %q, want %q", got.Code, apitypes.ErrorCodeGithubUnavailable)
	}
	// GitHub の手掛かりは本文に残す（ADR 0034）。
	if !strings.Contains(got.Error, "connection reset by peer") {
		t.Errorf("error = %q, want GitHub の手掛かりを含む", got.Error)
	}
	if gh.seq != seq {
		t.Errorf("読めなかったのに作っている: %d 件", gh.seq-seq)
	}
	if gh.updates != updates {
		t.Errorf("読めなかったのに書き換えている: %d 件", gh.updates-updates)
	}
	runs, err := mappings.ListRunsByAnnotation(t.Context(), id, "annot-1", 10)
	if err != nil {
		t.Fatalf("ListRunsByAnnotation: %v", err)
	}
	if len(runs) != 1 {
		t.Errorf("run の数 = %d, want 1", len(runs))
	}
}

func TestCreateItems_RejectsMismatchedContentHash(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody("stale-hash"))
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
	}
	// 同じ 409 でも打ち手は「解釈からやり直す」。文言ではなく code で分かる形に
	// しておく（画面は code から日本語を引く）。
	body := decode[apitypes.ErrorResponse](t, rec)
	if body.Code != apitypes.ErrorCodeContentHashMismatch {
		t.Errorf("code = %q, want %q", body.Code, apitypes.ErrorCodeContentHashMismatch)
	}
	if !strings.Contains(body.Error, "interpret again") {
		t.Errorf("解釈し直すべきことが返っていない: %q", body.Error)
	}
	if gh.seq != 0 {
		t.Errorf("hash が食い違っているのに GitHub を呼んでいる: %d 回", gh.seq)
	}

	run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run != nil {
		t.Errorf("hash が食い違っているのに run が記録されている: %+v", run)
	}
}

// 解釈のあとに作成が記録されていたら、何も作らずに 409 で止める（ADR 0122）。
// 別のタブで作られた・応答が届かなかった作成のあとに、前回ぶんを見ずに読んだ
// 解釈のまま押すと、消せない draft issue が重複する。
//
// 前提の省略（一度も作っていなかった解釈）と、古い前提（2 つ前の run）の両方を
// 見る。どちらかだけを見ると、省略を「照合しない」に倒す実装か、ID を比べずに
// 有無だけを見る実装が素通りする。
func TestCreateItems_RejectsCreationAfterInterpretation(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		// base は 2 回作ったあとに送る前提。runs は記録された run の ID（古い順）。
		base func(runs []any) any
	}{
		{"前提なし（一度も作っていなかった解釈）", func([]any) any { return nil }},
		{"古い前提（2 つ前の run）", func(runs []any) any { return runs[0] }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			gh := &stubGitHub{}
			r, mappings := newCreateRouter(t, gh)

			id := createTargetedBoard(t, r, "設計会")
			saveAnnotatedScene(t, r, id)

			// 1 回目と、それを前提にした 2 回目。どちらも通る。
			var runs []any
			var base any
			for range 2 {
				body := createBody(currentHash(t, r, id))
				if base != nil {
					body["baseRunId"] = base
				}
				rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
				if rec.Code != http.StatusCreated {
					t.Fatalf("前提どおりの作成: status = %d, want 201 (%s)", rec.Code, rec.Body)
				}
				base = decode[map[string]any](t, rec)["runId"]
				runs = append(runs, base)
			}
			calls := gh.seq

			body := createBody(currentHash(t, r, id))
			if b := tc.base(runs); b != nil {
				body["baseRunId"] = b
			}
			rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
			if rec.Code != http.StatusConflict {
				t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
			}
			got := decode[apitypes.ErrorResponse](t, rec)
			if got.Code != apitypes.ErrorCodeCreationConflict {
				t.Errorf("code = %q, want %q", got.Code, apitypes.ErrorCodeCreationConflict)
			}
			if gh.seq != calls {
				t.Errorf("前提が食い違っているのに GitHub を呼んでいる: %d 回", gh.seq-calls)
			}
			run, err := mappings.FindLatestRun(t.Context(), id, "annot-1")
			if err != nil {
				t.Fatalf("FindLatestRun: %v", err)
			}
			if run == nil || float64(run.ID) != runs[1] {
				t.Errorf("最新 run = %+v, want %v のまま（何も記録しない）", run, runs[1])
			}
		})
	}
}

func TestCreateItems_NotFound(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	if rec := do(t, r, http.MethodPost, itemsPath(id, "no-such-annot"), createBody(currentHash(t, r, id))); rec.Code != http.StatusNotFound {
		t.Errorf("注釈が無い: status = %d, want 404 (%s)", rec.Code, rec.Body)
	}
	if rec := do(t, r, http.MethodPost, itemsPath("no-such-board", "annot-1"), createBody(currentHash(t, r, id))); rec.Code != http.StatusNotFound {
		t.Errorf("ボードが無い: status = %d, want 404 (%s)", rec.Code, rec.Body)
	}
}

// ---------------------------------------------------------------------------
// 作成先の設定と候補一覧（ADR 0014）
// ---------------------------------------------------------------------------

func targetPath(boardID string) string { return "/api/boards/" + boardID + "/target" }

func setTargetBody() map[string]string {
	return map[string]string{
		"repositoryOwner": "acme",
		"repositoryName":  "web",
		"projectId":       "PVT_1",
	}
}

// 新しいボードは作成先を持って生まれる。候補は書ける Project だけに絞って
// あるので、書ける先を 1 つも持たない人はここまで来られない（ADR 0017）。
func TestCreateBoard_StartsWithTarget(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})
	id := createBoard(t, r, "設計会")

	got := decode[map[string]any](t, do(t, r, http.MethodGet, "/api/boards/"+id, nil))
	if got["projectId"] != "PVT_1" || got["repositoryOwner"] != "acme" {
		t.Errorf("作成先が入っていない: %+v", got)
	}
	if got["targetLocked"] != false {
		t.Errorf("targetLocked = %v, want false", got["targetLocked"])
	}
}

// 作成先を省いたら作れない。「ボードの作成にはリポジトリへのアクセス権が
// 要る」を、この 1 本で守っている（ADR 0017）。
func TestCreateBoard_RequiresTarget(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})

	for name, body := range map[string]map[string]string{
		"作成先が無い":      {"name": "設計会"},
		"project が無い": {"name": "設計会", "repositoryOwner": "acme", "repositoryName": "web"},
		"リポジトリが無い":    {"name": "設計会", "projectId": "PVT_1"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			rec := do(t, r, http.MethodPost, "/api/boards", body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body)
			}
		})
	}
}

func TestSetBoardTarget_StoresAndReturnsBoard(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})
	id := createBoard(t, r, "設計会")

	rec := do(t, r, http.MethodPut, targetPath(id), setTargetBody())
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}

	got := decode[map[string]any](t, rec)
	if got["repositoryOwner"] != "acme" || got["repositoryName"] != "web" || got["projectId"] != "PVT_1" {
		t.Errorf("設定後のボード = %+v", got)
	}

	// 読み直しても残っている。
	again := decode[map[string]any](t, do(t, r, http.MethodGet, "/api/boards/"+id, nil))
	if again["projectId"] != "PVT_1" {
		t.Errorf("projectId = %v, want PVT_1", again["projectId"])
	}
}

// 最初の draft issue を作ると固定される。以後の変更は 409。
func TestSetBoardTarget_ConflictsAfterFirstCreation(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})
	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(currentHash(t, r, id)))
	if rec.Code != http.StatusCreated {
		t.Fatalf("作成に失敗: %d %s", rec.Code, rec.Body)
	}

	rec = do(t, r, http.MethodPut, targetPath(id), map[string]string{
		"repositoryOwner": "acme", "repositoryName": "other", "projectId": "PVT_2",
	})
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
	}

	// 固定は状態として返る。フロントは sync_runs を数えられない。
	got := decode[map[string]any](t, do(t, r, http.MethodGet, "/api/boards/"+id, nil))
	if got["targetLocked"] != true {
		t.Errorf("targetLocked = %v, want true", got["targetLocked"])
	}
	if got["repositoryName"] != "web" {
		t.Errorf("作成先が変わっている: %v", got["repositoryName"])
	}
}

func TestSetBoardTarget_RejectsIncomplete(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})
	id := createBoard(t, r, "設計会")

	rec := do(t, r, http.MethodPut, targetPath(id), map[string]string{
		"repositoryOwner": "acme", "repositoryName": "web", "projectId": "",
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body)
	}
}

func TestSetBoardTarget_NotFound(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})

	rec := do(t, r, http.MethodPut, targetPath("missing"), setTargetBody())
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (%s)", rec.Code, rec.Body)
	}
}

// 作成先が未選択のボードには作れない。設定不足なので 422。
//
// 新規には生まれない形だが（ADR 0017）、移行前のボードは未選択のまま残るので
// 経路は消えない。API を通さずに作って確かめる。
func TestCreateItems_RejectsBoardWithoutTarget(t *testing.T) {
	t.Parallel()

	r, boards := newCreateRouterWithBoards(t, &stubGitHub{})

	if err := boards.Create(t.Context(), port.Board{
		ID: "legacy", Name: "移行前のボード", Scene: annotatedScene,
		CreatedAt: fixedTime, UpdatedAt: fixedTime,
	}); err != nil {
		t.Fatalf("seed legacy board: %v", err)
	}

	rec := do(t, r, http.MethodPost, itemsPath("legacy", "annot-1"),
		createBody(currentHash(t, r, "legacy")))
	if rec.Code != http.StatusUnprocessableEntity {
		t.Fatalf("status = %d, want 422 (%s)", rec.Code, rec.Body)
	}
}

func TestListRepositories(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{repos: []port.Repository{{Owner: "acme", Name: "web", Description: "フロント"}}}
	r, _ := newCreateRouter(t, gh)

	got := decode[apitypes.RepositoryList](t,
		do(t, r, http.MethodGet, "/api/github/repositories", nil))
	if len(got.Repositories) != 1 {
		t.Fatalf("len = %d, want 1 (%+v)", len(got.Repositories), got)
	}
	if got.Repositories[0].Owner != "acme" || got.Repositories[0].Name != "web" {
		t.Errorf("repositories[0] = %+v", got.Repositories[0])
	}
	// 取り切ったので打ち切っていない。**ここを見ないと、常に true を返す
	// 実装でも「打ち切りが出る」側のテストだけで緑になる**（ADR 0054）。
	if got.Truncated {
		t.Error("truncated = true, want false")
	}
}

// 打ち切ったことを画面まで運ぶ（ADR 0054）。黙って切ると、目当てが出ない
// 利用者は「権限が無いのか」「上限の外なのか」を区別できない（中核思想 3）。
func TestListRepositories_ReportsTruncation(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{
		repos:     []port.Repository{{Owner: "acme", Name: "web"}},
		truncated: true,
	}
	r, _ := newCreateRouter(t, gh)

	got := decode[apitypes.RepositoryList](t,
		do(t, r, http.MethodGet, "/api/github/repositories", nil))
	if !got.Truncated {
		t.Error("truncated = false, want true")
	}
}

// 0 件でも null ではなく配列を返す。**包んだあとも同じ。** repositories が
// null になると、画面は長さを見る前に落ちる。
func TestListRepositories_EmptyIsArray(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})

	rec := do(t, r, http.MethodGet, "/api/github/repositories", nil)
	if body := strings.TrimSpace(rec.Body.String()); body != `{"repositories":[],"truncated":false}` {
		t.Errorf("body = %q", body)
	}
}

func TestListRepositoryProjects(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{projects: []port.Project{{ID: "PVT_9", Number: 3, Title: "ロードマップ"}}}
	r, _ := newCreateRouter(t, gh)

	got := decode[[]map[string]any](t, do(t, r,
		http.MethodGet, "/api/github/repositories/acme/web/projects", nil))
	if len(got) != 1 {
		t.Fatalf("len = %d, want 1 (%+v)", len(got), got)
	}
	if got[0]["id"] != "PVT_9" || got[0]["title"] != "ロードマップ" {
		t.Errorf("projects[0] = %+v", got[0])
	}
}

// GitHub 側の失敗は 502。500 にすると etoki の不具合と読めてしまい、
// トークンの権限不足やレート制限であることが伝わらない。
func TestListRepositories_GitHubFailureIsBadGateway(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{listErr: errors.New("github api: 401: Bad credentials")})

	rec := do(t, r, http.MethodGet, "/api/github/repositories", nil)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502 (%s)", rec.Code, rec.Body)
	}
}

// GitHub 未設定でもサーバーは起動する。一覧だけが「設定されていない」と返す。
func TestListRepositories_UnavailableWithoutGitHub(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, nil)

	rec := do(t, r, http.MethodGet, "/api/github/repositories", nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (%s)", rec.Code, rec.Body)
	}
	if code := decode[apitypes.ErrorResponse](t, rec).Code; code != apitypes.ErrorCodeGithubNotConfigured {
		t.Errorf("code = %q, want %q", code, apitypes.ErrorCodeGithubNotConfigured)
	}
}

// 作成先の Project のフィールドを確かめる口（ADR 0088）。足りない役割を返し、
// 名前は返さない。
//
// 切れると: 画面が足りないものを並べられないか、契約に無い形（null や名前）が
// 応答に出る。
func TestCheckProjectFields(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{fields: []port.ProjectField{
		{ID: "F_kind", Name: "Kind", DataType: "SINGLE_SELECT", Options: []port.ProjectFieldOption{
			{ID: "O_epic", Name: "epic"},
		}},
	}}
	r, _ := newCreateRouter(t, gh)

	rec := do(t, r, http.MethodGet, "/api/github/projects/PVT_9/fields", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	got := decode[apitypes.ProjectFieldsCheck](t, rec)
	if got.ProjectID != "PVT_9" {
		t.Errorf("projectId = %q, want PVT_9", got.ProjectID)
	}
	if got.Status != apitypes.ProjectFieldsStatusMissing {
		t.Errorf("status = %q, want missing", got.Status)
	}
	want := []apitypes.ProjectFieldRequirement{
		apitypes.ProjectFieldRequirementKindIssue, apitypes.ProjectFieldRequirementParent,
	}
	if !slices.Equal(got.MissingFields, want) {
		t.Errorf("missingFields = %q, want %q", got.MissingFields, want)
	}
	// 名前（Kind / Parent）は応答に載せない。設定で変わるので、画面に写させない。
	if body := rec.Body.String(); strings.Contains(body, "Kind") || strings.Contains(body, "Parent") {
		t.Errorf("フィールドの名前が応答に出ている: %s", body)
	}
}

// 揃っていれば ok で、足りないものは null ではなく空配列。
func TestCheckProjectFields_OKHasEmptyArray(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{})

	rec := do(t, r, http.MethodGet, "/api/github/projects/PVT_9/fields", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	if body := strings.TrimSpace(rec.Body.String()); body != `{"missingFields":[],"projectId":"PVT_9","status":"ok"}` {
		t.Errorf("body = %q", body)
	}
}

// GitHub に問い合わせられなければ 200 の unknown。一覧の口のように 502 に
// しない（ADR 0088）。
//
// 切れると: GitHub が一時的に落ちているだけで、選択の画面に失敗が出る。
func TestCheckProjectFields_UnknownWhenGitHubFails(t *testing.T) {
	t.Parallel()

	r, _ := newCreateRouter(t, &stubGitHub{fieldsErr: errors.New("github api: 502")})

	rec := do(t, r, http.MethodGet, "/api/github/projects/PVT_9/fields", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body)
	}
	got := decode[apitypes.ProjectFieldsCheck](t, rec)
	if got.Status != apitypes.ProjectFieldsStatusUnknown || len(got.MissingFields) != 0 {
		t.Errorf("got = %+v, want unknown with no missing fields", got)
	}
}

// parentItemId は境界から usecase まで運ばれ、GitHub にある epic のいまの
// タイトルが子の Parent に入る（ADR 0134）。epic は書き換えない。
//
// 切れると: 詰め替えで parentItemId を落とすと、子は親の無い issue として作られる。
func TestCreateItems_ParentItemIDPointsAtAnEpicOnGitHub(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, _ := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	hash := currentHash(t, r, id)

	first := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(hash))
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目の作成: %d %s", first.Code, first.Body)
	}
	gh.putDraft("PVTI_a", port.DraftIssue{Title: "決済フローの見直し（GitHub で直した）"})

	body := map[string]any{
		"summary":     "子を足す",
		"contentHash": hash,
		// 子を足すのは 1 回目の run を前提にする（ADR 0122）。
		"baseRunId": decode[map[string]any](t, first)["runId"],
		"items": []map[string]any{
			{"localId": "i9", "kind": "issue", "title": "返金導線の整理", "parentItemId": "PVTI_a"},
		},
	}
	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201 (%s)", rec.Code, rec.Body)
	}
	if got := gh.parents["PVTI_c"]; got != "決済フローの見直し（GitHub で直した）" {
		t.Errorf("Parent = %q, want GitHub のいまのタイトル", got)
	}
	if got := gh.drafts["PVTI_a"].Title; got != "決済フローの見直し（GitHub で直した）" {
		t.Errorf("epic を書き換えている: %q", got)
	}
}

// parentItemId の空文字は省略（親にしない）に畳まず、400 で弾く。
//
// 切れると: 空文字を省略に落とすと、親を指したつもりの子が親なしで作られる。
func TestCreateItems_RejectsEmptyParentItemID(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, _ := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	body := createBody(currentHash(t, r, id))
	items, _ := body["items"].([]map[string]any)
	items[1]["parentItemId"] = ""
	delete(items[1], "parentLocalId")

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body)
	}
	if got := decode[apitypes.ErrorResponse](t, rec); got.Code != apitypes.ErrorCodeInvalidInput {
		t.Errorf("code = %q, want %q", got.Code, apitypes.ErrorCodeInvalidInput)
	}
	if gh.seq != 0 {
		t.Errorf("弾いたのに作っている: %d 件", gh.seq)
	}
}

// 親に指した epic が GitHub で issue に変換されていたら、parent_unavailable の
// 409 で止める（ADR 0134）。書き換える相手が無くなった draft_unavailable とは
// 打ち手が違う（選び直すのは親）。
func TestCreateItems_ParentUnavailable(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, _ := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	hash := currentHash(t, r, id)

	first := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(hash))
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目の作成: %d %s", first.Code, first.Body)
	}
	gh.converted = map[string]bool{"PVTI_a": true}
	seq := gh.seq

	body := map[string]any{
		"summary":     "子を足す",
		"contentHash": hash,
		// 子を足すのは 1 回目の run を前提にする（ADR 0122）。
		"baseRunId": decode[map[string]any](t, first)["runId"],
		"items": []map[string]any{
			{"localId": "i9", "kind": "issue", "title": "返金導線の整理", "parentItemId": "PVTI_a"},
		},
	}
	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
	}
	if got := decode[apitypes.ErrorResponse](t, rec); got.Code != apitypes.ErrorCodeParentUnavailable {
		t.Errorf("code = %q, want %q", got.Code, apitypes.ErrorCodeParentUnavailable)
	}
	if gh.seq != seq {
		t.Errorf("止めたのに作っている: %d 件", gh.seq-seq)
	}
}

// 書き換え先が draft issue でなくなっていたら（#434）、何も書かずに 409 で止め、
// 項目ごとの理由を返す。同時に直された項目があれば、それも同じ本文に載せる。
func TestCreateItems_StopsWhenTheTargetIsNoLongerADraft(t *testing.T) {
	t.Parallel()

	gh := &stubGitHub{}
	r, mappings := newCreateRouter(t, gh)

	id := createTargetedBoard(t, r, "設計会")
	saveAnnotatedScene(t, r, id)
	hash := currentHash(t, r, id)

	first := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), createBody(hash))
	if first.Code != http.StatusCreated {
		t.Fatalf("1 回目の作成: %d %s", first.Code, first.Body)
	}
	// epic は issue に変換され、issue は直された。
	gh.converted = map[string]bool{"PVTI_a": true}
	gh.putDraft("PVTI_b", port.DraftIssue{Title: "Stripe SDK の更新", Body: "受け入れ条件を足した"})

	body := createBody(hash)
	// 書き換えは 1 回目の run を前提にする（ADR 0122）。
	body["baseRunId"] = decode[map[string]any](t, first)["runId"]
	items, _ := body["items"].([]map[string]any)
	items[0]["previousItemId"] = "PVTI_a"
	items[1]["previousItemId"] = "PVTI_b"
	seq, updates := gh.seq, gh.updates

	rec := do(t, r, http.MethodPost, itemsPath(id, "annot-1"), body)
	if rec.Code != http.StatusConflict {
		t.Fatalf("status = %d, want 409 (%s)", rec.Code, rec.Body)
	}
	conflict := decode[apitypes.CreationConflict](t, rec)
	if conflict.Code != apitypes.ErrorCodeDraftUnavailable {
		t.Errorf("code = %q, want %q", conflict.Code, apitypes.ErrorCodeDraftUnavailable)
	}
	want := []apitypes.UnavailableDraftIssue{{ItemID: "PVTI_a", Reason: apitypes.UnavailableReasonConverted}}
	if !slices.Equal(conflict.UnavailableItems, want) {
		t.Errorf("unavailableItems = %+v, want %+v", conflict.UnavailableItems, want)
	}
	if len(conflict.EditedItems) != 1 || conflict.EditedItems[0].ItemID != "PVTI_b" {
		t.Errorf("editedItems = %+v, want 直された PVTI_b", conflict.EditedItems)
	}
	if gh.seq != seq {
		t.Errorf("止めたのに作っている: %d 件", gh.seq-seq)
	}
	if gh.updates != updates {
		t.Errorf("止めたのに書き換えている: %d 件", gh.updates-updates)
	}
	runs, err := mappings.ListRunsByAnnotation(t.Context(), id, "annot-1", 10)
	if err != nil {
		t.Fatalf("ListRunsByAnnotation: %v", err)
	}
	if len(runs) != 1 {
		t.Errorf("run の数 = %d, want 1（止めた回は記録しない）", len(runs))
	}
}
