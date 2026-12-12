package sqlite_test

import (
	"database/sql"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
	"github.com/yusuke0610/etoki/port"
)

// 届いたか分からない書き込みを、開発者が確かめた結果で解く（ADR 0126、#439）。

// resolvedAt は確かめた時刻。記録の時刻（baseTime）と違う値にして、どちらを
// 書いたかを見分けられるようにする。
var resolvedAt = baseTime.Add(48 * time.Hour)

// saveUnconfirmedRun は未確定の書き込みを含む run を 1 つ保存し、行の ID を
// LocalID で引けるように返す。
func saveUnconfirmedRun(
	t *testing.T, repo *sqlite.MappingRepository, boardID, annotationID, hash string,
	items ...port.SyncItem,
) map[string]int64 {
	t.Helper()

	outcome, failure := port.OutcomeComplete, ""
	for _, it := range items {
		if !it.Confirmed {
			outcome, failure = port.OutcomeIncomplete, "boom"
		}
	}
	runID, err := repo.SaveRun(t.Context(), port.SyncRun{
		BoardID: boardID, AnnotationID: annotationID,
		ContentHash: hash, CreatedAt: baseTime,
		Outcome: outcome, Error: failure,
		Items: items,
	})
	if err != nil {
		t.Fatalf("SaveRun(%s/%s): %v", boardID, annotationID, err)
	}

	runs, err := repo.ListRunsByAnnotation(t.Context(), boardID, annotationID, 100)
	if err != nil {
		t.Fatalf("ListRunsByAnnotation: %v", err)
	}
	ids := make(map[string]int64)
	for _, run := range runs {
		if run.ID != runID {
			continue
		}
		for _, it := range run.Items {
			ids[it.LocalID] = it.ID
		}
	}
	if len(ids) != len(items) {
		t.Fatalf("行の ID = %v, want %d 件", ids, len(items))
	}
	return ids
}

func unconfirmedLocalIDs(t *testing.T, repo *sqlite.MappingRepository, boardID, annotationID string) []string {
	t.Helper()

	byAnnotation, err := repo.ListUnconfirmedItemsByBoard(t.Context(), boardID)
	if err != nil {
		t.Fatalf("ListUnconfirmedItemsByBoard: %v", err)
	}
	var ids []string
	for _, it := range byAnnotation[annotationID] {
		ids = append(ids, it.LocalID)
	}
	return ids
}

func foldedItems(t *testing.T, repo *sqlite.MappingRepository, boardID, annotationID string) []port.SyncItem {
	t.Helper()

	items, err := repo.ListItemsByAnnotation(t.Context(), boardID, annotationID)
	if err != nil {
		t.Fatalf("ListItemsByAnnotation: %v", err)
	}
	return items
}

// 「無かった」は未確定の一覧から外すだけ。畳み込みには入らず、行は残る。
func TestResolveUnconfirmedItem_AbsentLeavesTheList(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		item("e1", "PVTI_a", port.KindEpic, nil),
		unconfirmed("c1", "", port.ActionCreated),
		unconfirmed("c2", "", port.ActionCreated),
	)

	if err := repo.ResolveUnconfirmedItem(t.Context(), "board-1", "annot-1", port.UnconfirmedResolution{
		RecordID: ids["c1"], Present: false, ResolvedAt: resolvedAt,
	}); err != nil {
		t.Fatalf("ResolveUnconfirmedItem: %v", err)
	}

	// 確かめた 1 件だけが外れる。もう 1 件は確かめていないので残る。
	if got, want := unconfirmedLocalIDs(t, repo, "board-1", "annot-1"), []string{"c2"}; !slices.Equal(got, want) {
		t.Errorf("未確定 = %v, want %v", got, want)
	}

	// 無かったものは「いま GitHub に在るもの」にも入らない。
	var folded []string
	for _, it := range foldedItems(t, repo, "board-1", "annot-1") {
		folded = append(folded, it.LocalID)
	}
	if want := []string{"e1"}; !slices.Equal(folded, want) {
		t.Errorf("畳み込み = %v, want %v", folded, want)
	}

	// **行は消さない**（ADR 0007）。何をしたかの記録は確かめたあとも残る。
	assertResolution(t, db, ids["c1"], "absent", resolvedAt, false, "")
	assertResolution(t, db, ids["c2"], "", time.Time{}, false, "")
}

