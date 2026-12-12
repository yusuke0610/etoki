package usecase_test

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// 届いたか分からない書き込みを、開発者が GitHub を見て確かめた結果で解く
// （ADR 0126、#439）。

// resolvedAt は確かめた時刻。記録した時刻（baseTime）と違う値にして、どちらを
// 書いたかを見分けられるようにする。
var resolvedAt = time.Date(2026, 8, 12, 9, 0, 0, 0, time.UTC)

// itemURL は GitHub で item を開いたときの URL。土台は作成先の Project のもの
// （ADR 0057 の形）。
const itemURL = "https://github.com/users/acme/projects/1/views/1?pane=issue&itemId=4242"

// seedUnconfirmed は annot-1 に確定した epic 1 件と、未確定の作成と更新を 1 件ずつ
// 記録し、行の ID を LocalID で引けるように返す。
func seedUnconfirmed(t *testing.T, mappings *fakeMappings) map[string]int64 {
	t.Helper()

	confirmed := port.SyncItem{
		ItemID: "PVTI_epic", Kind: port.KindEpic, Title: "決済まわり",
		LocalID: "e1", Action: port.ActionCreated, Confirmed: true, CreatedAt: baseTime,
	}
	creation := port.SyncItem{
		Kind: port.KindIssue, Title: "返金導線", Body: "返金の本文",
		LocalID: "c1", Action: port.ActionCreated, CreatedAt: baseTime,
	}
	update := port.SyncItem{
		ItemID: "PVTI_epic", Kind: port.KindEpic, Title: "決済まわりの整備",
		LocalID: "u1", Action: port.ActionUpdated, CreatedAt: baseTime,
	}
	if _, err := mappings.SaveRun(t.Context(), port.SyncRun{
		BoardID: "board-1", AnnotationID: "annot-1", ContentHash: "h1",
		CreatedAt: baseTime, Outcome: port.OutcomeComplete,
		Items: []port.SyncItem{confirmed},
	}); err != nil {
		t.Fatalf("SaveRun: %v", err)
	}
	if _, err := mappings.SaveRun(t.Context(), port.SyncRun{
		BoardID: "board-1", AnnotationID: "annot-1", ContentHash: "h2",
		CreatedAt: baseTime, Outcome: port.OutcomeIncomplete, Error: "boom",
		Items: []port.SyncItem{creation, update},
	}); err != nil {
		t.Fatalf("SaveRun: %v", err)
	}

	ids := map[string]int64{}
	for _, run := range mappings.runs {
		for _, it := range run.Items {
			ids[it.LocalID] = it.ID
		}
	}
	return ids
}

func newResolutionService(gh *fakeGitHub, mappings *fakeMappings) *usecase.CreationService {
	boards := &fakeBoards{board: newBoard(interpretScene)}
	return usecase.NewCreationService(boards, mappings, gh, usecase.NewBoardLocks(),
		usecase.WithCreationClock(func() time.Time { return resolvedAt }))
}

func openLocalIDs(t *testing.T, mappings *fakeMappings) []string {
	t.Helper()

	open, err := mappings.ListUnconfirmedItemsByBoard(t.Context(), "board-1")
	if err != nil {
		t.Fatalf("ListUnconfirmedItemsByBoard: %v", err)
	}
	var ids []string
	for _, it := range open["annot-1"] {
		ids = append(ids, it.LocalID)
	}
	return ids
}

// 「無かった」は GitHub に問い合わせず、その 1 件を一覧から外すだけ。
func TestResolveUnconfirmed_Absent(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{}
	mappings := &fakeMappings{}
	ids := seedUnconfirmed(t, mappings)

	if err := newResolutionService(gh, mappings).ResolveUnconfirmed(t.Context(),
		"board-1", "annot-1", ids["c1"], usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionAbsent}); err != nil {
		t.Fatalf("ResolveUnconfirmed() = %v", err)
	}

	if got, want := openLocalIDs(t, mappings), []string{"u1"}; !slices.Equal(got, want) {
		t.Errorf("未確定 = %v, want %v", got, want)
	}
	if !mappings.resolvedAt[ids["c1"]].Equal(resolvedAt) {
		t.Errorf("確かめた時刻 = %v, want %v", mappings.resolvedAt[ids["c1"]], resolvedAt)
	}
	// **GitHub には何も問い合わせず、何も書かない。**
	if len(gh.lookups) != 0 || len(gh.calls) != 0 {
		t.Errorf("GitHub = %+v / %+v, want 触らない", gh.lookups, gh.calls)
	}
}

