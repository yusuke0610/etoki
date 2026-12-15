package sqlite_test

import (
	"database/sql"
	"io/fs"
	"path/filepath"
	"sort"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
	"github.com/yusuke0610/etoki/migrations"
	"github.com/yusuke0610/etoki/port"
)

func newSessions(t *testing.T, db *sql.DB) *sqlite.SessionRepository {
	t.Helper()
	return sqlite.NewSessionRepository(db)
}

func seedUser(t *testing.T, repo *sqlite.SessionRepository) port.User {
	t.Helper()

	u, err := repo.UpsertUser(t.Context(), port.User{
		Provider: "github", Subject: "42", Login: "octocat", DisplayName: "Octo Cat",
		CreatedAt: baseTime, UpdatedAt: baseTime,
	})
	if err != nil {
		t.Fatalf("UpsertUser: %v", err)
	}
	return u
}

// login は改名で変わる。同定は (provider, subject) で行い、id は保たれる。
// ここで id を振り直すと、セッションが指す利用者を見失う。
func TestUpsertUser_KeepsIDAcrossRename(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	first := seedUser(t, repo)

	later := baseTime.Add(time.Hour)
	second, err := repo.UpsertUser(t.Context(), port.User{
		Provider: "github", Subject: "42", Login: "renamed", DisplayName: "Renamed",
		CreatedAt: later, UpdatedAt: later,
	})
	if err != nil {
		t.Fatalf("UpsertUser: %v", err)
	}

	if second.ID != first.ID {
		t.Errorf("ID = %q, want %q（改名で振り直してはいけない）", second.ID, first.ID)
	}
	if second.Login != "renamed" || second.DisplayName != "Renamed" {
		t.Errorf("表示が更新されていない: %+v", second)
	}
	if !second.CreatedAt.Equal(first.CreatedAt) {
		t.Errorf("CreatedAt = %v, want %v", second.CreatedAt, first.CreatedAt)
	}
}

func TestFindUser(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	u := seedUser(t, repo)

	got, err := repo.FindUser(t.Context(), u.ID)
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if got == nil || got.Login != "octocat" {
		t.Fatalf("FindUser() = %+v", got)
	}

	if got, err = repo.FindUser(t.Context(), "missing"); err != nil || got != nil {
		t.Fatalf("FindUser(missing) = (%+v, %v), want (nil, nil)", got, err)
	}
}

func TestSession_RoundTrip(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	u := seedUser(t, repo)

	s := port.Session{
		TokenHash: "hash-1", UserID: u.ID,
		CreatedAt: baseTime, ExpiresAt: baseTime.Add(time.Hour),
	}
	if err := repo.CreateSession(t.Context(), s); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	got, err := repo.FindSession(t.Context(), "hash-1", baseTime)
	if err != nil {
		t.Fatalf("FindSession: %v", err)
	}
	if got == nil || got.UserID != u.ID {
		t.Fatalf("FindSession() = %+v", got)
	}

	if err := repo.DeleteSession(t.Context(), "hash-1"); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
	if got, err = repo.FindSession(t.Context(), "hash-1", baseTime); err != nil || got != nil {
		t.Fatalf("削除後の FindSession() = (%+v, %v), want (nil, nil)", got, err)
	}
}