// 「在った」作成は、指した item の ID を埋めて確定に変える。畳み込みに入り、
// 並びは最初に作った順のまま（ADR 0026）。
func TestResolveUnconfirmedItem_PresentCreationJoinsTheFold(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		unconfirmed("c1", "", port.ActionCreated),
	)
	// あとの run で別の item を作る。確かめた行が「最初に作った順」で前に並ぶ
	// ことを見るため。
	saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-2",
		item("e2", "PVTI_later", port.KindEpic, nil),
	)

	if err := repo.ResolveUnconfirmedItem(t.Context(), "board-1", "annot-1", port.UnconfirmedResolution{
		RecordID: ids["c1"], Present: true,
		ItemID: "PVTI_found", ItemDatabaseID: 4242, ResolvedAt: resolvedAt,
	}); err != nil {
		t.Fatalf("ResolveUnconfirmedItem: %v", err)
	}

	if got := unconfirmedLocalIDs(t, repo, "board-1", "annot-1"); len(got) != 0 {
		t.Errorf("未確定 = %v, want 空", got)
	}

	folded := foldedItems(t, repo, "board-1", "annot-1")
	if len(folded) != 2 {
		t.Fatalf("畳み込み = %+v, want 2 件", folded)
	}
	got := folded[0]
	if got.ItemID != "PVTI_found" || got.ItemDatabaseID != 4242 || !got.Confirmed {
		t.Errorf("確かめた行 = %+v, want PVTI_found / 4242 / 確定", got)
	}
	// 中身は記録した写しのまま。GitHub から読み直していない（ADR 0023）。
	if got.Title != "title-c1" || got.Body != "body-c1" {
		t.Errorf("中身 = %q / %q, want 記録したときの写し", got.Title, got.Body)
	}
	if folded[1].ItemID != "PVTI_later" {
		t.Errorf("2 件目 = %q, want PVTI_later（並びが最初に作った順でない）", folded[1].ItemID)
	}

	assertResolution(t, db, ids["c1"], "present", resolvedAt, true, "PVTI_found")
}

// 「在った」更新は、書いた中身を畳み込みの最新にする。「無かった」更新は前の
// 確定の中身のまま。どちらも相手の ID は変えない。
func TestResolveUnconfirmedItem_UpdateKeepsItsItem(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		name      string
		present   bool
		wantTitle string
	}{
		{"在った", true, "title-u1"},
		{"無かった", false, "title-e1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			db := newDB(t)
			seedBoard(t, db, "board-1")
			repo := sqlite.NewMappingRepository(db)

			saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
				item("e1", "PVTI_a", port.KindIssue, nil))
			ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-2",
				unconfirmed("u1", "PVTI_a", port.ActionUpdated))

			if err := repo.ResolveUnconfirmedItem(t.Context(), "board-1", "annot-1", port.UnconfirmedResolution{
				RecordID: ids["u1"], Present: tc.present, ResolvedAt: resolvedAt,
			}); err != nil {
				t.Fatalf("ResolveUnconfirmedItem: %v", err)
			}

			if got := unconfirmedLocalIDs(t, repo, "board-1", "annot-1"); len(got) != 0 {
				t.Errorf("未確定 = %v, want 空", got)
			}
			folded := foldedItems(t, repo, "board-1", "annot-1")
			if len(folded) != 1 || folded[0].ItemID != "PVTI_a" || folded[0].Title != tc.wantTitle {
				t.Errorf("畳み込み = %+v, want PVTI_a / %s", folded, tc.wantTitle)
			}

			want := "absent"
			if tc.present {
				want = "present"
			}
			assertResolution(t, db, ids["u1"], want, resolvedAt, tc.present, "PVTI_a")
		})
	}
}

