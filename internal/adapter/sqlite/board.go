package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/yusuke0610/etoki/port"
)

// BoardRepository は port.BoardRepository の SQLite 実装。
type BoardRepository struct {
	db *sql.DB
}

// NewBoardRepository は BoardRepository を作る。
func NewBoardRepository(db *sql.DB) *BoardRepository {
	return &BoardRepository{db: db}
}

var _ port.BoardRepository = (*BoardRepository)(nil)

// summaryColumns はシーン以外の列。Find と List で同じ並びを使う。
//
// scanSummary が並び順に依存するので、片方だけ足すと取り違える。
const summaryColumns = `b.id, b.name,
	b.repository_owner, b.repository_name, b.project_id,
	b.project_number, b.project_title, b.project_url,
	b.created_at, b.updated_at`

// boardColumns は Find が SELECT する列。シーンと背景を末尾に足す。
//
// **一覧はこれを使わない。** BoardSummary はシーンも背景も含まないので、List
// が読んでも捨てるだけになる。捨てるために全ボードぶんをメモリに載せることに
// なる。
//
// 足す位置が末尾なのは、summaryColumns の並びを Find と List で崩さないため。
// 途中に入れると、共有している側の受け皿とずれる。
const boardColumns = summaryColumns + `, b.scene, b.premise`