// 期限切れは存在しないものとして扱う。
func TestFindSession_IgnoresExpired(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	u := seedUser(t, repo)

	if err := repo.CreateSession(t.Context(), port.Session{
		TokenHash: "hash-1", UserID: u.ID,
		CreatedAt: baseTime, ExpiresAt: baseTime.Add(time.Hour),
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	got, err := repo.FindSession(t.Context(), "hash-1", baseTime.Add(2*time.Hour))
	if err != nil {
		t.Fatalf("FindSession: %v", err)
	}
	if got != nil {
		t.Errorf("期限切れが返っている: %+v", got)
	}
}

// 期限を 1 秒未満だけ過ぎたセッションも返さない（#274）。期限の判定は文字列の
// 大小で行うので、末尾の 0 を落とす書式だと `…:00Z` が `…:00.3Z` より後に並び、
// 期限が秒の切れ目まで延びる。
func TestFindSession_IgnoresExpiredWithinTheSecond(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	u := seedUser(t, repo)

	// 期限は秒ちょうど。末尾の 0 を落とす書式では小数部が付かない。
	expiresAt := baseTime.Add(time.Hour)
	if err := repo.CreateSession(t.Context(), port.Session{
		TokenHash: "hash-1", UserID: u.ID,
		CreatedAt: baseTime, ExpiresAt: expiresAt,
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}

	got, err := repo.FindSession(t.Context(), "hash-1", expiresAt.Add(300*time.Millisecond))
	if err != nil {
		t.Fatalf("FindSession: %v", err)
	}
	if got != nil {
		t.Errorf("期限を 300ms 過ぎたセッションが返っている: %+v", got)
	}

	// 期限の手前では返る。常に nil を返す実装を通さないため。
	got, err = repo.FindSession(t.Context(), "hash-1", expiresAt.Add(-300*time.Millisecond))
	if err != nil {
		t.Fatalf("FindSession: %v", err)
	}
	if got == nil {
		t.Error("期限の 300ms 前のセッションが返らない")
	}
}

// 存在しないセッションの削除は誤りにしない。ログアウトを冪等にするため。
func TestDeleteSession_IsIdempotent(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))

	if err := repo.DeleteSession(t.Context(), "never-existed"); err != nil {
		t.Fatalf("DeleteSession: %v", err)
	}
}

// createSession は期限つきのセッションを 1 本張る。
func createSession(
	t *testing.T, repo *sqlite.SessionRepository, hash, userID string, createdAt, expiresAt time.Time,
) {
	t.Helper()

	if err := repo.CreateSession(t.Context(), port.Session{
		TokenHash: hash, UserID: userID, CreatedAt: createdAt, ExpiresAt: expiresAt,
	}); err != nil {
		t.Fatalf("CreateSession(%s): %v", hash, err)
	}
}

// sessionHashes はセッションのハッシュを並べ替えて返す。ListSessions は並びを
// 約束しない。
func sessionHashes(sessions []port.Session) []string {
	hashes := make([]string, 0, len(sessions))
	for _, s := range sessions {
		hashes = append(hashes, s.TokenHash)
	}
	sort.Strings(hashes)
	return hashes
}

// 一覧は、その利用者の期限内のセッションだけ（#570）。ほかの利用者のものと、
// 期限切れは出さない。期限の判定は FindSession と同じ（1 秒未満の超過も切れて
// いる、#274）。
func TestListSessions_ReturnsTheUsersLiveSessions(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	me := seedUser(t, repo)
	other := upsertAs(t, repo, "99", "someone", baseTime)

	now := baseTime.Add(2 * time.Hour)
	createSession(t, repo, "mine-old", me.ID, baseTime, now.Add(time.Hour))
	createSession(t, repo, "mine-new", me.ID, baseTime.Add(time.Hour), now.Add(2*time.Hour))
	// 期限を 1 秒未満だけ過ぎた。文字列の大小で比べるので、桁が揃っていないと
	// 生きて見える。
	createSession(t, repo, "mine-expired", me.ID, baseTime, now.Add(-300*time.Millisecond))
	createSession(t, repo, "theirs", other.ID, baseTime, now.Add(time.Hour))

	got, err := repo.ListSessions(t.Context(), me.ID, now)
	if err != nil {
		t.Fatalf("ListSessions: %v", err)
	}

	if hashes := sessionHashes(got); len(hashes) != 2 ||
		hashes[0] != "mine-new" || hashes[1] != "mine-old" {
		t.Fatalf("ListSessions() = %v, want [mine-new mine-old]", hashes)
	}
	for _, s := range got {
		if s.UserID != me.ID {
			t.Errorf("%s の UserID = %q, want %q", s.TokenHash, s.UserID, me.ID)
		}
		if s.TokenHash == "mine-new" {
			if !s.CreatedAt.Equal(baseTime.Add(time.Hour)) ||
				!s.ExpiresAt.Equal(now.Add(2*time.Hour)) {
				t.Errorf("mine-new の時刻 = (%v, %v)", s.CreatedAt, s.ExpiresAt)
			}
		}
	}
}

// ほかを消すと、残すと言った 1 本のほかは、その利用者のものだけが消える
// （#570）。ほかの利用者のセッションには触れない。期限切れも消してよい。
func TestDeleteOtherSessions_KeepsTheCurrentAndOtherUsers(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	me := seedUser(t, repo)
	other := upsertAs(t, repo, "99", "someone", baseTime)

	now := baseTime.Add(time.Hour)
	createSession(t, repo, "current", me.ID, baseTime, now.Add(time.Hour))
	createSession(t, repo, "laptop", me.ID, baseTime, now.Add(time.Hour))
	createSession(t, repo, "phone", me.ID, baseTime, now.Add(time.Hour))
	createSession(t, repo, "theirs", other.ID, baseTime, now.Add(time.Hour))

	deleted, err := repo.DeleteOtherSessions(t.Context(), me.ID, "current")
	if err != nil {
		t.Fatalf("DeleteOtherSessions: %v", err)
	}
	if deleted != 2 {
		t.Errorf("消した数 = %d, want 2", deleted)
	}

	for _, hash := range []string{"laptop", "phone"} {
		if got, err := repo.FindSession(t.Context(), hash, now); err != nil || got != nil {
			t.Errorf("%s が残っている: (%+v, %v)", hash, got, err)
		}
	}
	for _, hash := range []string{"current", "theirs"} {
		if got, err := repo.FindSession(t.Context(), hash, now); err != nil || got == nil {
			t.Errorf("%s が消えている: (%+v, %v)", hash, got, err)
		}
	}

	// 残すものしか無ければ 0 を返し、誤りにしない。
	if deleted, err := repo.DeleteOtherSessions(t.Context(), me.ID, "current"); err != nil ||
		deleted != 0 {
		t.Errorf("2 回目 = (%d, %v), want (0, nil)", deleted, err)
	}
}

// state は単回使用。SELECT してから DELETE すると、同じ state で 2 本同時に
// 来たときに両方通る。
func TestConsumeState_IsSingleUse(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))

	if err := repo.SaveState(t.Context(), port.OAuthState{
		State:     "state-1",
		CreatedAt: baseTime,
		ExpiresAt: baseTime.Add(time.Minute),
	}); err != nil {
		t.Fatalf("SaveState: %v", err)
	}

	got, err := repo.ConsumeState(t.Context(), "state-1", baseTime)
	if err != nil || got == nil {
		t.Fatalf("1 回目の ConsumeState() = (%v, %v), want (非 nil, nil)", got, err)
	}

	if got, err = repo.ConsumeState(t.Context(), "state-1", baseTime); err != nil || got != nil {
		t.Fatalf("2 回目の ConsumeState() = (%v, %v), want (nil, nil)", got, err)
	}
}

