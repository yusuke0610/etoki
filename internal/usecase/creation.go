package usecase

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/port"
)

// カスタムフィールド名の既定値。
//
// GitHub のフィールド名は利用者が決めるので、合わせられるよう差し替え可能に
// してある。既定は日本語環境でも読める短い英単語にした。
const (
	DefaultKindFieldName   = "Kind"
	DefaultParentFieldName = "Parent"
)

// saveRunTimeout は run の記録を待つ上限。
//
// 記録はリクエストの取り消しから切り離すので、代わりに長さで打ち切る。永続化の
// 実装が自分でロック待ちを諦める長さより短くすると、書けたはずの記録をこちらが
// 先に捨てる。ロック待ちの長さは実装が決めるので、余裕を持たせてある。
const saveRunTimeout = 10 * time.Second

// itemWriteTimeout は 1 件ぶんの書き込み（作成とフィールド設定）を待つ上限。
//
// 始めた 1 件はリクエストの取り消しから切り離すので、代わりに長さで打ち切る
// （`applyItems` を参照）。GitHub の呼び出しは 1 件あたり最大 3 回。
const itemWriteTimeout = 60 * time.Second

// MaxCreationDrain は、リクエストが切れてから作成が記録を終えるまでの最長。
//
// **停止の猶予はこれを下回ってはいけない**（ADR 0056）。下回ると、書き込み中の
// 1 件が返る前にプロセスが終わり、その run で先に作れていた項目まで記録されない。
// `etoki.go` の `shutdownTimeout` がここから導かれるので、片方だけ動かして
// 食い違わせることができない。
//
// 足すのは 2 つだけ。切れたあとに残るのは「始めた 1 件を待ち切る」ことと
// 「run を記録する」ことで、次の 1 件には手を付けない（ADR 0051）。
const MaxCreationDrain = itemWriteTimeout + saveRunTimeout

// 作成に固有のエラー。
var (
	// ErrProjectFieldMissing は必要なカスタムフィールドが見つからないことを表す。
	//
	// 黙って作成を続けると、種別も親子も無い draft issue が並ぶだけになり、
	// 2 階層という設計（ADR 0006）が成立しない。止めて設定を促す。
	ErrProjectFieldMissing = errors.New("etoki: required project field is missing")

	// ErrCreationIncomplete は途中まで作成して失敗したことを表す。
	//
	// GitHub に 1 件でも手を付けていれば、このエラーが返っても run は記録されて
	// いる。GitHub 側の draft issue は削除しないため、記録しないと追跡不能になる
	// （ADR 0009）。**何も変えていなければ run は無い。** 最初の 1 件の手前で
	// リクエストが切れたとき（ADR 0051）と、最初の 1 件を GitHub が受理していないと
	// 言い切れるとき（ADR 0056 の追記、#438）。
	ErrCreationIncomplete = errors.New("etoki: draft issue creation did not complete")

	// ErrContentHashMismatch は解釈時点と作成時点の保存済みシーンが違うことを表す。
	ErrContentHashMismatch = errors.New("etoki: board changed after interpretation")

	// ErrPreviousItemUnknown は更新先がその注釈のものではないことを表す。
	//
	// **これが唯一の関門。** previousItemId はリクエストから来るので、確かめずに
	// 通すと、任意の node ID を書いて無関係な draft issue を書き換えられる。
	// 解釈と作成のあいだに別の run が積まれて対応づけが古くなった場合もここに来る。
	// どちらも打ち手は同じで、解釈からやり直す。
	ErrPreviousItemUnknown = errors.New("etoki: previous item does not belong to this annotation")

	// ErrEditedOnGitHub は、書き換える draft issue が前回 etoki が書いたあとに
	// GitHub で直されていることを表す（ADR 0125）。
	//
	// 書き換えは前の内容を丸ごと置き換え、取り消せない。直された内容を見せずに
	// 上書きすると、開発者は失ったあとで気づく。返すときは
	// *ChangedOnGitHubError に包み、GitHub のいまの内容を添える。
	ErrEditedOnGitHub = errors.New("etoki: draft issue was edited on GitHub")

	// ErrDraftUnreadable は、書き換える draft issue のいまの内容を読めなかったことを
	// 表す（ADR 0125）。
	//
	// **読めなければ書かない。** 確かめられなかったものを、確かめたように上書き
	// しない。issue に変換された・消された item はここではなく
	// ErrDraftUnavailable に来る。
	ErrDraftUnreadable = errors.New("etoki: cannot read the draft issue to update")
	// ErrCreationConflict は、解釈が前回ぶんとして読んだ run のあとに、この注釈の
	// 作成が記録されたことを表す（ADR 0122）。別のタブや端末、または応答が
	// 届かなかった作成で記録が増えている。
	ErrCreationConflict = errors.New("etoki: another creation was recorded after interpretation")

	// ErrDraftUnavailable は、書き換える item が draft issue でなくなっていた
	// （GitHub で issue に変換された、消された）ことを表す（#434）。
	//
	// etoki が書き換えるのは draft issue だけ。変換後の issue には人の作業が
	// 載っていて、丸ごとの置き換えで失うものが大きい。上書きを選んでも通らない
	// ので、選択を外すか新しく作るかを開発者が選ぶ。返すときは
	// *ChangedOnGitHubError に包み、項目ごとにどうなっていたかを添える。
	ErrDraftUnavailable = errors.New("etoki: draft issue to update was converted or deleted on GitHub")

	// ErrParentUnavailable は、parentItemId で指した epic が draft issue でなく
	// なっていた（GitHub で issue に変換された、消された）ことを表す（ADR 0134）。
	//
	// ErrDraftUnavailable と分ける。あちらは書き換える相手が無くなった話で、
	// 打ち手は書き換えを外すこと。こちらは親が無くなった話で、打ち手は親を
	// 選び直すこと。
	ErrParentUnavailable = errors.New("etoki: parent epic was converted or deleted on GitHub")

	// ErrTargetNotSelected はボードに作成先が設定されていないことを表す。
	//
	// 作成先はボードごとに持つ（ADR 0014）。未選択のまま作ると、どこにも
	// 置き場所が無い。
	ErrTargetNotSelected = errors.New("etoki: board has no target project")
)

