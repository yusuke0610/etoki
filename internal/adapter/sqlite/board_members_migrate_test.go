package sqlite_test

import (
	"path/filepath"
	"testing"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
)

// ---------------------------------------------------------------------------
// ボードのメンバーを捨てる移行（ADR 0124、#496）
// ---------------------------------------------------------------------------

// dropBoardMembersMigration は board_members を落とすマイグレーション。
// 確かめるテストは、直前（これを含まない）の状態から始める。
const dropBoardMembersMigration = "0020_drop_board_members.sql"

// メンバーの表は消え、ボードとその履歴は残る。board_members は boards の子
// なので親の行には触れないが、作り直しの印を誤って付けると外部キーの扱いが
// 変わる。ボードを指す sync_runs まで見て、親を経由した道連れが無いことを
// 確かめる。所有者の無いボード（認証を有効にする前に作ったもの）も残る。
func TestMigrate_DropsBoardMembersAndKeepsBoards(t *testing.T) {
	t.Parallel()

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "etoki.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	migrateUpTo(t, db, dropBoardMembersMigration)
	for _, stmt := range []string{
		`INSERT INTO boards (id, name, scene, created_at, updated_at)
		 VALUES ('board-owned', 'owned', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
		        ('board-unowned', 'unowned', '{}', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
		`INSERT INTO board_members (board_id, user_id, role, created_at)
		 VALUES ('board-owned', 'user-1', 'owner', '2026-01-01T00:00:00Z')`,
		`INSERT INTO sync_runs (board_id, annotation_element_id, content_hash, created_at, outcome)
		 VALUES ('board-owned', 'a1', 'h', '2026-01-01T00:00:00Z', 'complete')`,
	} {
		if _, err := db.ExecContext(t.Context(), stmt); err != nil {
			t.Fatalf("seed: %v\n%s", err, stmt)
		}
	}

	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	var objects int
	if err := db.QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sqlite_master
		  WHERE name IN ('board_members', 'idx_board_members_user')`,
	).Scan(&objects); err != nil {
		t.Fatalf("count board_members: %v", err)
	}
	if objects != 0 {
		t.Errorf("board_members か索引が残っている（%d 個）", objects)
	}

	for table, want := range map[string]int{"boards": 2, "sync_runs": 1} {
		var got int
		if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM `+table).Scan(&got); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		if got != want {
			t.Errorf("%s の行 = %d, want %d", table, got, want)
		}
	}
}