// ログイン後の戻り先は state と一緒に往復する（ADR 0059）。ここが切れると
// 入り直した人は開いていたボードへ戻れない。
func TestConsumeState_ReturnsSavedReturnTo(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))

	if err := repo.SaveState(t.Context(), port.OAuthState{
		State:     "state-1",
		ReturnTo:  "/?board=board-1",
		CreatedAt: baseTime,
		ExpiresAt: baseTime.Add(time.Minute),
	}); err != nil {
		t.Fatalf("SaveState: %v", err)
	}

	got, err := repo.ConsumeState(t.Context(), "state-1", baseTime)
	if err != nil {
		t.Fatalf("ConsumeState() = %v", err)
	}
	if got == nil {
		t.Fatal("ConsumeState() = nil, want 非 nil")
	}
	if got.ReturnTo != "/?board=board-1" {
		t.Errorf("ReturnTo = %q, want /?board=board-1", got.ReturnTo)
	}
}

// 戻り先を指定しなかった state は空文字で返る。列を足す前に保存された行も
// 同じ形になる（DEFAULT ”）ので、「知らない」を 1 つの表し方に寄せてある。
func TestConsumeState_ReturnToDefaultsToEmpty(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))

	if err := repo.SaveState(t.Context(), port.OAuthState{
		State:     "state-1",
		CreatedAt: baseTime,
		ExpiresAt: baseTime.Add(time.Minute),
	}); err != nil {
		t.Fatalf("SaveState: %v", err)
	}

	got, err := repo.ConsumeState(t.Context(), "state-1", baseTime)
	if err != nil || got == nil {
		t.Fatalf("ConsumeState() = (%v, %v)", got, err)
	}
	if got.ReturnTo != "" {
		t.Errorf("ReturnTo = %q, want 空文字", got.ReturnTo)
	}
}