// EditedItem は GitHub で直されていた draft issue の、いまの内容（ADR 0125）。
type EditedItem struct {
	ItemID string
	Title  string
	Body   string
	// Version はこの内容を指す値。上書きを選ぶなら Overwrites に入れて送り返す。
	Version string
}

// UnavailableReason は、書き換える item が draft issue でなくなっていた理由（#434）。
type UnavailableReason string

const (
	// UnavailableConverted は GitHub で issue に変換されたこと。item は同じ ID で在る。
	UnavailableConverted UnavailableReason = "converted"
	// UnavailableDeleted は GitHub で消されたこと。
	UnavailableDeleted UnavailableReason = "deleted"
)

// UnavailableItem は draft issue でなくなっていた書き換え先（#434）。
type UnavailableItem struct {
	ItemID string
	Reason UnavailableReason
}

// ChangedOnGitHubError は、書く前に GitHub を読んで止めたときの項目を添える
// （ADR 0125、#434）。直されていた項目と、draft issue でなくなっていた項目を
// **1 回の止まりで全部返す。** 片方ずつ返すと、片方を片付けて押し直したところで
// もう片方で止まる。
//
// 包む sentinel は、draft issue でなくなった項目があれば ErrDraftUnavailable、
// 無ければ ErrEditedOnGitHub。前者は上書きを選んでも通らないので、そちらの
// 案内を優先する。
//
// **読んだ内容は保存しない。** 画面が差分を見せるためだけに運ぶ。保存すると
// 逆方向の同期（スコープ外）の入口になる。
type ChangedOnGitHubError struct {
	Edited      []EditedItem
	Unavailable []UnavailableItem
}

func (e *ChangedOnGitHubError) Error() string {
	var parts []string
	if len(e.Unavailable) > 0 {
		items := make([]string, len(e.Unavailable))
		for i, it := range e.Unavailable {
			items[i] = fmt.Sprintf("%s (%s)", it.ItemID, it.Reason)
		}
		parts = append(parts, fmt.Sprintf("%v: %s: deselect or create anew",
			ErrDraftUnavailable, strings.Join(items, ", ")))
	}
	if len(e.Edited) > 0 {
		ids := make([]string, len(e.Edited))
		for i, it := range e.Edited {
			ids[i] = it.ItemID
		}
		parts = append(parts, fmt.Sprintf("%v: %s: show the diff and choose to overwrite or deselect",
			ErrEditedOnGitHub, strings.Join(ids, ", ")))
	}
	return strings.Join(parts, "; ")
}

func (e *ChangedOnGitHubError) Unwrap() error {
	if len(e.Unavailable) > 0 {
		return ErrDraftUnavailable
	}
	return ErrEditedOnGitHub
}

// Overwrites は、GitHub で直されていた項目のうち、開発者が上書きを選んだもの
// （ADR 0125）。キーは更新先の item ID、値はそのとき見せた内容の
// EditedItem.Version。
//
// **許すのは見せた内容を消すことだけ。** 見せたあとで GitHub がまた直されれば
// 版が合わず、もう一度止まる。
type Overwrites map[string]string

// CreationService は解釈結果から draft issue を作り、実行を記録する。
//
// 何を作るかは開発者が解釈結果を見て決める。この層は渡されたものを作るだけで、
// 自分で解釈し直したり、作る内容を選んだりしない（中核思想 3）。
//
// 作成先はコンストラクタでは受け取らない。ボードごとに違うので、Create の中で
// 読み込んだ board から取る（ADR 0014）。
type CreationService struct {
	boardGuard
	mappings   port.MappingRepository
	github     port.GitHubClient
	locks      *BoardLocks
	fieldNames ProjectFieldNames
	now        func() time.Time
	progress   *creationProgress
}

// CreationServiceOption は CreationService の設定を差し替える。
type CreationServiceOption func(*CreationService)

// WithFieldNames は種別・親のカスタムフィールド名を差し替える。
func WithFieldNames(kind, parent string) CreationServiceOption {
	return func(s *CreationService) {
		if kind != "" {
			s.fieldNames.Kind = kind
		}
		if parent != "" {
			s.fieldNames.Parent = parent
		}
	}
}

// WithCreationClock は時刻の取得方法を差し替える。
func WithCreationClock(f func() time.Time) CreationServiceOption {
	return func(s *CreationService) { s.now = f }
}

// NewCreationService は CreationService を作る。
//
// locks は BoardService と同じものを渡す（BoardLocks を参照）。
func NewCreationService(
	boards port.BoardRepository,
	mappings port.MappingRepository,
	github port.GitHubClient,
	locks *BoardLocks,
	opts ...CreationServiceOption,
) *CreationService {
	s := &CreationService{
		boardGuard: boardGuard{boards: boards},
		mappings:   mappings,
		github:     github,
		locks:      locks,
		fieldNames: ProjectFieldNames{}.withDefaults(),
		now:        time.Now,
		progress:   newCreationProgress(),
	}
	for _, opt := range opts {
		opt(s)
	}
	return s
}

