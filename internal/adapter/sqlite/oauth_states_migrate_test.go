package sqlite_test

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
)

// ---------------------------------------------------------------------------
// 始めたログインを覚えていた表を捨てる移行（ADR 0145）
// ---------------------------------------------------------------------------

// dropOAuthStatesMigration は oauth_states を落とすマイグレーション。
// 確かめるテストは、直前（これを含まない）の状態から始める。
const dropOAuthStatesMigration = "0024_drop_oauth_states.sql"

// 表と索引は消え、ログイン済みのセッションはそのまま通る。巻き込むと、移行した
// とたんにログアウトさせられる。
func TestMigrate_DropsOAuthStatesAndKeepsSessions(t *testing.T) {
	t.Parallel()

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "etoki.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	const at = "2026-01-01T00:00:00.000000000Z"
	const later = "2026-01-02T00:00:00.000000000Z"
	migrateUpTo(t, db, dropOAuthStatesMigration)
	for _, stmt := range []string{
		`INSERT INTO users (id, provider, subject, login, display_name, created_at, updated_at)
		 VALUES ('user-1', 'github', '42', 'octocat', 'Octo Cat', '` + at + `', '` + at + `')`,
		`INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
		 VALUES ('session-hash', 'user-1', '` + at + `', '` + later + `')`,
		`INSERT INTO oauth_states (state, return_to, created_at, expires_at)
		 VALUES ('state-1', '/?board=b1', '` + at + `', '` + later + `')`,
	} {
		if _, err := db.ExecContext(t.Context(), stmt); err != nil {
			t.Fatalf("seed: %v\n%s", err, stmt)
		}
	}

	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	if n := countRows(t, db,
		`SELECT COUNT(*) FROM sqlite_master
		  WHERE name IN ('oauth_states', 'idx_oauth_states_expires_at')`,
	); n != 0 {
		t.Errorf("oauth_states か索引が残っている（%d 個）", n)
	}

	// 件数ではなく、発行と期限のあいだの時刻で引いて、元の利用者に届くことを見る。
	mid := time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)
	repo := sqlite.NewSessionRepository(db)
	session, err := repo.FindSession(t.Context(), "session-hash", mid)
	if err != nil || session == nil || session.UserID != "user-1" {
		t.Errorf("FindSession = %+v, %v, want user-1 のセッション", session, err)
	}
	user, err := repo.FindUser(t.Context(), "user-1")
	if err != nil || user == nil || user.Subject != "42" {
		t.Errorf("FindUser = %+v, %v, want subject 42 の利用者", user, err)
	}
}