// 書けるのは、その注釈について未確定の一覧が返す行だけ。ほかは ErrNotFound で、
// 何も書かない。
func TestResolveUnconfirmedItem_OnlyListedRows(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	seedBoard(t, db, "board-2")
	repo := sqlite.NewMappingRepository(db)

	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		item("e1", "PVTI_a", port.KindEpic, nil),
		unconfirmed("c1", "", port.ActionCreated),
		unconfirmed("u1", "PVTI_a", port.ActionUpdated),
		unconfirmed("done", "", port.ActionCreated),
	)
	// u1 はあとの確定で解けている（一覧に出ない）。
	saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-2",
		item("e1b", "PVTI_a", port.KindEpic, nil))
	// done は確かめ済み。
	if err := repo.ResolveUnconfirmedItem(t.Context(), "board-1", "annot-1", port.UnconfirmedResolution{
		RecordID: ids["done"], Present: false, ResolvedAt: baseTime,
	}); err != nil {
		t.Fatalf("ResolveUnconfirmedItem(done): %v", err)
	}
	other := saveUnconfirmedRun(t, repo, "board-2", "annot-1", "hash-3",
		unconfirmed("c9", "", port.ActionCreated))

	for _, tc := range []struct {
		name       string
		board      string
		annotation string
		record     int64
	}{
		{"別の注釈", "board-1", "annot-2", ids["c1"]},
		{"別のボード", "board-2", "annot-1", ids["c1"]},
		{"別のボードの行", "board-1", "annot-1", other["c9"]},
		{"確定した行", "board-1", "annot-1", ids["e1"]},
		{"あとの確定で解けた行", "board-1", "annot-1", ids["u1"]},
		{"確かめ済みの行", "board-1", "annot-1", ids["done"]},
		{"無い行", "board-1", "annot-1", 99999},
	} {
		err := repo.ResolveUnconfirmedItem(t.Context(), tc.board, tc.annotation, port.UnconfirmedResolution{
			RecordID: tc.record, Present: false, ResolvedAt: resolvedAt,
		})
		if !errors.Is(err, port.ErrNotFound) {
			t.Errorf("%s: err = %v, want ErrNotFound", tc.name, err)
		}
	}

	// どれも書いていない。
	assertResolution(t, db, ids["c1"], "", time.Time{}, false, "")
	assertResolution(t, db, ids["e1"], "", time.Time{}, true, "PVTI_a")
	assertResolution(t, db, ids["u1"], "", time.Time{}, false, "PVTI_a")
	assertResolution(t, db, ids["done"], "absent", baseTime, false, "")
	assertResolution(t, db, other["c9"], "", time.Time{}, false, "")
}

// 行の種類と食い違う答えは書かない。作成が在ったなら item ID が要り、更新と
// 無かった答えは ID を持たない。
func TestResolveUnconfirmedItem_RejectsMismatchedItemID(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		unconfirmed("c1", "", port.ActionCreated),
		unconfirmed("u1", "PVTI_a", port.ActionUpdated),
	)

	for _, tc := range []struct {
		name string
		r    port.UnconfirmedResolution
	}{
		{"在った作成に ID が無い", port.UnconfirmedResolution{RecordID: ids["c1"], Present: true}},
		{"在った作成に識別子だけ", port.UnconfirmedResolution{
			RecordID: ids["c1"], Present: true, ItemDatabaseID: 7}},
		{"在った更新に ID", port.UnconfirmedResolution{
			RecordID: ids["u1"], Present: true, ItemID: "PVTI_other"}},
		{"無かった作成に ID", port.UnconfirmedResolution{
			RecordID: ids["c1"], Present: false, ItemID: "PVTI_other"}},
		{"無かった更新に識別子", port.UnconfirmedResolution{
			RecordID: ids["u1"], Present: false, ItemDatabaseID: 7}},
	} {
		tc.r.ResolvedAt = resolvedAt
		err := repo.ResolveUnconfirmedItem(t.Context(), "board-1", "annot-1", tc.r)
		if err == nil || errors.Is(err, port.ErrNotFound) {
			t.Errorf("%s: err = %v, want ErrNotFound 以外の誤り", tc.name, err)
		}
	}

	assertResolution(t, db, ids["c1"], "", time.Time{}, false, "")
	assertResolution(t, db, ids["u1"], "", time.Time{}, false, "PVTI_a")
}

