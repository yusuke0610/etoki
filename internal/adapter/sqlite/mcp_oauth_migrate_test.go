package sqlite_test

import (
	"path/filepath"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
)

// ---------------------------------------------------------------------------
// MCP のクライアントへの許可を捨てる移行（ADR 0135、#494）
// ---------------------------------------------------------------------------

// dropMCPOAuthMigration は MCP の許可の 4 表を落とすマイグレーション。
// 確かめるテストは、直前（これを含まない）の状態から始める。
const dropMCPOAuthMigration = "0022_drop_mcp_oauth.sql"

// 許可の 4 表と索引は消え、画面のログインが使うものは残る。oauth_states は
// 名前が似ているだけで画面のログインの表なので、巻き込むとログインの途中の
// state が消える。許可の表は users を参照しているので、親の users と、
// その子のセッションまで見て、道連れが無いことを確かめる。
func TestMigrate_DropsMCPOAuthAndKeepsLogin(t *testing.T) {
	t.Parallel()

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "etoki.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	const at = "2026-01-01T00:00:00.000000000Z"
	const later = "2026-01-02T00:00:00.000000000Z"
	migrateUpTo(t, db, dropMCPOAuthMigration)
	for _, stmt := range []string{
		`INSERT INTO users (id, provider, subject, login, display_name, created_at, updated_at)
		 VALUES ('user-1', 'github', '42', 'octocat', 'Octo Cat', '` + at + `', '` + at + `')`,
		`INSERT INTO sessions (token_hash, user_id, created_at, expires_at)
		 VALUES ('session-hash', 'user-1', '` + at + `', '` + later + `')`,
		`INSERT INTO oauth_states (state, return_to, created_at, expires_at)
		 VALUES ('state-1', '/boards?board=b1', '` + at + `', '` + later + `')`,
		`INSERT INTO oauth_clients (id, name, redirect_uris, created_at)
		 VALUES ('client-1', 'Claude Code', '["http://127.0.0.1/cb"]', '` + at + `')`,
		`INSERT INTO oauth_codes (code_hash, user_id, client_id, client_name, scope, resource,
		   redirect_uri, code_challenge, created_at, expires_at)
		 VALUES ('code-hash', 'user-1', 'client-1', 'Claude Code', 'read', 'http://127.0.0.1/mcp',
		   'http://127.0.0.1/cb', 'challenge', '` + at + `', '` + later + `')`,
		`INSERT INTO oauth_grants (id, user_id, client_id, client_name, scope, resource,
		   created_at, last_used_at)
		 VALUES ('grant-1', 'user-1', 'client-1', 'Claude Code', 'read', 'http://127.0.0.1/mcp',
		   '` + at + `', '` + at + `')`,
		`INSERT INTO oauth_tokens (token_hash, grant_id, kind, created_at, expires_at)
		 VALUES ('token-hash', 'grant-1', 'access', '` + at + `', '` + later + `')`,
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
		  WHERE name IN ('oauth_clients', 'oauth_codes', 'oauth_grants', 'oauth_tokens')
		     OR name LIKE 'idx_oauth_clients_%' OR name LIKE 'idx_oauth_codes_%'
		     OR name LIKE 'idx_oauth_grants_%' OR name LIKE 'idx_oauth_tokens_%'`,
	).Scan(&objects); err != nil {
		t.Fatalf("count oauth tables: %v", err)
	}
	if objects != 0 {
		t.Errorf("許可の表か索引が残っている（%d 個）", objects)
	}

	for table, want := range map[string]int{"users": 1, "sessions": 1, "oauth_states": 1} {
		var got int
		if err := db.QueryRowContext(t.Context(), `SELECT COUNT(*) FROM `+table).Scan(&got); err != nil {
			t.Fatalf("count %s: %v", table, err)
		}
		if got != want {
			t.Errorf("%s の行 = %d, want %d", table, got, want)
		}
	}

	// 行が残るだけでなく、ログインに使える形で残る。発行と期限のあいだの時刻で
	// 引き、元の利用者と戻り先が返ることまで見る。期限や戻り先の列を巻き込む
	// 移行は、件数だけを見ていると通る。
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
	var returnTo, expiresAt string
	if err := db.QueryRowContext(t.Context(),
		`SELECT return_to, expires_at FROM oauth_states WHERE state = 'state-1'`,
	).Scan(&returnTo, &expiresAt); err != nil || returnTo != "/boards?board=b1" || expiresAt != later {
		t.Errorf("oauth_states = %q, %q, %v, want 元の戻り先と期限", returnTo, expiresAt, err)
	}
}