// Create は新しいボードを保存する。
func (r *BoardRepository) Create(ctx context.Context, b port.Board) error {
	if _, err := r.db.ExecContext(ctx,
		`INSERT INTO boards (id, name, scene,
		                     repository_owner, repository_name, project_id,
		                     project_number, project_title, project_url,
		                     created_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		b.ID, b.Name, b.Scene,
		b.Target.RepositoryOwner, b.Target.RepositoryName, b.Target.ProjectID,
		b.Target.ProjectNumber, b.Target.ProjectTitle, b.Target.ProjectURL,
		formatTime(b.CreatedAt), formatTime(b.UpdatedAt),
	); err != nil {
		return fmt.Errorf("insert board %s: %w", b.ID, err)
	}
	return nil
}

// UpdateScene はシーンと画像と更新時刻を更新し、書いたあとにボードが持って
// いる画像の ID を返す。
//
// base がいまの版と違えば何も書かず port.ErrConflict を返す（ADR 0020）。
//
// **シーンと画像は 1 トランザクションで書く**（ADR 0074）。照合に負けたら
// 画像も足さず消さない。分けると、照合に負けた保存の画像だけが残ったり、
// シーンが指す画像が消えたりする。
func (r *BoardRepository) UpdateScene(
	ctx context.Context, id string, w port.SceneWrite, base, updatedAt time.Time,
) ([]string, error) {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin update board %s: %w", id, err)
	}
	defer func() { _ = tx.Rollback() }()

	// 版の照合は UPDATE と同じ 1 文に置く。先に SELECT して比べる形にすると、比べてから
	// 書くまでの隙間に入った保存を上書きする。照合したい相手はその隙間に
	// 現れるので、隙間を作った時点で守れない。
	//
	// **画像はこの文の後に書く。** 照合に通った保存だけが画像に触れる。
	res, err := tx.ExecContext(ctx,
		`UPDATE boards SET scene = ?, updated_at = ?
		 WHERE id = ? AND updated_at = ?`,
		w.Scene, formatTime(updatedAt), id, formatTime(base))
	if err != nil {
		return nil, fmt.Errorf("update board %s: %w", id, err)
	}

	n, err := res.RowsAffected()
	if err != nil {
		return nil, fmt.Errorf("rows affected for board %s: %w", id, err)
	}
	if n == 0 {
		// 何も書いていないので、ここで閉じてから理由を引き直す。
		_ = tx.Rollback()
		return nil, r.updateMissed(ctx, id)
	}

	for _, f := range w.Added {
		// 同じ ID がすでにあれば置き換える。保存はその時点のボードの姿を
		// 決めるもので、送られてきたものが正しい（ADR 0074）。
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO board_files (board_id, id, bytes, data) VALUES (?, ?, ?, ?)
			 ON CONFLICT (board_id, id) DO UPDATE
			 SET bytes = excluded.bytes, data = excluded.data`,
			id, f.ID, len(f.Data), f.Data,
		); err != nil {
			return nil, fmt.Errorf("put file %s of board %s: %w", f.ID, id, err)
		}
	}

	// シーンから外れた画像を消す。ID の集合は JSON の配列 1 つで渡す。
	// プレースホルダを ID の数だけ並べると、画像の多いボードで変数の上限に
	// 当たりうる。
	referenced, err := json.Marshal(nonNil(w.Referenced))
	if err != nil {
		return nil, fmt.Errorf("encode referenced files of board %s: %w", id, err)
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM board_files
		 WHERE board_id = ? AND id NOT IN (SELECT value FROM json_each(?))`,
		id, string(referenced),
	); err != nil {
		return nil, fmt.Errorf("delete unreferenced files of board %s: %w", id, err)
	}

	// 書いたあとに持っている画像を、同じトランザクションの中で読む。
	// 呼び出し側はこれを次の保存の基準にする（何を送らなくてよいか）。
	held, err := fileIDs(ctx, tx, id)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit update board %s: %w", id, err)
	}
	return held, nil
}

// updateMissed は照合つきの UPDATE が 0 行だった理由を返す。
//
// 0 行の理由は 2 つある。ボードが無いのか、版が古いのか。UPDATE は
// どちらかを返さないので、在るかどうかだけを引き直して分ける。この 2 文の
// 間にボードが消される（Delete、ADR 0042）ことはありうるが、そのときは
// 「無くなった」が正しい答えなので、引き直しの結果をそのまま採ってよい。
func (r *BoardRepository) updateMissed(ctx context.Context, id string) error {
	ok, err := r.exists(ctx, id)
	if err != nil {
		return err
	}
	if ok {
		return fmt.Errorf("update board %s: %w", id, port.ErrConflict)
	}
	return fmt.Errorf("update board %s: %w", id, port.ErrNotFound)
}

// nonNil は nil のスライスを空のスライスにする。JSON で null ではなく [] に
// するため。json_each(null) は何も返さないので、NOT IN が空集合と比べる
// 形にならない。
func nonNil(ids []string) []string {
	if ids == nil {
		return []string{}
	}
	return ids
}

// queryer は *sql.DB と *sql.Tx の共通部分。
type queryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

// fileIDs はボードが持っている画像の ID を昇順で返す。
func fileIDs(ctx context.Context, q queryer, boardID string) ([]string, error) {
	rows, err := q.QueryContext(ctx,
		`SELECT id FROM board_files WHERE board_id = ? ORDER BY id`, boardID)
	if err != nil {
		return nil, fmt.Errorf("list file ids of board %s: %w", boardID, err)
	}
	defer func() { _ = rows.Close() }()

	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("scan file id: %w", err)
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate file ids: %w", err)
	}
	return ids, nil
}

// exists はそのボードが在るかどうかを返す。
//
// Find で引き直さないのは、判断に要らないシーンまで読み出すことになるため。
func (r *BoardRepository) exists(ctx context.Context, id string) (bool, error) {
	var one int
	err := r.db.QueryRowContext(ctx,
		`SELECT 1 FROM boards WHERE id = ?`, id).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("check access to board %s: %w", id, err)
	}
	return true, nil
}

// Delete はボードを消す。
//
// sync_runs / sync_items / board_files は外部キーの ON DELETE CASCADE で
// 一緒に消える。**ここで消す順を書かない。** 書くと消える範囲の定義がスキーマと
// Go の 2 箇所になり、テーブルを足したときに片方だけ古くなる。
func (r *BoardRepository) Delete(ctx context.Context, id string) error {
	return r.exec(ctx, "board "+id, `DELETE FROM boards WHERE id = ?`, id)
}

// UpdateName は名前だけを更新する。
//
// **updated_at は SET に書かない。** あれはシーンの版であり保存の照合基準
// （ADR 0020）。名前を直しただけで進めると、そのボードを別のタブで開いている
// ぶんの次の保存が理由なく 409 になる。
func (r *BoardRepository) UpdateName(ctx context.Context, id, name string) error {
	return r.exec(ctx, "board "+id, `UPDATE boards SET name = ? WHERE id = ?`, name, id)
}

// UpdateTarget は作成先だけを更新する。
//
// **updated_at は SET に書かない**（UpdateName と同じ、ADR 0092）。版を動かすのは
// シーンの保存だけ。
func (r *BoardRepository) UpdateTarget(
	ctx context.Context, id string, t port.BoardTarget,
) error {
	return r.exec(ctx, "board "+id,
		`UPDATE boards
		 SET repository_owner = ?, repository_name = ?, project_id = ?,
		     project_number = ?, project_title = ?, project_url = ?
		 WHERE id = ?`,
		t.RepositoryOwner, t.RepositoryName, t.ProjectID,
		t.ProjectNumber, t.ProjectTitle, t.ProjectURL, id)
}

// UpdateTargetDisplay は作成先の表示用スナップショットだけを更新する。
//
// **作成先の 3 列は SET に書かない。** 固定後に通る唯一の経路なので、ここが
// 書けるようになると固定が意味を失う（ADR 0037）。**updated_at も書かない**
// （ADR 0092）。
func (r *BoardRepository) UpdateTargetDisplay(
	ctx context.Context, id string, d port.BoardTargetDisplay,
) error {
	return r.exec(ctx, "board "+id,
		`UPDATE boards
		 SET project_number = ?, project_title = ?, project_url = ?
		 WHERE id = ?`,
		d.ProjectNumber, d.ProjectTitle, d.ProjectURL, id)
}

// UpdatePremise はボードの背景だけを更新する（ADR 0093）。
//
// **照合は UPDATE と同じ 1 文に置く。** 先に読んで比べる形にすると、比べて
// から書くまでの隙間に入った別の編集を上書きする（ADR 0020 と同じ理由）。
// 比べるのは本文そのもので、版の列は持たない。
//
// **updated_at は SET に書かない**（UpdateName と同じ、ADR 0092）。
func (r *BoardRepository) UpdatePremise(
	ctx context.Context, id, base, premise string,
) error {
	res, err := r.db.ExecContext(ctx,
		`UPDATE boards SET premise = ?
		 WHERE id = ? AND premise = ?`,
		premise, id, base)
	if err != nil {
		return fmt.Errorf("update premise of board %s: %w", id, err)
	}

	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("rows affected for premise of board %s: %w", id, err)
	}
	if n == 0 {
		// 触れないのか、背景が食い違ったのかを分ける（UpdateScene と同じ）。
		return r.updateMissed(ctx, id)
	}
	return nil
}

// exec は 1 行更新を実行し、対象が無ければ ErrNotFound にする。
//
// UPDATE と DELETE は対象が無くてもエラーにならない。存在しない行への更新が
// 黙って成功すると、呼び出し側は保存できたと思い込む。
func (r *BoardRepository) exec(ctx context.Context, what, query string, args ...any) error {
	res, err := r.db.ExecContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("update %s: %w", what, err)
	}

	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("rows affected for %s: %w", what, err)
	}
	if n == 0 {
		return fmt.Errorf("update %s: %w", what, port.ErrNotFound)
	}

	return nil
}