// Create は解釈結果から draft issue を作り、run として記録する。
//
// 途中で失敗しても、作れたところまでを run に記録してから
// ErrCreationIncomplete を返す。GitHub 側に作られた draft issue は削除しないので、
// 記録しないと etoki から追跡できなくなる（ADR 0009）。
//
// baseRunID は解釈が前回ぶんとして読んだ run。nil は「一度も作っていなかった」。
// いまの最新の run と食い違えば何も作らずに ErrCreationConflict を返す（ADR 0122）。
//
// 書き換える項目が GitHub で直されていたか、draft issue でなくなっていたら、
// 何も書かずに *ChangedOnGitHubError を返す（ADR 0125、#434）。overwrites で上書きを選んだ項目は、
// そのとき見せた内容のままなら書き換える。
func (s *CreationService) Create(
	ctx context.Context, boardID, annotationID, contentHash string, baseRunID *int64,
	in domain.Interpretation, overwrites Overwrites,
) (*port.SyncRun, error) {
	// 作成先を読んでから run を記録するまで、このボードの作成先を動かさせない。
	// 途中で変えられると、作った先と記録が指す先がずれる（BoardLocks を参照）。
	release, err := s.locks.Acquire(ctx, boardID)
	if err != nil {
		return nil, err
	}
	defer release()

	// 確かめる → 書く → 記録する（#564）。**GitHub に書く前に、読めるものは全部
	// 読み、確かめ終える。** draft issue は消せないので（ADR 0009）、書いたあとで
	// 止まると作ったものが残る。確かめを足すなら prepareCreation の中に足す。
	c, err := s.prepareCreation(ctx, boardID, annotationID, contentHash, baseRunID, in, overwrites)
	if err != nil {
		return nil, err
	}

	// 記録するのは保存済みシーンのハッシュ。状態判定の基準と同じものを残さないと、
	// 次回の 3 状態判定が噛み合わない。
	run := port.SyncRun{
		BoardID:      boardID,
		AnnotationID: annotationID,
		ContentHash:  c.contentHash,
		CreatedAt:    s.now(),
	}

	// 待っている画面に見せる件数（ADR 0150）。書き込みの順番にも記録にも関わらない。
	wrote, finish := s.progress.start(boardID, annotationID, len(c.in.Items))
	defer finish() // 書いている途中で panic しても残さない。2 度呼んでもよい。

	items, createErr := s.applyItems(ctx, c, run.CreatedAt, wrote)
	// **記録の前に消す。** 記録しているあいだは、もう GitHub に書いていない。
	finish()
	return s.recordRun(ctx, run, items, createErr)
}

// checkedCreation は、書く前の確かめをすべて通った作成の入力（#564）。
//
// **作るのは prepareCreation だけ。** 書き込みの口（applyItems）はこれしか受け
// 取らないので、確かめを通らずに GitHub へ書く経路は型の上で作れない。同じ
// パッケージの中ではリテラルで組めてしまうので、組むのは prepareCreation に
// 限る（テストも Create を通す）。
type checkedCreation struct {
	projectID string
	// contentHash は照合を通った、保存済みシーンのいまのハッシュ。
	contentHash string
	in          domain.Interpretation
	fields      projectFields
	// parentTitles は parentItemId で指した GitHub の epic の、いまのタイトル
	// （ADR 0134）。
	parentTitles map[string]string
}