func TestConsumeState_RejectsExpiredAndUnknown(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))

	if err := repo.SaveState(t.Context(), port.OAuthState{
		State:     "old",
		CreatedAt: baseTime,
		ExpiresAt: baseTime.Add(time.Minute),
	}); err != nil {
		t.Fatalf("SaveState: %v", err)
	}

	got, err := repo.ConsumeState(t.Context(), "old", baseTime.Add(time.Hour))
	if err != nil || got != nil {
		t.Errorf("期限切れの ConsumeState() = (%v, %v), want (nil, nil)", got, err)
	}

	if got, err = repo.ConsumeState(t.Context(), "never-issued", baseTime); err != nil || got != nil {
		t.Errorf("未知の ConsumeState() = (%v, %v), want (nil, nil)", got, err)
	}
}

// state も同じく、期限を 1 秒未満だけ過ぎたものは通さない（#274）。
func TestConsumeState_RejectsExpiredWithinTheSecond(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))

	expiresAt := baseTime.Add(time.Minute)
	for _, s := range []string{"late", "early"} {
		if err := repo.SaveState(t.Context(), port.OAuthState{
			State: s, CreatedAt: baseTime, ExpiresAt: expiresAt,
		}); err != nil {
			t.Fatalf("SaveState: %v", err)
		}
	}

	// 手前を先に見る。過ぎた時刻で呼ぶと、掃除が同じ期限のもう 1 つも消す。
	got, err := repo.ConsumeState(t.Context(), "early", expiresAt.Add(-300*time.Millisecond))
	if err != nil || got == nil {
		t.Errorf("期限の 300ms 前の ConsumeState() = (%v, %v), want 通る", got, err)
	}

	got, err = repo.ConsumeState(t.Context(), "late", expiresAt.Add(300*time.Millisecond))
	if err != nil || got != nil {
		t.Errorf("期限を 300ms 過ぎた ConsumeState() = (%v, %v), want (nil, nil)", got, err)
	}
}

// 利用者を消したら、そのセッションも消える。取り残すと、消したはずの利用者の
// セッションが生き続ける。
func TestDeletingUserCascades(t *testing.T) {
	t.Parallel()

	db := newDB(t)
	repo := newSessions(t, db)
	u := seedUser(t, repo)

	if err := repo.CreateSession(t.Context(), port.Session{
		TokenHash: "hash-1", UserID: u.ID,
		CreatedAt: baseTime, ExpiresAt: baseTime.Add(time.Hour),
	}); err != nil {
		t.Fatalf("CreateSession: %v", err)
	}
	if _, err := db.ExecContext(t.Context(), `DELETE FROM users WHERE id = ?`, u.ID); err != nil {
		t.Fatalf("delete user: %v", err)
	}

	session, err := repo.FindSession(t.Context(), "hash-1", baseTime)
	if err != nil {
		t.Fatalf("FindSession: %v", err)
	}
	if session != nil {
		t.Error("利用者を消してもセッションが残っている")
	}
}

// upsertAs は subject を固定して login だけを変えながらログインさせる。
func upsertAs(
	t *testing.T, repo *sqlite.SessionRepository, subject, login string, at time.Time,
) port.User {
	t.Helper()

	u, err := repo.UpsertUser(t.Context(), port.User{
		Provider: "github", Subject: subject, Login: login, DisplayName: login,
		CreatedAt: at, UpdatedAt: at,
	})
	if err != nil {
		t.Fatalf("UpsertUser(%s, %s): %v", subject, login, err)
	}
	return u
}

// loginOf は ID で引いた行の login を返す。
func loginOf(t *testing.T, repo *sqlite.SessionRepository, id string) string {
	t.Helper()

	u, err := repo.FindUser(t.Context(), id)
	if err != nil || u == nil {
		t.Fatalf("FindUser(%s) = (%+v, %v)", id, u, err)
	}
	return u.Login
}

