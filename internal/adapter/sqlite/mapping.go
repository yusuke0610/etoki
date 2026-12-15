package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/yusuke0610/etoki/port"
)

// MappingRepository は port.MappingRepository の SQLite 実装。
type MappingRepository struct {
	db *sql.DB
}

// NewMappingRepository は MappingRepository を作る。
func NewMappingRepository(db *sql.DB) *MappingRepository {
	return &MappingRepository{db: db}
}

var _ port.MappingRepository = (*MappingRepository)(nil)

// SaveRun は run とその Items を 1 トランザクションで保存する。
//
// 途中で失敗したら run ごと保存しない。部分的に書き込まれた run が残ると、
// 3 状態判定が「作成済み」と誤答してしまうため。
func (r *MappingRepository) SaveRun(ctx context.Context, run port.SyncRun) (int64, error) {
	// DB に触る前に弾けるものは弾く。CHECK 制約でも防げるが、エラーメッセージが
	// 「どの item が不正か」を示せる分こちらが役に立つ。
	//
	// **Outcome のゼロ値も弾く。** NULL は「記録していなかった頃の run」を
	// 表すので、書き忘れを通すとそこに紛れて後から見分けられない（ADR 0043）。
	if !run.Outcome.Valid() {
		return 0, fmt.Errorf("invalid outcome %q for run on %s/%s",
			run.Outcome, run.BoardID, run.AnnotationID)
	}
	// 理由が入るのは途中で失敗したときだけ。完走した run に理由が付いたり、
	// 失敗した run の理由が空だったりすると、どちらも読む側が意味を決められない。
	if (run.Error != "") != (run.Outcome == port.OutcomeIncomplete) {
		return 0, fmt.Errorf("outcome %q and error %q disagree for run on %s/%s",
			run.Outcome, run.Error, run.BoardID, run.AnnotationID)
	}

	for _, it := range run.Items {
		if !it.Kind.Valid() {
			return 0, fmt.Errorf("invalid kind %q for local_id %q", it.Kind, it.LocalID)
		}
		if !it.Action.Valid() {
			return 0, fmt.Errorf("invalid action %q for local_id %q", it.Action, it.LocalID)
		}
		// 確定しているなら相手の item ID が分かっているはず。空のまま確定させると
		// 畳み込み（ADR 0026）が空文字でグループを作り、別々の item が 1 つに
		// 混ざる。CHECK 制約でも弾くが、どの item かを言えるのはこちら。
		if it.Confirmed && it.ItemID == "" {
			return 0, fmt.Errorf("confirmed item %q has no item id", it.LocalID)
		}
		// 種別と親を設定し終えたかは、これから書く行では必ず決まっている
		// （ADR 0139）。ゼロ値を通すと、写し忘れが「記録していなかった頃の行」に
		// 紛れる。届いたか分からない行は設定に進んでいないので、設定し終えた
		// とは書けない（CHECK でも弾くが、どの item かを言えるのはこちら）。
		if !it.Fields.Valid() {
			return 0, fmt.Errorf("invalid fields %q for local_id %q", it.Fields, it.LocalID)
		}
		if !it.Confirmed && it.Fields == port.FieldsSet {
			return 0, fmt.Errorf("unconfirmed item %q cannot have its fields set", it.LocalID)
		}
	}

	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("begin save run: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	// 理由は NULL か中身のどちらかにする。空文字で入れると「理由が無い失敗」と
	// 「記録していない」が同じ形で並ぶ。
	var failure *string
	if run.Error != "" {
		failure = &run.Error
	}

	res, err := tx.ExecContext(ctx,
		`INSERT INTO sync_runs
		   (board_id, annotation_element_id, content_hash, created_at, outcome, error)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		run.BoardID, run.AnnotationID, run.ContentHash, formatTime(run.CreatedAt),
		string(run.Outcome), failure,
	)
	if err != nil {
		return 0, fmt.Errorf("insert sync_run: %w", err)
	}

	runID, err := res.LastInsertId()
	if err != nil {
		return 0, fmt.Errorf("last insert id for sync_run: %w", err)
	}

	for _, it := range run.Items {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO sync_items
			   (run_id, item_id, kind, title, body, local_id, parent_local_id,
			    action, created_at, confirmed, item_database_id, fields)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			runID, it.ItemID, string(it.Kind), it.Title, it.Body,
			it.LocalID, it.ParentLocalID, string(it.Action), formatTime(it.CreatedAt),
			it.Confirmed, it.ItemDatabaseID, string(it.Fields),
		); err != nil {
			return 0, fmt.Errorf("insert sync_item %q: %w", it.LocalID, err)
		}
	}

	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit save run: %w", err)
	}

	return runID, nil
}

// FindLatestRun は注釈の最新の run を Items 込みで返す。
func (r *MappingRepository) FindLatestRun(ctx context.Context, boardID, annotationID string) (*port.SyncRun, error) {
	// 最新は created_at ではなく id で決める。時刻は呼び出し側が与えるため
	// 同一時刻の run がありえて、created_at だけでは順序が定まらない。
	row := r.db.QueryRowContext(ctx,
		`SELECT `+runColumns+`
		   FROM sync_runs AS r
		  WHERE r.board_id = ? AND r.annotation_element_id = ?
		  ORDER BY r.id DESC
		  LIMIT 1`,
		boardID, annotationID,
	)

	run, err := scanRun(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, fmt.Errorf("find latest run for %s/%s: %w", boardID, annotationID, err)
	}

	items, err := r.itemsByRunIDs(ctx, []int64{run.ID})
	if err != nil {
		return nil, err
	}
	run.Items = items[run.ID]

	return &run, nil
}

// ListLatestRunsByBoard はボード内の注釈ごとに最新の run を返す。
func (r *MappingRepository) ListLatestRunsByBoard(ctx context.Context, boardID string) ([]port.SyncRun, error) {
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+runColumns+`
		   FROM sync_runs AS r
		   JOIN (
		          SELECT annotation_element_id, MAX(id) AS max_id
		            FROM sync_runs
		           WHERE board_id = ?
		           GROUP BY annotation_element_id
		        ) AS latest
		     ON r.id = latest.max_id
		  ORDER BY r.annotation_element_id`,
		boardID,
	)
	if err != nil {
		return nil, fmt.Errorf("list latest runs for board %s: %w", boardID, err)
	}
	defer func() { _ = rows.Close() }()

	var (
		runs []port.SyncRun
		ids  []int64
	)
	for rows.Next() {
		run, err := scanRun(rows)
		if err != nil {
			return nil, fmt.Errorf("scan sync_run: %w", err)
		}
		runs = append(runs, run)
		ids = append(ids, run.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate sync_runs: %w", err)
	}

	// items は run ごとに引かず 1 クエリでまとめて取る。注釈数だけクエリが
	// 増えるのを避けるため。
	items, err := r.itemsByRunIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i := range runs {
		runs[i].Items = items[runs[i].ID]
	}

	return runs, nil
}

// ListRunsByAnnotation はその注釈の run を新しい順で Items 込みに返す。
//
// 並びは id の降順。**created_at で並べない。** 時刻は呼び出し側が与えるので、
// 同じ時刻の run がありうる（FindLatestRun と同じ理由）。
func (r *MappingRepository) ListRunsByAnnotation(
	ctx context.Context, boardID, annotationID string, limit int,
) ([]port.SyncRun, error) {
	if limit <= 0 {
		return nil, nil
	}

	rows, err := r.db.QueryContext(ctx,
		`SELECT `+runColumns+`
		   FROM sync_runs AS r
		  WHERE r.board_id = ? AND r.annotation_element_id = ?
		  ORDER BY r.id DESC
		  LIMIT ?`,
		boardID, annotationID, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("list runs for %s/%s: %w", boardID, annotationID, err)
	}
	defer func() { _ = rows.Close() }()

	var (
		runs []port.SyncRun
		ids  []int64
	)
	for rows.Next() {
		run, err := scanRun(rows)
		if err != nil {
			return nil, fmt.Errorf("scan sync_run: %w", err)
		}
		runs = append(runs, run)
		ids = append(ids, run.ID)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate sync_runs: %w", err)
	}

	// items は run ごとに引かず 1 クエリでまとめて取る（ListLatestRunsByBoard と
	// 同じ理由）。
	items, err := r.itemsByRunIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i := range runs {
		runs[i].Items = items[runs[i].ID]
	}

	return runs, nil
}

// itemsByRunIDs は複数の run の items をまとめて引き、run ID ごとに束ねて返す。
func (r *MappingRepository) itemsByRunIDs(ctx context.Context, runIDs []int64) (map[int64][]port.SyncItem, error) {
	result := make(map[int64][]port.SyncItem, len(runIDs))
	if len(runIDs) == 0 {
		return result, nil
	}

	// IN 句のプレースホルダは件数分を組み立てる必要がある。値そのものは
	// 引数として渡すので、SQL 文字列に埋め込むのは "?" だけ。
	placeholders := strings.Repeat(",?", len(runIDs))[1:]
	args := make([]any, len(runIDs))
	for i, id := range runIDs {
		args[i] = id
	}

	// 別名 i を付けるのは itemColumns を使うため。畳み込みの側と列の並びを
	// 分けると、port.SyncItem に足したときに片方だけ直すことになる。
	//nolint:gosec // 連結するのは列名の定数とプレースホルダの "?" だけで、値は引数で渡す（G202）
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+itemColumns+`
		   FROM sync_items i
		  WHERE i.run_id IN (`+placeholders+`)
		  ORDER BY i.id`,
		args...,
	)
	if err != nil {
		return nil, fmt.Errorf("select sync_items: %w", err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		it, err := scanItem(rows)
		if err != nil {
			return nil, err
		}

		result[it.RunID] = append(result[it.RunID], it)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate sync_items: %w", err)
	}

	return result, nil
}

// ListItemsByAnnotation はその注釈が GitHub に在らしめているものを返す。
func (r *MappingRepository) ListItemsByAnnotation(
	ctx context.Context, boardID, annotationID string,
) ([]port.SyncItem, error) {
	byAnnotation, err := r.listFoldedItems(ctx,
		`r2.board_id = ? AND r2.annotation_element_id = ?`, boardID, annotationID)
	if err != nil {
		return nil, err
	}

	// nil ではなく空スライスを返す。「一度も実行していない」と「実行したが
	// 0 件だった」を呼び出し側が区別する必要はなく、どちらも在るものが無い。
	if items := byAnnotation[annotationID]; items != nil {
		return items, nil
	}
	return []port.SyncItem{}, nil
}

// runColumns は scanRun が読む列。itemColumns と同じく並び順に依存するので、
// 片方だけ足すと取り違える。sync_runs は r の別名で引く。
const runColumns = `r.id, r.board_id, r.annotation_element_id, r.content_hash,
	   r.created_at, r.outcome, r.error`

func scanRun(s rowScanner) (port.SyncRun, error) {
	var (
		run       port.SyncRun
		createdAt string
		// outcome と error は列を足す前の run では NULL。**ゼロ値に落とすのは
		// 「記録していない」の意味**であって、成功ではない（ADR 0043）。
		outcome sql.NullString
		failure sql.NullString
	)
	if err := s.Scan(
		&run.ID, &run.BoardID, &run.AnnotationID, &run.ContentHash, &createdAt,
		&outcome, &failure,
	); err != nil {
		return port.SyncRun{}, err
	}

	run.Outcome = port.RunOutcome(outcome.String)
	run.Error = failure.String

	var err error
	if run.CreatedAt, err = parseTime(createdAt); err != nil {
		return port.SyncRun{}, err
	}

	return run, nil
}

// ListItemsByBoard は畳み込みをボード全体で行い、注釈ごとに束ねて返す。
//
// 注釈ごとに呼び分けると、一覧を描くたびに注釈の数だけ問い合わせが増える。
func (r *MappingRepository) ListItemsByBoard(
	ctx context.Context, boardID string,
) (map[string][]port.SyncItem, error) {
	return r.listFoldedItems(ctx, `r2.board_id = ?`, boardID)
}

// itemColumns は scanItem が読む列。並び順に依存するので、片方だけ足すと
// 取り違える。
var itemColumns = itemColumnsWith("i.item_database_id")

// itemColumnsWith は item_database_id の出どころだけを差し替えた itemColumns。
//
// 畳み込みでこの列だけ別の行から採るためにある（foldedItemsQuery）。並びを
// 2 通り書くと片方だけ足すことになるので、差し替えられるのはこの 1 列に限る。
func itemColumnsWith(databaseID string) string {
	return `i.id, i.run_id, i.item_id, i.kind, i.title, i.body,
	i.local_id, i.parent_local_id, i.action, i.created_at, i.confirmed, i.fields, ` + databaseID
}

// foldedItemsQuery は run 履歴を item_id で畳んで読む問い合わせ。
// where は sync_runs（別名 r2）への絞り込みで、呼び出し側が与える。
//
// **畳み込みの規則の定義はここ 1 箇所（ADR 0026）。** 最新 run の items では
// ない。更新は同じ item_id に吸収され、今回触らなかった item も残り続ける。
//
// 採るのは item ごとの `MAX(sync_items.id)`、並べるのは `MIN` の順。created_at は
// 呼び出し側が与えるので同一時刻がありえて順序が定まらない（最新 run を id で
// 決めているのと同じ理由）。
//
// **並びは「最初に作られた順」で固定する。** 最新の記録の順に並べると、1 件
// 更新しただけでその item が一覧の末尾へ動く。中身を書き換えただけで並びが
// 変わると、開発者は同じものを見ていることを確かめ直すことになる。
//
// **グループの単位は常に (注釈, item_id)。** 注釈 1 件に絞る呼び出しでは注釈が
// 定数になるので、item_id だけで畳むのと同じ結果になる。単位を 2 通り持つと、
// ADR 0026 を見直したときに片方だけ直せてしまい、「注釈を開くと出るがボード
// 一覧には出ない」が起きる。**食い違いに気づくのは開発者ではなく利用者になる。**
//
// **item_database_id だけは最新の行から読まず、グループ全体の MAX を採る**
// （ADR 0057）。title / body は「そのとき書いたものの写し」なので最新の行が
// 正しいが、これは item の不変の属性で、どの行が持っていても同じ値になる。
// 最新の行だけを読むと、後の run が値を取り損ねたときに前に知った値を失う。
// MAX にしておけば、列を足す前の item も後で更新した時点で埋まる。
//
// **届いたか分からない書き込みは入れない**（ADR 0056）。ここが返すのは「いま
// GitHub に在るもの」で、在るかどうかが分からないものは別の口が返す
// （ListUnconfirmedItemsByBoard）。未確定の作成は item_id を持たないので、
// 混ぜると空文字が 1 つのグループになり、別々の書き込みが 1 件に見える。
//
// 注釈の列を itemColumns の後ろに置くのは、scanItem の並びを崩さないため。
func foldedItemsQuery(where string) string {
	return `SELECT ` + itemColumnsWith("folded.item_database_id") + `, folded.annot
		   FROM sync_items i
		   JOIN (
		     SELECT r2.annotation_element_id AS annot,
		            i2.item_id,
		            MIN(i2.id) AS first_id,
		            MAX(i2.id) AS last_id,
		            MAX(i2.item_database_id) AS item_database_id
		       FROM sync_items i2
		       JOIN sync_runs r2 ON r2.id = i2.run_id
		      WHERE i2.confirmed = 1 AND ` + where + `
		      GROUP BY r2.annotation_element_id, i2.item_id
		   ) folded ON folded.last_id = i.id
		  ORDER BY folded.annot, folded.first_id`
}

// openUnconfirmed は「まだ解けていない、届いたか分からない書き込み」の条件。
// sync_items を i、その run を run と呼ぶ問い合わせに WHERE として足す。
//
// **一覧（ListUnconfirmedItemsByBoard）と、確かめた結果を書く口
// （ResolveUnconfirmedItem）が同じものを使う。** 書ける行と見える行が食い違うと、
// 画面に出ていない行を確かめたことにできるか、出ている行を確かめられない。
//
// 外すのは 2 つ。
//
// 1 つは開発者が確かめた行（resolution が入っている、ADR 0126）。
//
// もう 1 つは、あとで同じ item に確定の記録が付いたもの。未確定の更新のあとに
// その item へ書けたなら、いま GitHub に何があるかは分かっている。**比べるのは
// id の前後。** 順序を見ないと、先に書けていてあとで分からなくなった並びまで
// 解けたことにしてしまう。
//
// item_id が空の行（未確定の作成）は `i2.item_id = i.item_id` が空文字どうしで
// 一致しうるので、`i.item_id <> ”` で先に外す。**解ける不確かさと、解けない
// 不確かさを取り違えない。**
const openUnconfirmed = `i.confirmed = 0
		    AND i.resolution IS NULL
		    AND NOT (
		      i.item_id <> '' AND EXISTS (
		        SELECT 1
		          FROM sync_items i2
		          JOIN sync_runs r2 ON r2.id = i2.run_id
		         WHERE r2.board_id = run.board_id
		           AND r2.annotation_element_id = run.annotation_element_id
		           AND i2.item_id = i.item_id
		           AND i2.confirmed = 1
		           AND i2.id > i.id
		      )
		    )`

// ListUnconfirmedItemsByBoard は届いたか分からない書き込みを注釈ごとに返す
// （ADR 0056）。
//
// **畳まない。** 未確定の作成は item_id を持たないので、畳む鍵が無い。1 回ずつが
// 別々の「届いたかもしれない書き込み」であり、まとめる根拠も無い。
//
// 何を外すかは openUnconfirmed。
func (r *MappingRepository) ListUnconfirmedItemsByBoard(
	ctx context.Context, boardID string,
) (map[string][]port.SyncItem, error) {
	//nolint:gosec // 連結するのは列名と条件の定数だけで、値は引数で渡す（G202）
	rows, err := r.db.QueryContext(ctx,
		`SELECT `+itemColumns+`, run.annotation_element_id
		   FROM sync_items i
		   JOIN sync_runs run ON run.id = i.run_id
		  WHERE run.board_id = ?
		    AND `+openUnconfirmed+`
		  ORDER BY i.id`,
		boardID,
	)
	if err != nil {
		return nil, fmt.Errorf("select unconfirmed sync_items: %w", err)
	}
	defer func() { _ = rows.Close() }()

	byAnnotation := make(map[string][]port.SyncItem)

	for rows.Next() {
		var annotationID string

		it, err := scanItem(rows, &annotationID)
		if err != nil {
			return nil, err
		}

		byAnnotation[annotationID] = append(byAnnotation[annotationID], it)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate unconfirmed sync_items: %w", err)
	}

	return byAnnotation, nil
}

// ResolveUnconfirmedItem は届いたか分からない書き込み 1 件に、開発者が確かめた
// 結果を書き足す（ADR 0126）。
//
// **行は消さない**（ADR 0007）。在ったなら確定に変え、作成なら item ID と識別子を
// 埋める。畳み込み（foldedItemsQuery）は確定した行を item_id で畳むので、それだけで
// 「いま GitHub に在るもの」に入る。無かったなら未確定のまま結果だけを書き、
// openUnconfirmed から外れる。
//
// **読んでから書くまでを 1 つのトランザクションに置く。** 行の種類（作成か更新か）を
// 見てから書くので 2 文になる。SQLite は読んだあとに別の接続が書いた行へ書こうと
// するとトランザクションごと失敗させるので、読んだ条件のまま書ける。UPDATE に
// 同じ条件を重ねても届かない守りになる（テストで壊しても落ちない）ので置かない。
// 同じボードの書き込みはユースケース層でも直列にしてある（BoardLocks）。
func (r *MappingRepository) ResolveUnconfirmedItem(
	ctx context.Context, boardID, annotationID string, res port.UnconfirmedResolution,
) error {
	tx, err := r.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin resolve unconfirmed: %w", err)
	}
	defer func() { _ = tx.Rollback() }()

	var itemID string
	//nolint:gosec // 連結するのは条件の定数だけで、値は引数で渡す（G202）
	err = tx.QueryRowContext(ctx,
		`SELECT i.item_id
		   FROM sync_items i
		   JOIN sync_runs run ON run.id = i.run_id
		  WHERE i.id = ?
		    AND run.board_id = ?
		    AND run.annotation_element_id = ?
		    AND `+openUnconfirmed,
		res.RecordID, boardID, annotationID,
	).Scan(&itemID)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("unconfirmed sync_item %d on %s/%s: %w",
			res.RecordID, boardID, annotationID, port.ErrNotFound)
	}
	if err != nil {
		return fmt.Errorf("select unconfirmed sync_item %d: %w", res.RecordID, err)
	}

	// 答えが行の種類と食い違うなら書かない。**作成が在ったなら ID が要る。** 空の
	// まま確定させると、畳み込みが空文字で 1 つのグループを作る（0013 の CHECK も
	// 弾く）。**更新と「無かった」は ID を持たない。** 更新に別の ID を書くと、
	// 記録が指す item が入れ替わる。
	creation := itemID == ""
	switch {
	case res.Present && creation && res.ItemID == "":
		return fmt.Errorf("unconfirmed creation %d resolved as present without an item id", res.RecordID)
	case (!res.Present || !creation) && (res.ItemID != "" || res.ItemDatabaseID != 0):
		return fmt.Errorf("unconfirmed sync_item %d takes no item id for this resolution", res.RecordID)
	}

	resolution, confirmed := "absent", false
	if res.Present {
		resolution, confirmed = "present", true
	}
	if creation && res.Present {
		itemID = res.ItemID
	}

	// item_database_id は MAX で書く。更新の行が持っていた値を「知らない」（0）で
	// 上書きしないため。作成の行はもともと 0。
	if _, err := tx.ExecContext(ctx,
		`UPDATE sync_items
		    SET resolution = ?, resolved_at = ?, confirmed = ?,
		        item_id = ?, item_database_id = MAX(item_database_id, ?)
		  WHERE id = ?`,
		resolution, formatTime(res.ResolvedAt), confirmed,
		itemID, res.ItemDatabaseID, res.RecordID,
	); err != nil {
		return fmt.Errorf("update sync_item %d: %w", res.RecordID, err)
	}

	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit resolve unconfirmed: %w", err)
	}
	return nil
}

// listFoldedItems は畳み込みの結果を注釈ごとに束ねて返す。
func (r *MappingRepository) listFoldedItems(
	ctx context.Context, where string, args ...any,
) (map[string][]port.SyncItem, error) {
	rows, err := r.db.QueryContext(ctx, foldedItemsQuery(where), args...)
	if err != nil {
		return nil, fmt.Errorf("select folded sync_items: %w", err)
	}
	defer func() { _ = rows.Close() }()

	byAnnotation := make(map[string][]port.SyncItem)

	for rows.Next() {
		var annotationID string

		it, err := scanItem(rows, &annotationID)
		if err != nil {
			return nil, err
		}

		byAnnotation[annotationID] = append(byAnnotation[annotationID], it)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate sync_items: %w", err)
	}

	return byAnnotation, nil
}

// scanItem は itemColumns の並びを読む。
//
// extra は itemColumns の後ろに足した列の受け皿。呼び出し側が SELECT に
// 足したぶんだけ渡す。列と受け皿の数が合わなければ Scan が落ちるので、
// 片方だけ足したまま素通りすることはない（scanSummary と同じ形）。
func scanItem(s rowScanner, extra ...any) (port.SyncItem, error) {
	var (
		it        port.SyncItem
		kind      string
		action    string
		createdAt string
		// 記録していなかった頃の行は NULL（ADR 0139）。空文字の FieldsUnknown に
		// 読む。
		fields sql.NullString
	)
	dest := append([]any{
		&it.ID, &it.RunID, &it.ItemID, &kind, &it.Title, &it.Body,
		&it.LocalID, &it.ParentLocalID, &action, &createdAt, &it.Confirmed,
		&fields, &it.ItemDatabaseID,
	}, extra...)
	if err := s.Scan(dest...); err != nil {
		return port.SyncItem{}, fmt.Errorf("scan sync_item: %w", err)
	}

	it.Kind = port.ItemKind(kind)
	it.Action = port.SyncAction(action)
	it.Fields = port.FieldsResult(fields.String)

	var err error
	if it.CreatedAt, err = parseTime(createdAt); err != nil {
		return port.SyncItem{}, err
	}

	return it, nil
}