// 「在った」更新は相手の ID をすでに持つので、GitHub に問い合わせない。書いた
// 中身が「いま GitHub に在るもの」になる。
func TestResolveUnconfirmed_PresentUpdate(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{}
	mappings := &fakeMappings{}
	ids := seedUnconfirmed(t, mappings)

	if err := newResolutionService(gh, mappings).ResolveUnconfirmed(t.Context(),
		"board-1", "annot-1", ids["u1"], usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent}); err != nil {
		t.Fatalf("ResolveUnconfirmed() = %v", err)
	}

	if got, want := openLocalIDs(t, mappings), []string{"c1"}; !slices.Equal(got, want) {
		t.Errorf("未確定 = %v, want %v", got, want)
	}
	items, err := mappings.ListItemsByAnnotation(t.Context(), "board-1", "annot-1")
	if err != nil {
		t.Fatalf("ListItemsByAnnotation: %v", err)
	}
	if len(items) != 1 || items[0].ItemID != "PVTI_epic" || items[0].Title != "決済まわりの整備" {
		t.Errorf("畳み込み = %+v, want 更新した中身", items)
	}
	if len(gh.lookups) != 0 || len(gh.calls) != 0 {
		t.Errorf("GitHub = %+v / %+v, want 触らない", gh.lookups, gh.calls)
	}
}

// 「在った」作成は、貼られた URL の識別子で作成先の Project を引き、見つけた
// item と結ぶ。**読むだけで、GitHub には何も書かない。**
func TestResolveUnconfirmed_PresentCreation(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{projectItems: map[string][]port.ProjectItem{
		"PVT_1": {{ItemID: "PVTI_found", DatabaseID: 4242, DraftIssue: true}},
		// 別の Project の同じ識別子。こちらを結んではいけない。
		"PVT_other": {{ItemID: "PVTI_wrong", DatabaseID: 4242, DraftIssue: true}},
	}}
	mappings := &fakeMappings{}
	ids := seedUnconfirmed(t, mappings)

	if err := newResolutionService(gh, mappings).ResolveUnconfirmed(t.Context(),
		"board-1", "annot-1", ids["c1"], usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL}); err != nil {
		t.Fatalf("ResolveUnconfirmed() = %v", err)
	}

	if want := []itemLookup{{"PVT_1", 4242}}; !slices.Equal(gh.lookups, want) {
		t.Errorf("引いた item = %+v, want %+v（ボードの作成先で引く）", gh.lookups, want)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub への書き込み = %+v, want 無し", gh.calls)
	}

	items, err := mappings.ListItemsByAnnotation(t.Context(), "board-1", "annot-1")
	if err != nil {
		t.Fatalf("ListItemsByAnnotation: %v", err)
	}
	found := slices.IndexFunc(items, func(it port.SyncItem) bool { return it.LocalID == "c1" })
	if found < 0 {
		t.Fatalf("畳み込み = %+v, want 確かめた作成が入る", items)
	}
	if got := items[found]; got.ItemID != "PVTI_found" || got.ItemDatabaseID != 4242 || got.Title != "返金導線" {
		t.Errorf("確かめた作成 = %+v, want PVTI_found / 4242 / 記録した中身", got)
	}
}

// URL の形で弾くもの、GitHub で確かめて弾くもの。**どれも何も書かない。**
func TestResolveUnconfirmed_Rejects(t *testing.T) {
	t.Parallel()

	draft := func(id string, dbID int64) port.ProjectItem {
		return port.ProjectItem{ItemID: id, DatabaseID: dbID, DraftIssue: true}
	}

	for _, tc := range []struct {
		name    string
		local   string
		answer  usecase.UnconfirmedAnswer
		items   []port.ProjectItem
		trunc   bool
		want    error
		lookups int
	}{
		{"在った作成に URL が無い", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent}, nil, false, usecase.ErrInvalidInput, 0},
		{"URL に itemId が無い", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: "https://github.com/users/acme/projects/1"},
			nil, false, usecase.ErrInvalidInput, 0},
		{"itemId が数でない", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: "https://github.com/x?itemId=abc"},
			nil, false, usecase.ErrInvalidInput, 0},
		{"itemId が 0", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: "https://github.com/x?itemId=0"},
			nil, false, usecase.ErrInvalidInput, 0},
		{"URL として読めない", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: "://itemId=1"},
			nil, false, usecase.ErrInvalidInput, 0},
		// 送り忘れを「無かった」に倒さない。
		{"結果が無い", "c1",
			usecase.UnconfirmedAnswer{}, nil, false, usecase.ErrInvalidInput, 0},
		{"知らない結果", "c1",
			usecase.UnconfirmedAnswer{Resolution: "maybe"}, nil, false, usecase.ErrInvalidInput, 0},
		{"無かったのに URL", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionAbsent, ItemURL: itemURL}, nil, false, usecase.ErrInvalidInput, 0},
		{"更新に URL", "u1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL}, nil, false, usecase.ErrInvalidInput, 0},
		{"Project に無い", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL},
			[]port.ProjectItem{draft("PVTI_x", 1)}, false, usecase.ErrItemNotInProject, 1},
		{"辿りきれなかった", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL},
			nil, true, usecase.ErrItemLookupTruncated, 1},
		{"draft issue でない", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL},
			[]port.ProjectItem{{ItemID: "PVTI_issue", DatabaseID: 4242}}, false, usecase.ErrItemNotDraftIssue, 1},
		// このボードの記録がすでに指している item。別の注釈のものでも結ばない。
		{"記録済みの item", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL},
			[]port.ProjectItem{draft("PVTI_epic", 4242)}, false, usecase.ErrItemAlreadyRecorded, 1},
		{"別の注釈で記録済みの item", "c1",
			usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL},
			[]port.ProjectItem{draft("PVTI_annot2", 4242)}, false, usecase.ErrItemAlreadyRecorded, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			gh := &fakeGitHub{
				projectItems:   map[string][]port.ProjectItem{"PVT_1": tc.items},
				itemsTruncated: tc.trunc,
			}
			mappings := &fakeMappings{}
			ids := seedUnconfirmed(t, mappings)
			if _, err := mappings.SaveRun(t.Context(), port.SyncRun{
				BoardID: "board-1", AnnotationID: "annot-2", ContentHash: "h9",
				CreatedAt: baseTime, Outcome: port.OutcomeComplete,
				Items: []port.SyncItem{{
					ItemID: "PVTI_annot2", Kind: port.KindIssue, Title: "別の絵",
					LocalID: "x1", Action: port.ActionCreated, Confirmed: true, CreatedAt: baseTime,
				}},
			}); err != nil {
				t.Fatalf("SaveRun: %v", err)
			}

			err := newResolutionService(gh, mappings).ResolveUnconfirmed(t.Context(),
				"board-1", "annot-1", ids[tc.local], tc.answer)
			if !errors.Is(err, tc.want) {
				t.Fatalf("ResolveUnconfirmed() = %v, want %v", err, tc.want)
			}

			// 入力だけで決まる 400 は GitHub に問い合わせる前に返す。
			if len(gh.lookups) != tc.lookups {
				t.Errorf("問い合わせ = %d 回, want %d", len(gh.lookups), tc.lookups)
			}
			if got, want := openLocalIDs(t, mappings), []string{"c1", "u1"}; !slices.Equal(got, want) {
				t.Errorf("未確定 = %v, want %v（弾いたのに書いた）", got, want)
			}
			if len(mappings.resolvedAt) != 0 {
				t.Errorf("確かめた記録 = %v, want 無し", mappings.resolvedAt)
			}
		})
	}
}

