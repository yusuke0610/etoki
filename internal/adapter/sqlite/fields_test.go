package sqlite_test

import (
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
	"github.com/yusuke0610/etoki/port"
)

// 種別と親を設定し終えたかを行ごとに持つ（ADR 0139、#441）。

// notSet は draft issue は書けたが、種別か親の設定で止まった 1 件。
func notSet(localID, itemID string, kind port.ItemKind, parent *string) port.SyncItem {
	it := item(localID, itemID, kind, parent)
	it.Fields = port.FieldsNotSet
	return it
}

// 設定し終えたかどうかが、書いて読んだあとも行ごとに残る。**値を 2 通り
// 混ぜる。** 全部同じ値だと、列を読まずに既定値を返す実装でも通る。
func TestSaveRun_RecordsFields(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		item("e1", "PVTI_e", port.KindEpic, nil),
		notSet("i1", "PVTI_i", port.KindIssue, ptr("e1")),
		unconfirmed("u1", "", port.ActionCreated),
	)

	run, err := repo.FindLatestRun(t.Context(), "board-1", "annot-1")
	if err != nil || run == nil {
		t.Fatalf("FindLatestRun = %+v, %v", run, err)
	}
	want := map[string]port.FieldsResult{
		"e1": port.FieldsSet,
		"i1": port.FieldsNotSet,
		// 届いたか分からない行は設定に進んでいない。
		"u1": port.FieldsNotSet,
	}
	assertFields(t, "run", run.Items, want)

	// 畳み込み（画面が「GitHub にある」に出すもの）でも同じ値が出る。届いたか
	// 分からない u1 は畳み込みに出ない。
	confirmed := map[string]port.FieldsResult{"e1": port.FieldsSet, "i1": port.FieldsNotSet}
	assertFields(t, "畳み込み", foldedItems(t, repo, "board-1", "annot-1"), confirmed)
	// ボード全体の畳み込みも同じ列の並びを読む。**not_set の i1 も残る。**
	// 一覧から落とす退行は、残った行の値だけを見ていると通る。
	byBoard, err := repo.ListItemsByBoard(t.Context(), "board-1")
	if err != nil {
		t.Fatalf("ListItemsByBoard: %v", err)
	}
	assertFields(t, "ボードの畳み込み", byBoard["annot-1"], confirmed)
	// 未確定の一覧も読む。
	unconfirmedByBoard, err := repo.ListUnconfirmedItemsByBoard(t.Context(), "board-1")
	if err != nil {
		t.Fatalf("ListUnconfirmedItemsByBoard: %v", err)
	}
	if got := unconfirmedByBoard["annot-1"]; len(got) != 1 || got[0].Fields != port.FieldsNotSet {
		t.Errorf("未確定 = %+v, want u1 が not_set", got)
	}
}

// 決まっていない値は書かない。ゼロ値を通すと、詰め替えで写し忘れた行が
// 「記録していなかった頃の行」に紛れ、印が出ないまま見分けられない。
func TestSaveRun_RejectsUndecidedFields(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	for _, tc := range []struct {
		name   string
		fields port.FieldsResult
	}{
		{"書き忘れ（ゼロ値）", port.FieldsUnknown},
		{"知らない値", "maybe"},
	} {
		it := item("e1", "PVTI_e", port.KindEpic, nil)
		it.Fields = tc.fields
		if _, err := repo.SaveRun(t.Context(), port.SyncRun{
			BoardID: "board-1", AnnotationID: "annot-1",
			ContentHash: "hash-1", CreatedAt: baseTime, Outcome: port.OutcomeComplete,
			Items: []port.SyncItem{it},
		}); err == nil {
			t.Errorf("%s: SaveRun が通った", tc.name)
		}
	}

	// 弾いた run は何も書いていない。
	if run, err := repo.FindLatestRun(t.Context(), "board-1", "annot-1"); err != nil || run != nil {
		t.Errorf("FindLatestRun = %+v, %v, want 何も無い", run, err)
	}
}

// 届いたか分からない行で「設定し終えた」は意味が決まらない。SaveRun でも、
// それを通らない書き込み（復元や保守の SQL）でも弾く。
func TestSaveRun_RejectsSetOnUnconfirmed(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	it := unconfirmed("u1", "PVTI_u", port.ActionUpdated)
	it.Fields = port.FieldsSet
	if _, err := repo.SaveRun(t.Context(), port.SyncRun{
		BoardID: "board-1", AnnotationID: "annot-1",
		ContentHash: "hash-1", CreatedAt: baseTime,
		Outcome: port.OutcomeIncomplete, Error: "boom",
		Items: []port.SyncItem{it},
	}); err == nil {
		t.Error("未確定で設定済みの SaveRun が通った")
	}
	// 弾いた保存は run も行も残さない。
	assertNoRunPersisted(t, db, repo)
}

// assertFields は、行の集合が want と過不足なく一致し、行ごとの Fields が
// want の値であることを見る。残った行の値だけを比べると、行が落ちても通る。
func assertFields(t *testing.T, label string, items []port.SyncItem, want map[string]port.FieldsResult) {
	t.Helper()

	got := make(map[string]port.FieldsResult, len(items))
	for _, it := range items {
		got[it.LocalID] = it.Fields
	}
	if len(items) != len(want) || len(got) != len(want) {
		t.Errorf("%s の行 = %v, want %v", label, got, want)
		return
	}
	for id, w := range want {
		if g, ok := got[id]; !ok || g != w {
			t.Errorf("%s の %s.Fields = %q (ある=%v), want %q", label, id, g, ok, w)
		}
	}
}