// 結果と時刻と確定の組み合わせは CHECK が守る（マイグレーション 0020）。保守 SQL は
// ResolveUnconfirmedItem を通らない。
func TestSyncItems_ResolutionCheck(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	seedBoard(t, db, "board-1")
	repo := sqlite.NewMappingRepository(db)

	// **行がある状態で当てる。** 空の表への UPDATE は 0 行で通る。
	ids := saveUnconfirmedRun(t, repo, "board-1", "annot-1", "hash-1",
		item("e1", "PVTI_a", port.KindEpic, nil),
		unconfirmed("u1", "PVTI_b", port.ActionUpdated),
	)
	// CHECK が見るのは NULL かどうかだけなので、時刻の書式は問わない。
	at := resolvedAt.Format(time.RFC3339Nano)

	for _, tc := range []struct {
		name string
		id   int64
		sql  string
		args []any
	}{
		{"時刻だけ", ids["u1"], `UPDATE sync_items SET resolved_at = ? WHERE id = ?`, []any{at}},
		{"結果だけ", ids["u1"], `UPDATE sync_items SET resolution = 'absent' WHERE id = ?`, nil},
		{"知らない結果", ids["u1"],
			`UPDATE sync_items SET resolution = 'maybe', resolved_at = ? WHERE id = ?`, []any{at}},
		{"在ったのに未確定", ids["u1"],
			`UPDATE sync_items SET resolution = 'present', resolved_at = ? WHERE id = ?`, []any{at}},
		{"無かったのに確定", ids["e1"],
			`UPDATE sync_items SET resolution = 'absent', resolved_at = ? WHERE id = ?`, []any{at}},
	} {
		args := append(slices.Clone(tc.args), tc.id)
		if _, err := db.ExecContext(t.Context(), tc.sql, args...); err == nil {
			t.Errorf("%s: UPDATE が通った（CHECK が効いていない）", tc.name)
		}
		// 通ってしまった場合に次の case へ持ち越さない。持ち越すと、前の case が
		// 書いた列のおかげで次の case が正しい組み合わせになり、弾かれずに通る。
		if _, err := db.ExecContext(t.Context(),
			`UPDATE sync_items SET resolution = NULL, resolved_at = NULL WHERE id = ?`, tc.id); err != nil {
			t.Fatalf("%s: 戻せない: %v", tc.name, err)
		}
	}

	// 許す形は通る。禁じる形だけを弾いていることを見る。
	if _, err := db.ExecContext(t.Context(),
		`UPDATE sync_items SET resolution = 'present', resolved_at = ?, confirmed = 1 WHERE id = ?`,
		at, ids["u1"]); err != nil {
		t.Errorf("在った更新: %v", err)
	}
	if _, err := db.ExecContext(t.Context(),
		`UPDATE sync_items SET confirmed = 0, resolution = 'absent', resolved_at = ? WHERE id = ?`,
		at, ids["u1"]); err != nil {
		t.Errorf("無かった更新: %v", err)
	}
	assertResolution(t, db, ids["e1"], "", time.Time{}, true, "PVTI_a")
}

// assertResolution は行の結果・時刻・確定・item ID を DB から直に読んで比べる。
// want が空文字なら「まだ確かめていない」（どちらの列も NULL）。
func assertResolution(
	t *testing.T, db *sql.DB, id int64,
	wantResolution string, wantAt time.Time, wantConfirmed bool, wantItemID string,
) {
	t.Helper()

	var (
		resolution, at sql.NullString
		confirmed      bool
		itemID         string
	)
	if err := db.QueryRowContext(t.Context(),
		`SELECT resolution, resolved_at, confirmed, item_id FROM sync_items WHERE id = ?`, id,
	).Scan(&resolution, &at, &confirmed, &itemID); err != nil {
		t.Fatalf("select sync_item %d: %v", id, err)
	}

	if wantResolution == "" {
		if resolution.Valid || at.Valid {
			t.Errorf("行 %d = %v / %v, want どちらも NULL", id, resolution, at)
		}
	} else {
		if resolution.String != wantResolution {
			t.Errorf("行 %d の結果 = %v, want %s", id, resolution, wantResolution)
		}
		// 書式は repository の持ち物なので、読める時刻として比べる。
		got, err := time.Parse(time.RFC3339Nano, at.String)
		if err != nil || !got.Equal(wantAt) {
			t.Errorf("行 %d の時刻 = %v, want %v", id, at, wantAt)
		}
	}
	if confirmed != wantConfirmed {
		t.Errorf("行 %d の確定 = %v, want %v", id, confirmed, wantConfirmed)
	}
	if itemID != wantItemID {
		t.Errorf("行 %d の item ID = %q, want %q", id, itemID, wantItemID)
	}
}