// 改名で空いた login を別人が取った（#142、ADR 0053）。A は bob から改名したが、
// etoki には入り直していないので、手元の行は bob のまま残る。**B のログインが
// 通り、bob は B だけが持つ。** 外さないと、一意索引（マイグレーション 0012）が
// B のログインを弾く。
func TestUpsertUser_ReleasesLoginTakenByAnother(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	old := upsertAs(t, repo, "1", "bob", baseTime)
	fresh := upsertAs(t, repo, "2", "bob", baseTime.Add(time.Hour))

	if got := loginOf(t, repo, fresh.ID); got != "bob" {
		t.Errorf("後から取った B の login = %q, want bob", got)
	}

	// 古い行は消さない。セッションが ID で指している。login だけを外すので、
	// A が入り直せば新しい login が書かれる。
	prev, err := repo.FindUser(t.Context(), old.ID)
	if err != nil {
		t.Fatalf("FindUser: %v", err)
	}
	if prev == nil || prev.Login != "" {
		t.Fatalf("以前の持ち主 = %+v, want login を外した行", prev)
	}
	if !prev.UpdatedAt.Equal(baseTime) {
		t.Errorf("以前の持ち主の UpdatedAt = %v, want %v（最後にログインした時刻は動かさない）",
			prev.UpdatedAt, baseTime)
	}

	renamed := upsertAs(t, repo, "1", "bob2", baseTime.Add(2*time.Hour))
	if got := loginOf(t, repo, renamed.ID); got != "bob2" {
		t.Errorf("入り直した A の login = %q, want bob2", got)
	}
}

// GitHub の login は大文字小文字を区別しない。一意索引も区別せずに比べるので、
// 外すときも同じ規則で比べる。区別すると、ALICE を取った人のログインが、
// Alice を名乗ったままの行に当たって索引に弾かれる。
func TestUpsertUser_ReleasesLoginIgnoringCase(t *testing.T) {
	t.Parallel()

	repo := newSessions(t, newDB(t))
	old := upsertAs(t, repo, "1", "Alice", baseTime)
	other := upsertAs(t, repo, "2", "ALICE", baseTime.Add(time.Hour))

	if got := loginOf(t, repo, other.ID); got != "ALICE" {
		t.Errorf("後から取った login = %q, want ALICE", got)
	}
	if got := loginOf(t, repo, old.ID); got != "" {
		t.Errorf("以前の持ち主の login = %q, want 外した行", got)
	}
}

// 0012 より前に、改名で同じ login の行が 2 つ（大文字小文字違いを含む）
// できていた DB。移行で最後にログインした 1 行だけに login を残し、以後の
// 一意索引が張れる状態にする。
func TestMigrate_KeepsLoginOnlyOnTheLatestHolder(t *testing.T) {
	t.Parallel()

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "etoki.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	if _, err := db.ExecContext(t.Context(),
		`CREATE TABLE schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`,
	); err != nil {
		t.Fatalf("create schema_migrations: %v", err)
	}
	names, err := fs.Glob(migrations.FS, "*.sql")
	if err != nil {
		t.Fatalf("glob: %v", err)
	}
	sort.Strings(names)
	for _, name := range names {
		if name >= "0012" {
			break
		}
		body, err := migrations.FS.ReadFile(name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		if _, err := db.ExecContext(t.Context(), string(body)); err != nil {
			t.Fatalf("apply %s: %v", name, err)
		}
		if _, err := db.ExecContext(t.Context(),
			`INSERT INTO schema_migrations VALUES (?, '2026-01-01T00:00:00Z')`, name,
		); err != nil {
			t.Fatalf("record %s: %v", name, err)
		}
	}

	for _, row := range [][]string{
		{"old", "1", "bob", "2026-01-01T00:00:00Z"},
		{"new", "2", "Bob", "2026-02-01T00:00:00Z"},
		{"solo", "3", "carol", "2026-01-01T00:00:00Z"},
		// 同じ秒の中の前後。RFC3339Nano は末尾の 0 を落とすので、文字列で比べると
		// 00.5Z が 00Z より前に並ぶ。
		{"sec-old", "4", "dave", "2026-03-01T00:00:00Z"},
		{"sec-new", "5", "dave", "2026-03-01T00:00:00.5Z"},
	} {
		if _, err := db.ExecContext(t.Context(),
			`INSERT INTO users (id, provider, subject, login, display_name, created_at, updated_at)
			 VALUES (?, 'github', ?, ?, '', ?, ?)`, row[0], row[1], row[2], row[3], row[3],
		); err != nil {
			t.Fatalf("seed user: %v", err)
		}
	}

	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	repo := newSessions(t, db)
	for id, want := range map[string]string{
		"old": "", "new": "Bob", "solo": "carol", "sec-old": "", "sec-new": "dave",
	} {
		u, err := repo.FindUser(t.Context(), id)
		if err != nil || u == nil {
			t.Fatalf("FindUser(%s) = (%+v, %v)", id, u, err)
		}
		if u.Login != want {
			t.Errorf("%s の login = %q, want %q", id, u.Login, want)
		}
	}

	// 以後は同じ login を 2 行に持たせられない。
	if _, err := db.ExecContext(t.Context(),
		`INSERT INTO users (id, provider, subject, login, display_name, created_at, updated_at)
		 VALUES ('dup', 'github', '9', 'CAROL', '', '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z')`,
	); err == nil {
		t.Error("大文字小文字違いの同じ login を直接 INSERT できた")
	}
}