// prepareCreation は GitHub に書く前の確かめをすべて行い、書いてよい入力を返す。
//
// **順番に意味がある。** 入力だけで決まるもの（ハッシュ・最新の run・検査）を
// 先に、GitHub を読むもの（フィールド・書き換えの確かめ・親のタイトル）を後に
// 置く。親の照合は GitHub を読む前（ADR 0134）、書き換えの確かめは書き込みの
// すぐ手前（ADR 0125）。どれかで止まったら何も書かない。
func (s *CreationService) prepareCreation(
	ctx context.Context, boardID, annotationID, contentHash string, baseRunID *int64,
	in domain.Interpretation, overwrites Overwrites,
) (*checkedCreation, error) {
	// 作れるかどうかを最終的に決めるのは GitHub。ここで見るのはボードが在るか
	// だけで、リポジトリの権限は複製しない（ADR 0017）。
	acc, err := s.access(ctx, boardID)
	if err != nil {
		return nil, err
	}
	board := *acc

	// 作成先はボードが持つ。未選択なら止める。ここを通すと、置き場所の無い
	// draft issue を GitHub 側のエラーとして受け取ることになり、原因が
	// 設定不足だと分かりにくい。
	if !board.Target.Selected() {
		return nil, fmt.Errorf("%w: %s", ErrTargetNotSelected, boardID)
	}
	projectID := board.Target.ProjectID

	scene, err := domain.ParseScene([]byte(board.Scene))
	if err != nil {
		return nil, err
	}

	annotation, ok := findAnnotation(scene, annotationID)
	if !ok {
		return nil, fmt.Errorf("%w: %s", ErrAnnotationNotFound, annotationID)
	}
	// 解釈と同じ規則で見る。保存の検査を入れる前に保存されたシーンがありうる。
	if err := annotation.CheckMeta(); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}

	// 解釈時点と作成時点で保存済みシーンが変わっていたら作らない。作った
	// draft issue は削除できないので、古い解釈のまま作ると取り消せない（ADR 0010）。
	// 任意にすると API を直接叩く経路で素通りできるため、未指定も弾く。
	if contentHash == "" {
		return nil, fmt.Errorf("%w: contentHash is required", ErrInvalidInput)
	}
	currentHash := string(scene.AnnotationHash(annotation))
	if contentHash != currentHash {
		return nil, fmt.Errorf("%w: interpret again before creating draft issues", ErrContentHashMismatch)
	}

	// 解釈が読んだ前回ぶんのあとに作成が記録されていたら作らない（ADR 0122）。
	// 作成してもシーンは変わらないので、ハッシュの照合は同じ解釈からの 2 回目を
	// 通す。画面は作った項目を新規に送らない（ADR 0052）が、その作成の応答を
	// 受け取れなかった画面（別のタブ、届かなかった応答）は知らないまま押せる。
	//
	// **ロックの中で照合する。** run を書くのはこのロックの中だけなので、照合
	// してから記録するまでのあいだに別の作成は割り込まない。
	// **任意にしない。** 省略を「照合しない」に倒すと、API を直接叩く経路と古い
	// 画面で素通りする（contentHash と同じ理由）。省略は「一度も作っていない」。
	latest, err := s.mappings.FindLatestRun(ctx, boardID, annotationID)
	if err != nil {
		return nil, err
	}
	if !sameRun(latest, baseRunID) {
		return nil, fmt.Errorf("%w: interpret again before creating draft issues", ErrCreationConflict)
	}

	// リクエストで受け取った内容は信用せず、ここで検証し直す。フロントを
	// 経由しない呼び出しでも 2 階層の制約が守られる必要がある。
	if err := in.Validate(annotation.Granularity); err != nil {
		return nil, fmt.Errorf("%w: %w", ErrInvalidInput, err)
	}
	// 作るものが無い依頼は弾く。解釈では「作るものは無い」は答えになるが
	// （`Validate` は空を通す、ADR 0103）、作る依頼としては中身が無い。**GitHub に
	// 問い合わせる前に返す。** 入力だけで決まる 400 なので、GitHub の都合で
	// 別の失敗に化けさせない。
	if len(in.Items) == 0 {
		return nil, fmt.Errorf("%w: nothing to create", ErrInvalidInput)
	}

	// 更新先がこの注釈のものであることを確かめる。畳み込みが「いま GitHub に
	// 在らしめているもの」なので、そこに無い ID は更新してよい相手ではない
	// （ADR 0026）。
	known, err := s.mappings.ListItemsByAnnotation(ctx, boardID, annotationID)
	if err != nil {
		return nil, err
	}
	if err := checkPreviousItems(in, known); err != nil {
		return nil, err
	}
	// 親に指す epic も同じ畳み込みに照らす（ADR 0134）。**GitHub を読む前に
	// 置く。** 確かめる前に読むと、任意の node ID のタイトルを子の Parent に
	// 写せる。
	if err := checkParentItems(in, known); err != nil {
		return nil, err
	}

	fields, err := s.resolveFields(ctx, projectID)
	if err != nil {
		return nil, err
	}

	// 書き換える前に、GitHub で直されていないかを確かめる（ADR 0125）。**書き
	// 込みのすぐ手前に置く。** 比べてから書くまでの隙間は消せないので、せめて
	// 短くする。フィールドの確かめ（上）より後なのも同じ理由。
	if err := s.checkChangedOnGitHub(ctx, in, known, overwrites); err != nil {
		return nil, err
	}
	// 親に指す epic のいまのタイトルを読む（ADR 0134）。書き換えの確かめと
	// 同じく、書く前に読み終える。読めなければ何も書かない。
	parentTitles, err := s.readParentTitles(ctx, in)
	if err != nil {
		return nil, err
	}

	return &checkedCreation{
		projectID:    projectID,
		contentHash:  currentHash,
		in:           in,
		fields:       fields,
		parentTitles: parentTitles,
	}, nil
}

// recordRun は書き込みの結果を run として記録する。
//
// 途中で失敗しても、作れたところまでを記録してから createErr を返す（ADR 0009）。
func (s *CreationService) recordRun(
	ctx context.Context, run port.SyncRun, items []port.SyncItem, createErr error,
) (*port.SyncRun, error) {
	run.Items = items

	// GitHub に何も変えていないなら記録するものが無い。手を付けた 1 件は、結果が
	// 分からなくても items に入り（ADR 0056）、空の依頼は手前で弾いている。
	// ここに来るのは、最初の 1 件の手前でリクエストが切れていたとき（ADR 0051）と、
	// 最初の 1 件を GitHub が受理していないと言い切れるとき（ADR 0056 の追記、
	// #438）だけ。**新しい run を足さないので、状態は前からある run で決まった
	// まま**（初めての作成なら作成済みにならない）。同じ下書きから送り直せる。
	if len(items) == 0 {
		if createErr != nil {
			return nil, createErr
		}
		return nil, fmt.Errorf("%w: nothing to create", ErrInvalidInput)
	}

	// 途中で失敗したことを run に載せてから保存する。応答にしか出さないと、
	// 手掛かりが生きているのはその 1 回ぶんだけになり、あとから履歴を見た
	// 開発者には「作れた件数が少ない run」としか見えない（ADR 0043）。
	//
	// 文字列は応答に載せるものと同じにする。片方だけ包みを剥くと、同じ失敗が
	// 2 通りの見え方になる。
	if createErr != nil {
		run.Outcome = port.OutcomeIncomplete
		run.Error = createErr.Error()
	} else {
		run.Outcome = port.OutcomeComplete
	}

	// **記録はリクエストの ctx から切り離す。** GitHub に 1 件でも書けたら、
	// 接続が切れても記録だけは残す。同じ ctx を渡すと、タブを閉じた・
	// リロードしたという日常の操作で「作ったのに run が無い」に落ちる
	// （ADR 0051）。切り離すのは取り消しだけで、待つ長さには上限を置く。
	saveCtx, cancelSave := context.WithTimeout(context.WithoutCancel(ctx), saveRunTimeout)
	defer cancelSave()

	id, saveErr := s.mappings.SaveRun(saveCtx, run)
	if saveErr != nil {
		// 作成には成功したが記録できなかった。ここが一番まずい状態なので、
		// 作った item ID をエラーに載せて手で追えるようにする。
		return nil, fmt.Errorf("save run (created %s): %w", itemIDs(items), saveErr)
	}
	run.ID = id

	return &run, createErr
}