// 組み合わせの全象限を DB でも見る（マイグレーション 0023）。**行がある状態で
// 当てる。** 空の表への UPDATE は 0 行で通る。
func TestSyncItems_FieldsCheck(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		item("e1", "PVTI_e", port.KindEpic, nil),
		unconfirmed("u1", "PVTI_u", port.ActionUpdated),
	)

	for _, tc := range []struct {
		name string
		id   int64
		sql  string
		ok   bool
	}{
		{"確定で設定済み", ids["e1"], `UPDATE sync_items SET fields = 'set' WHERE id = ?`, true},
		{"確定で未設定", ids["e1"], `UPDATE sync_items SET fields = 'not_set' WHERE id = ?`, true},
		{"確定で記録なし", ids["e1"], `UPDATE sync_items SET fields = NULL WHERE id = ?`, true},
		{"未確定で未設定", ids["u1"], `UPDATE sync_items SET fields = 'not_set' WHERE id = ?`, true},
		{"未確定で記録なし", ids["u1"], `UPDATE sync_items SET fields = NULL WHERE id = ?`, true},
		{"未確定で設定済み", ids["u1"], `UPDATE sync_items SET fields = 'set' WHERE id = ?`, false},
		{"知らない値", ids["e1"], `UPDATE sync_items SET fields = 'maybe' WHERE id = ?`, false},
	} {
		_, err := db.ExecContext(t.Context(), tc.sql, tc.id)
		if tc.ok && err != nil {
			t.Errorf("%s: 弾かれた: %v", tc.name, err)
		}
		if !tc.ok && err == nil {
			t.Errorf("%s: UPDATE が通った（CHECK が効いていない）", tc.name)
		}
	}
}

// 列を足す前の行は「記録していない」として読む。設定し終えたとも、し終え
// なかったとも言わない（ADR 0139）。
func TestListItems_LegacyRowHasUnknownFields(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	if _, err := repo.SaveRun(t.Context(), port.SyncRun{
		BoardID: "board-1", AnnotationID: "annot-1",
		ContentHash: "hash-1", CreatedAt: baseTime, Outcome: port.OutcomeComplete,
	}); err != nil {
		t.Fatalf("SaveRun: %v", err)
	}
	// 移行前の INSERT を再現する。fields を書かずに入れられることそのものが、
	// 既存の行が読めることの条件。
	if _, err := db.ExecContext(t.Context(),
		`INSERT INTO sync_items (run_id, item_id, kind, title, local_id, created_at, confirmed)
		 VALUES ((SELECT MAX(id) FROM sync_runs), 'PVTI_old', 'epic', '古い item', 'e1', ?, 1)`,
		baseTime.UTC().Format(time.RFC3339Nano),
	); err != nil {
		t.Fatalf("insert legacy sync_item: %v", err)
	}

	folded := foldedItems(t, repo, "board-1", "annot-1")
	if len(folded) != 1 {
		t.Fatalf("畳み込み = %+v, want 1 件", folded)
	}
	if folded[0].Fields != port.FieldsUnknown {
		t.Errorf("Fields = %q, want 記録なし（空）", folded[0].Fields)
	}
}

// 畳み込みは最新の確定の行を採る（ADR 0026）。止まった項目をあとで更新して
// 張り直せば印は消え、張り直しでまた止まれば印が戻る。
func TestListItems_FoldTakesLatestFields(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		notSet("e1", "PVTI_e", port.KindEpic, nil),
	)
	updated := item("e1", "PVTI_e", port.KindEpic, nil)
	updated.Action = port.ActionUpdated
	saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-2", updated)

	if got := foldedItems(t, repo, "board-1", "annot-1"); len(got) != 1 || got[0].Fields != port.FieldsSet {
		t.Fatalf("張り直したあと = %+v, want 1 件で set", got)
	}

	again := notSet("e1", "PVTI_e", port.KindEpic, nil)
	again.Action = port.ActionUpdated
	saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-3", again)

	if got := foldedItems(t, repo, "board-1", "annot-1"); len(got) != 1 || got[0].Fields != port.FieldsNotSet {
		t.Errorf("張り直しで止まったあと = %+v, want 1 件で not_set", got)
	}
}

// 届いたか分からない作成を、開発者が「在った」と確かめて確定にしても、種別と
// 親は設定していない。畳み込みに入ったときに印が出る（ADR 0139）。
func TestResolveUnconfirmedItem_PresentKeepsFieldsNotSet(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		unconfirmed("c1", "", port.ActionCreated),
	)
	if err := repo.ResolveUnconfirmedItem(t.Context(), "board-1", "annot-1", port.UnconfirmedResolution{
		RecordID: ids["c1"], Present: true, ItemID: "PVTI_found", ResolvedAt: resolvedAt,
	}); err != nil {
		t.Fatalf("ResolveUnconfirmedItem: %v", err)
	}

	folded := foldedItems(t, repo, "board-1", "annot-1")
	if len(folded) != 1 || folded[0].Fields != port.FieldsNotSet {
		t.Errorf("畳み込み = %+v, want 1 件で not_set", folded)
	}
}