// 期限を可変幅で書いていた頃の行も、移行のあとは秒の切れ目まで延びない（#274）。
// 比べる値だけを固定幅にすると、旧い行の `…:00Z` は `…:00.300000000Z` より
// 後に並び、期限を 1 秒未満過ぎても通る。
func TestMigrate_PadsLegacyExpiryToFixedWidth(t *testing.T) {
	t.Parallel()

	db, err := sqlite.Open(t.Context(), filepath.Join(t.TempDir(), "etoki.db"))
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	migrateUpTo(t, db, "0017")

	if _, err := db.ExecContext(t.Context(),
		`INSERT INTO users (id, provider, subject, login, display_name, created_at, updated_at)
		 VALUES ('u1', 'github', '1', 'alice', '', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
	); err != nil {
		t.Fatalf("seed user: %v", err)
	}

	// 秒ちょうど（小数部が無い）と、末尾の 0 が落ちた小数部の 2 つ。
	whole := baseTime.Add(time.Hour)
	frac := baseTime.Add(time.Hour + 500*time.Millisecond)
	for token, exp := range map[string]time.Time{"whole": whole, "frac": frac} {
		legacy := exp.UTC().Format(time.RFC3339Nano)
		if _, err := db.ExecContext(t.Context(),
			`INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, 'u1', ?, ?)`,
			token, "2026-01-01T00:00:00Z", legacy,
		); err != nil {
			t.Fatalf("seed session: %v", err)
		}
		if _, err := db.ExecContext(t.Context(),
			`INSERT INTO oauth_states (state, return_to, created_at, expires_at) VALUES (?, '', ?, ?)`,
			token, "2026-01-01T00:00:00Z", legacy,
		); err != nil {
			t.Fatalf("seed state: %v", err)
		}
	}

	if err := sqlite.Migrate(t.Context(), db); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	repo := newSessions(t, db)
	for token, exp := range map[string]time.Time{"whole": whole, "frac": frac} {
		if got, err := repo.FindSession(t.Context(), token, exp.Add(-300*time.Millisecond)); err != nil || got == nil {
			t.Errorf("%s: 期限の 300ms 前の FindSession() = (%v, %v), want 返る", token, got, err)
		}
		if got, err := repo.FindSession(t.Context(), token, exp.Add(300*time.Millisecond)); err != nil || got != nil {
			t.Errorf("%s: 期限を 300ms 過ぎた FindSession() = (%v, %v), want (nil, nil)", token, got, err)
		}
		// 読み戻した期限は元の時刻のまま。桁を足しただけで値は変えない。
		got, err := repo.FindSession(t.Context(), token, exp.Add(-time.Second))
		if err != nil || got == nil || !got.ExpiresAt.Equal(exp) {
			t.Errorf("%s: ExpiresAt = %v, want %v", token, got, exp)
		}
	}

	// state は掃除で同じ期限より前のものが消えるので、手前の時刻で 1 つずつ見る。
	if got, err := repo.ConsumeState(t.Context(), "whole", whole.Add(-300*time.Millisecond)); err != nil || got == nil {
		t.Errorf("whole: 期限の 300ms 前の ConsumeState() = (%v, %v), want 通る", got, err)
	}
	// whole の期限を過ぎた時刻でも、frac の期限（whole の 500ms 後）の手前なら通る。
	if got, err := repo.ConsumeState(t.Context(), "frac", whole.Add(300*time.Millisecond)); err != nil || got == nil {
		t.Errorf("frac: 期限の 200ms 前の ConsumeState() = (%v, %v), want 通る", got, err)
	}

	// 消費した state は消えているので、行の形はセッションで見る。
	var n int
	if err := db.QueryRowContext(t.Context(),
		`SELECT COUNT(*) FROM sessions WHERE length(expires_at) <> 30`).Scan(&n); err != nil {
		t.Fatalf("count: %v", err)
	}
	if n != 0 {
		t.Errorf("固定幅でない期限が %d 行残っている", n)
	}
}