// checkPreviousItems は更新先がその注釈のものかを確かめる。
//
// 1 件でも見知らぬ ID があれば、何も作らず何も更新せずに止める。半分だけ
// 進めると、作成は取り消せないのに「どこまで進んだか」が分からなくなる。
func checkPreviousItems(in domain.Interpretation, known []port.SyncItem) error {
	allowed := make(map[string]struct{}, len(known))
	for _, it := range known {
		allowed[it.ItemID] = struct{}{}
	}

	for _, item := range in.Items {
		if item.PreviousItemID == nil {
			continue
		}
		if _, ok := allowed[*item.PreviousItemID]; !ok {
			return fmt.Errorf("%w: %s (%q): interpret again before creating",
				ErrPreviousItemUnknown, *item.PreviousItemID, item.Title)
		}
	}

	return nil
}

// checkParentItems は parentItemId がその注釈の epic を指しているかを確かめる
// （ADR 0134）。
//
// 外れていれば ErrPreviousItemUnknown。打ち手が同じ（解釈か選び直し）なので
// 分けない。kind は畳み込みに残る最後の確定した記録のもの。
func checkParentItems(in domain.Interpretation, known []port.SyncItem) error {
	epics := make(map[string]struct{}, len(known))
	for _, it := range known {
		if it.Kind == port.KindEpic {
			epics[it.ItemID] = struct{}{}
		}
	}

	for _, item := range in.Items {
		if item.ParentItemID == nil {
			continue
		}
		if _, ok := epics[*item.ParentItemID]; !ok {
			return fmt.Errorf("%w: parent %s of %q is not an epic of this annotation",
				ErrPreviousItemUnknown, *item.ParentItemID, item.Title)
		}
	}

	return nil
}

// readParentTitles は parentItemId で指した epic の、GitHub でいまのタイトルを
// 読む（ADR 0134）。返す表は item ID から タイトルを引く。
//
// **控え（sync_items の title）ではなく GitHub を読む。** epic は書き換えない
// ので、GitHub で直されていればそちらが子の Parent に入るべき値。**同じ親は
// 1 回だけ読む。** 子ごとに読むと、あいだに直されたとき同じ親の子どうしで
// Parent が割れる。
func (s *CreationService) readParentTitles(ctx context.Context, in domain.Interpretation) (map[string]string, error) {
	titles := make(map[string]string)
	for _, item := range in.Items {
		if item.ParentItemID == nil {
			continue
		}
		itemID := *item.ParentItemID
		if _, done := titles[itemID]; done {
			continue
		}

		current, err := s.github.ReadDraftIssue(ctx, itemID)
		switch {
		case errors.Is(err, port.ErrDraftConverted), errors.Is(err, port.ErrDraftGone):
			return nil, fmt.Errorf("%w: %s: %v", ErrParentUnavailable, itemID, err) //nolint:errorlint // 入れ子にしないため %v で文言だけ残す
		case errors.Is(err, port.ErrForbidden):
			return nil, fmt.Errorf("etoki: read parent epic %s: %w", itemID, err)
		case err != nil:
			return nil, fmt.Errorf("%w: parent %s: %v", ErrDraftUnreadable, itemID, err) //nolint:errorlint // 入れ子にしないため %v で文言だけ残す
		}
		titles[itemID] = current.Title
	}
	return titles, nil
}

// checkChangedOnGitHub は、書き換える draft issue が前回 etoki が書いたあとに
// GitHub で直されていないか、draft issue のまま在るかを確かめる（ADR 0125、#434）。
//
// **全件を比べてから返す。** 最初の 1 件で止めると、選び直して押すたびに次の
// 1 件で止まる。読むのは書き換える項目だけで、新しく作る項目のために GitHub を
// 読まない。
//
// 比べる相手は畳み込みの控え（`sync_items` の title / body、ADR 0023）。読んだ
// 内容は返すだけで保存しない。
func (s *CreationService) checkChangedOnGitHub(
	ctx context.Context, in domain.Interpretation, known []port.SyncItem, overwrites Overwrites,
) error {
	written := make(map[string]port.SyncItem, len(known))
	for _, it := range known {
		written[it.ItemID] = it
	}

	var (
		edited      []EditedItem
		unavailable []UnavailableItem
	)
	for _, item := range in.Items {
		if item.PreviousItemID == nil {
			continue
		}
		itemID := *item.PreviousItemID

		current, err := s.github.ReadDraftIssue(ctx, itemID)
		// draft issue でなくなっていた（#434）。読めなかったのとは分ける。どの
		// 項目を外すか新しく作るかを、項目ごとに選ばせる。
		if errors.Is(err, port.ErrDraftConverted) {
			unavailable = append(unavailable, UnavailableItem{ItemID: itemID, Reason: UnavailableConverted})
			continue
		}
		if errors.Is(err, port.ErrDraftGone) {
			unavailable = append(unavailable, UnavailableItem{ItemID: itemID, Reason: UnavailableDeleted})
			continue
		}
		if errors.Is(err, port.ErrForbidden) {
			// 作成先に触れない。打ち手は作成先の設定なので、フィールドの確かめと
			// 同じく port の sentinel のまま返す。
			return fmt.Errorf("etoki: read draft issue %s: %w", itemID, err)
		}
		if err != nil {
			// 中のエラーは文言だけ残す（%v）。port の sentinel（ErrForbidden など）を
			// 入れ子にすると、errors.go の表がどちらに写すかを並び順で決めることになる。
			return fmt.Errorf("%w: %s (%q): %v", ErrDraftUnreadable, itemID, item.Title, err) //nolint:errorlint // 入れ子にしないため %v で文言だけ残す
		}

		last := written[itemID]
		if sameDraft(current, port.DraftIssue{Title: last.Title, Body: last.Body}) {
			continue
		}
		version := draftVersion(current)
		if overwrites[itemID] == version {
			continue
		}
		edited = append(edited, EditedItem{
			ItemID: itemID, Title: current.Title, Body: current.Body, Version: version,
		})
	}

	if len(edited) > 0 || len(unavailable) > 0 {
		return &ChangedOnGitHubError{Edited: edited, Unavailable: unavailable}
	}
	return nil
}