// 確かめられるのは、その注釈の未確定の一覧に出ている行だけ。
func TestResolveUnconfirmed_UnknownRecord(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name       string
		annotation string
		local      string
	}{
		{"別の注釈", "annot-2", "c1"},
		{"確定した行", "annot-1", "e1"},
		{"無い行", "annot-1", ""},
	} {
		gh := &fakeGitHub{}
		mappings := &fakeMappings{}
		ids := seedUnconfirmed(t, mappings)
		record := ids[tc.local]
		if tc.local == "" {
			record = 9999
		}

		err := newResolutionService(gh, mappings).ResolveUnconfirmed(t.Context(),
			"board-1", tc.annotation, record, usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionAbsent})
		if !errors.Is(err, usecase.ErrUnconfirmedItemNotFound) {
			t.Errorf("%s: ResolveUnconfirmed() = %v, want ErrUnconfirmedItemNotFound", tc.name, err)
		}
		if len(mappings.resolvedAt) != 0 {
			t.Errorf("%s: 確かめた記録 = %v, want 無し", tc.name, mappings.resolvedAt)
		}
	}
}

// GitHub に問い合わせられなかったら書かない。元のエラーは辿れるまま返す。
func TestResolveUnconfirmed_LookupFails(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{findErr: port.ErrForbidden}
	mappings := &fakeMappings{}
	ids := seedUnconfirmed(t, mappings)

	err := newResolutionService(gh, mappings).ResolveUnconfirmed(t.Context(),
		"board-1", "annot-1", ids["c1"], usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionPresent, ItemURL: itemURL})
	if !errors.Is(err, port.ErrForbidden) || !errors.Is(err, usecase.ErrItemLookupFailed) {
		t.Fatalf("ResolveUnconfirmed() = %v, want ErrForbidden と ErrItemLookupFailed", err)
	}
	if len(mappings.resolvedAt) != 0 {
		t.Errorf("確かめた記録 = %v, want 無し", mappings.resolvedAt)
	}
}

// 作成と同じくボード単位で直列化する。作成の途中で確かめると、作成が記録する
// item と確かめた item が同じでも、記録済みかどうかの照合をすり抜ける。
func TestResolveUnconfirmed_WaitsForBoardLock(t *testing.T) {
	t.Parallel()

	locks := usecase.NewBoardLocks()
	release, err := locks.Acquire(t.Context(), "board-1")
	if err != nil {
		t.Fatalf("Acquire: %v", err)
	}
	defer release()

	mappings := &fakeMappings{}
	ids := seedUnconfirmed(t, mappings)
	svc := usecase.NewCreationService(&fakeBoards{board: newBoard(interpretScene)},
		mappings, &fakeGitHub{}, locks)

	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	err = svc.ResolveUnconfirmed(ctx, "board-1", "annot-1", ids["c1"],
		usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionAbsent})
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("ResolveUnconfirmed() = %v, want ロックを待って切れる", err)
	}
	if len(mappings.resolvedAt) != 0 {
		t.Errorf("確かめた記録 = %v, want 無し", mappings.resolvedAt)
	}
}