// sameDraft は GitHub のいまの内容が、前回 etoki が書いた内容と同じかを返す。
//
// **揃えるのは改行コードだけ。** GitHub の画面で開いて保存し直すと改行が CRLF に
// なり、中身は変わっていない。行末の空白や Unicode の正規化は揃えない。人が
// 足した空白も直した内容で、上書きして消えることに変わりはない。
func sameDraft(a, b port.DraftIssue) bool {
	return normalizeNewlines(a.Title) == normalizeNewlines(b.Title) &&
		normalizeNewlines(a.Body) == normalizeNewlines(b.Body)
}

func normalizeNewlines(s string) string {
	return strings.ReplaceAll(s, "\r\n", "\n")
}

// draftVersion は GitHub のいまの内容を指す値を作る。上書きを選んだときに
// 送り返させ、見せた内容のままかを確かめる。
//
// **読んだまま（改行を揃えずに）作る。** 見せた内容と 1 文字でも違えば、別の
// 版として扱う。区切りに NUL を挟むのは、title と body の境目をずらした別の
// 内容が同じ値にならないようにするため。
func draftVersion(d port.DraftIssue) string {
	sum := sha256.Sum256([]byte(d.Title + "\x00" + d.Body))
	return hex.EncodeToString(sum[:])
}

// applyItems は確かめ終えた項目を、書く順に 1 件ずつ作る（または書き換える）。
//
// **受け取るのは確かめ終えた入力（checkedCreation）だけ**（#564）。その先の
// 書き込み（applyOne / writeDraftIssue / setFields）も同じ値を受け取り、作成先と
// フィールドを素の値で渡せる口を作らない（#593）。
//
// wrote は 1 件書き終えるごとに呼ぶ（ADR 0150）。失敗した 1 件では呼ばない。
func (s *CreationService) applyItems(
	ctx context.Context, c *checkedCreation, now time.Time, wrote func(),
) ([]port.SyncItem, error) {
	var created []port.SyncItem

	// 親のタイトルを引くための表。このリクエストで作る（書き換える）epic は
	// localID で、GitHub にある epic は item ID で引く（ADR 0134）。**表を分ける。**
	// 1 つにまとめると、localID と item ID が同じ文字列のときに取り違える。
	parents := parentTitles{byLocalID: make(map[string]string), byItemID: c.parentTitles}

	for _, item := range writeOrder(c.in.Items) {
		// リクエストが切れたら、次の 1 件には手を付けない（ADR 0051）。
		// GitHub クライアントも切れた ctx では失敗するはずだが、止めるかどうかを
		// 差し替え可能な実装（port.GitHubClient）任せにしない。
		if err := ctx.Err(); err != nil {
			return created, fmt.Errorf("%w: %w", ErrCreationIncomplete, err)
		}

		// **始めた 1 件は取り消しから切り離して最後まで待つ**（ADR 0051）。
		// 書き込みの途中で切ると、GitHub が受理したのに応答だけが失われ、
		// 作った ID が分からないまま記録できない。応答を失ったあとで Project の
		// 中から照合して回収する形は採らない。同じタイトルの item を当てにする
		// ことになり、確実に 1 件に決まらない。
		writeCtx, cancelWrite := context.WithTimeout(context.WithoutCancel(ctx), itemWriteTimeout)
		saved, err := s.applyOne(writeCtx, c, item, parents, now)
		cancelWrite()
		if err != nil {
			if recordsFailedWrite(saved, err) {
				created = append(created, saved)
			}
			return created, fmt.Errorf("%w: %w", ErrCreationIncomplete, err)
		}

		if item.Kind == domain.KindEpic {
			parents.byLocalID[item.LocalID] = item.Title
		}
		created = append(created, saved)
		wrote()
	}

	return created, nil
}

// writeOrder は項目を書く順に並べる。epic を先に、次に issue。同じ種別の中は
// 解釈の順のまま。
//
// 順序に意味がある。issue の親フィールドには epic のタイトルを入れるため、
// epic が確定していないと値を決められない。**epic のタイトルを書き換えたときも
// この順序が効く。** 先に epic を書き換えてから子の Parent を張り直すので、
// 同じ解釈に入っている子は新しいタイトルを指す。
func writeOrder(items []domain.InterpretedItem) []domain.InterpretedItem {
	ordered := make([]domain.InterpretedItem, 0, len(items))
	for _, kind := range []domain.ItemKind{domain.KindEpic, domain.KindIssue} {
		for _, item := range items {
			if item.Kind == kind {
				ordered = append(ordered, item)
			}
		}
	}
	return ordered
}

// recordsFailedWrite は、書き込みに失敗した 1 件を記録に載せるかを返す。
//
// **手を付けた 1 件は、結果が分からなくても記録する**（ADR 0056）。draft issue
// そのものは書けていてフィールド設定で失敗した、という並びもあれば、GitHub が
// 受理したのに応答だけを失った並びもある。捨てると GitHub 側は変わったのに履歴は
// 古いままになり、次の 3 状態判定が実物と食い違う（ADR 0009 / 0026）。**最初の
// 1 件でこれが起きると、捨てた場合は run ごと残らない。**
//
// **例外は、draft issue の書き込みを受理していないと言い切れるとき**（ADR 0056 の
// 追記、#438）。GitHub に何も無いので、記録すると「届いたか分からない」と出て
// 送り直せなくなる。理由は run の error に残る（ADR 0043）。言い切れるかは実装が
// `port.ErrNotAccepted` を名乗るかで決まり、名乗らなければ記録する側に倒れる。
// **書き込みのあとのフィールド設定で断られたものは記録する**（Confirmed が true）。
// draft issue はもう変わっている。
func recordsFailedWrite(saved port.SyncItem, err error) bool {
	return saved.Confirmed || !errors.Is(err, port.ErrNotAccepted)
}

// parentTitles は子の Parent に書く epic のタイトルを引く表。
type parentTitles struct {
	// byLocalID はこのリクエストで作った（書き換えた）epic。
	byLocalID map[string]string
	// byItemID は parentItemId で指した、GitHub にある epic（ADR 0134）。
	byItemID map[string]string
}

// of は item の親のタイトルを返す。親が無ければ ok は false で、err も nil。
func (p parentTitles) of(item domain.InterpretedItem) (title string, ok bool, err error) {
	switch {
	case item.ParentLocalID != nil:
		title, found := p.byLocalID[*item.ParentLocalID]
		if !found {
			// 検証を通っていれば起きない。起きたら親子が壊れるので止める。
			return "", false, fmt.Errorf("parent %q of %q was not created",
				*item.ParentLocalID, item.Title)
		}
		return title, true, nil
	case item.ParentItemID != nil:
		title, found := p.byItemID[*item.ParentItemID]
		if !found {
			// readParentTitles が読み終えていれば起きない。
			return "", false, fmt.Errorf("parent %s of %q was not read",
				*item.ParentItemID, item.Title)
		}
		return title, true, nil
	default:
		return "", false, nil
	}
}

// applyOne は draft issue を 1 件作るか書き換え、種別と親を設定し直す。
func (s *CreationService) applyOne(
	ctx context.Context,
	c *checkedCreation,
	item domain.InterpretedItem,
	parents parentTitles,
	now time.Time,
) (port.SyncItem, error) {
	// GitHub に送ったものをそのまま控える。逆方向同期を実装しない以上、
	// ここで取らなければ何を作ったのか二度と分からない（ADR 0023）。
	//
	// **書き込みの前に組み立てる。** 失敗しても、手を付けたこと自体は記録に
	// 載せる（ADR 0056）。GitHub が受理したあとで応答だけを失うと ItemID は
	// 空のままになるが、捨てるとその draft issue は etoki から二度と辿れない。
	saved := port.SyncItem{
		Kind:          toPortKind(item.Kind),
		Title:         item.Title,
		Body:          item.Body,
		LocalID:       item.LocalID,
		ParentLocalID: item.ParentLocalID,
		// **設定し終えていない側から始める**（ADR 0139）。途中のどこで返っても
		// not_set のまま記録され、最後まで通ったときだけ set に変える。
		// 届いたか分からない書き込みも、設定に進んでいないのでこちら。
		Fields:    port.FieldsNotSet,
		CreatedAt: now,
	}

	ref, action, err := s.writeDraftIssue(ctx, c, item)
	saved.ItemID = ref.ItemID
	saved.ItemDatabaseID = ref.DatabaseID
	saved.Action = action
	if err != nil {
		// **届いたかどうかを etoki はふつう知らない。** 応答が返らなかったのか、
		// GitHub が受理せずに返したのかは、たいていここからは区別できない。
		// **分からない側に倒す**（Confirmed は false のまま）。余分な記録は開発者が
		// run を見れば分かるが、記録の無い draft issue は GitHub を直接見るしか
		// ない（ADR 0009）。応答から受理していないと言い切れるときは、実装が
		// `port.ErrNotAccepted` を名乗り、applyItems が記録から外す
		// （recordsFailedWrite）。名乗り損ねた実装はこちら（記録する側）に落ちる。
		return saved, err
	}

	// ここから先は draft issue そのものがもう変わっている。あとのフィールド
	// 設定で失敗しても、書けたことは確かなので確定として記録する
	// （ADR 0009 / 0026）。
	saved.Confirmed = true

	if err := s.setFields(ctx, c, saved.ItemID, item, action, parents); err != nil {
		return saved, err
	}

	// **設定し終えた印を付けるのはここだけ**（ADR 0139）。フィールドの設定を
	// 足すなら setFields に足す。分岐ごとに印を付けると、片方に足し忘れたまま
	// set を記録する。
	saved.Fields = port.FieldsSet
	return saved, nil
}

// setFields は書いた draft issue に種別と親を設定し直す。
//
// **種別と親は更新でも張り直す。** 手直しで kind を変えられるし（ADR 0024）、
// 親の epic のタイトルが変われば子の Parent 値は古くなる。作成時と同じ経路を
// 通しておけば、片方だけ古いフィールドが残らない。
func (s *CreationService) setFields(
	ctx context.Context,
	c *checkedCreation,
	itemID string,
	item domain.InterpretedItem,
	action port.SyncAction,
	parents parentTitles,
) error {
	optionID := c.fields.epicOptionID
	if item.Kind == domain.KindIssue {
		optionID = c.fields.issueOptionID
	}
	if err := s.github.SetItemFieldValue(ctx, c.projectID, itemID,
		port.FieldValue{FieldID: c.fields.kindID, OptionID: &optionID}); err != nil {
		return fmt.Errorf("set kind on %q: %w", item.Title, err)
	}

	title, hasParent, err := parents.of(item)
	if err != nil {
		return err
	}
	if hasParent {
		// 親は epic のタイトルで指す。draft issue は native な親子関係を持てない
		// ため、Text フィールドによる手作りの外部キーになる（ADR 0006）。
		if err := s.github.SetItemFieldValue(ctx, c.projectID, itemID,
			port.FieldValue{FieldID: c.fields.parentID, Text: &title}); err != nil {
			return fmt.Errorf("set parent on %q: %w", item.Title, err)
		}
		return nil
	}

	// 子だったものが top-level（または epic）に変わったら、GitHub 側に
	// 残っている Parent 値を消す。放っておくと、親を外したはずの item が
	// 古い epic にぶら下がったままになる。**新規作成では消さない。**
	// 空のフィールドをわざわざ空で上書きする往復が増えるだけ。
	if action != port.ActionUpdated {
		return nil
	}
	empty := ""
	if err := s.github.SetItemFieldValue(ctx, c.projectID, itemID,
		port.FieldValue{FieldID: c.fields.parentID, Text: &empty}); err != nil {
		return fmt.Errorf("clear parent on %q: %w", item.Title, err)
	}
	return nil
}

// writeDraftIssue は draft issue を作るか書き換え、その item を指す手掛かりを返す。
//
// 分岐はここだけ。呼び出し側は「作った」か「書き換えた」かを Action で受け取る。
func (s *CreationService) writeDraftIssue(
	ctx context.Context, c *checkedCreation, item domain.InterpretedItem,
) (port.ProjectItemRef, port.SyncAction, error) {
	draft := port.DraftIssue{Title: item.Title, Body: item.Body}

	if item.PreviousItemID == nil {
		ref, err := s.github.CreateDraftIssue(ctx, c.projectID, draft)
		if err != nil {
			// **失敗しても Action は返す。** 何をしようとしたのかは分かって
			// いて、それが記録の読み手にとっての手掛かりになる（ADR 0056）。
			// ID のほうは本当に分からないので空のまま。
			return port.ProjectItemRef{}, port.ActionCreated, fmt.Errorf("create %q: %w", item.Title, err)
		}
		return ref, port.ActionCreated, nil
	}

	// 更新先が本当にこの注釈のものかは Create の入口で確かめてある。
	itemID := *item.PreviousItemID
	ref, err := s.github.UpdateDraftIssue(ctx, itemID, draft)
	if err != nil {
		// **更新では相手の ID が分かっている。** 分からないのは書き換えが届いた
		// かどうかだけなので、ID は載せる。畳み込み（ADR 0026）には入らないので、
		// これが最新の中身として読まれることはない。
		return port.ProjectItemRef{ItemID: itemID}, port.ActionUpdated,
			fmt.Errorf("update %q: %w", item.Title, err)
	}
	// 以後の操作に使う ID は、実装が返したものではなく更新先として確かめた
	// もの。実装が別の ID を返しても、畳み込み集合の外の item には触らない。
	ref.ItemID = itemID

	return ref, port.ActionUpdated, nil
}

// resolveFields は種別と親のフィールド ID を名前から解決する。
//
// 何が足りないかの判定は `matchProjectFields` に任せる。押す前の確認と同じ
// 判定を通すため（#292）。
func (s *CreationService) resolveFields(ctx context.Context, projectID string) (projectFields, error) {
	all, err := s.github.ListProjectFields(ctx, projectID)
	if err != nil {
		return projectFields{}, err
	}

	fields, missing := matchProjectFields(all, s.fieldNames)
	// 何が足りないかを名前つきで返す。画面は code から役割を言い、名前はこの
	// 本文として「詳細」に出る。名前が無いと GitHub 側で何を作ればよいか分からない。
	if len(missing) > 0 {
		return projectFields{}, fmt.Errorf("%w: %s",
			ErrProjectFieldMissing, describeMissingFields(missing, s.fieldNames))
	}

	return fields, nil
}

// toPortKind はドメインの種別を境界の DTO に詰め替える。
//
// domain と port は同じ値を別々に定義している。port は internal/ に依存
// できないため型を共有できない（ADR 0001）。片方だけ値を変えてもコンパイルは
// 通るので、対応はここ 1 箇所に閉じておく。
func toPortKind(k domain.ItemKind) port.ItemKind {
	switch k {
	case domain.KindEpic:
		return port.KindEpic
	case domain.KindIssue:
		return port.KindIssue
	default:
		return port.ItemKind(k)
	}
}

// itemIDs は作成済みの item ID を並べる。記録に失敗したときの手掛かり。
func itemIDs(items []port.SyncItem) string {
	ids := make([]string, len(items))
	for i, it := range items {
		ids[i] = it.ItemID
	}
	return strings.Join(ids, ", ")
}

// sameRun は、解釈が読んだ run（base）がいまの最新の run と同じかを返す。
// どちらも無ければ同じ。
func sameRun(latest *port.SyncRun, base *int64) bool {
	if latest == nil || base == nil {
		return latest == nil && base == nil
	}
	return latest.ID == *base
}
