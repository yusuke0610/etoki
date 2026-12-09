package usecase_test

import (
	"context"
	"errors"
	"testing"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// 一覧に載せる注釈の件数（#200）。**判定は注釈の状態の一覧（ListStates）と
// 同じ**で、保存済みシーンと最新の run から決める。

// 3 状態が混ざるシーン。**件数は状態ごとに変えてある**（未作成 1・作成済み 2・
// 変更あり 3）。同じ件数にすると、状態を取り違えて数えても同じ値になる。
const threeStatesScene = `{"type":"excalidraw","elements":[
	{"id":"a-new","type":"frame","name":"まだ作っていない","customData":{"etoki":{"granularity":""}}},
	{"id":"t1","type":"text","text":"ログイン","frameId":"a-new"},
	{"id":"a-done1","type":"frame","name":"作ったまま 1","customData":{"etoki":{"granularity":""}}},
	{"id":"t2","type":"text","text":"パスワード再設定","frameId":"a-done1"},
	{"id":"a-done2","type":"frame","name":"作ったまま 2","customData":{"etoki":{"granularity":""}}},
	{"id":"t3","type":"text","text":"ログアウト","frameId":"a-done2"},
	{"id":"a-edit1","type":"frame","name":"書き換えた 1","customData":{"etoki":{"granularity":""}}},
	{"id":"t4","type":"text","text":"セッション管理","frameId":"a-edit1"},
	{"id":"a-edit2","type":"frame","name":"書き換えた 2","customData":{"etoki":{"granularity":""}}},
	{"id":"t5","type":"text","text":"二要素認証","frameId":"a-edit2"},
	{"id":"a-edit3","type":"frame","name":"書き換えた 3","customData":{"etoki":{"granularity":""}}},
	{"id":"t6","type":"text","text":"監査ログ","frameId":"a-edit3"}]}`

// fakeBoardShelf は複数のボードを持つリポジトリ。一覧の件数だけに使う。
//
// **List はシーンを空で返す。** 実装と同じにしておかないと（`port` の
// `BoardRepository.List`）、一覧の返り値に入ったシーンをそのまま数える実装が
// 素通りする。そちらは全ボードのシーンを一度にメモリへ載せる形で、避けたい
// ものそのもの。
type fakeBoardShelf struct {
	fakeBoards
	// listed は List が返す並び。stored に無いボードも置ける（一覧を引いてから
	// 数えるまでのあいだに消えたボード）。
	listed []port.Board
	// stored は Find が引けるボード。
	stored map[string]port.Board
}

func (f *fakeBoardShelf) List(_ context.Context, actor string) ([]port.BoardAccess, error) {
	if actor != f.owner {
		return nil, nil
	}
	out := make([]port.BoardAccess, 0, len(f.listed))
	for _, b := range f.listed {
		b.Scene = ""
		out = append(out, port.BoardAccess{Board: b})
	}
	return out, nil
}

// Find は実装と同じく操作者も突き合わせる。
func (f *fakeBoardShelf) Find(_ context.Context, actor, id string) (*port.BoardAccess, error) {
	b, ok := f.stored[id]
	if !ok || actor != f.owner {
		return nil, nil
	}
	return &port.BoardAccess{Board: b}, nil
}

// shelf は listed の全部を Find でも引けるようにして並べる。
func shelf(boards ...port.Board) *fakeBoardShelf {
	stored := make(map[string]port.Board, len(boards))
	for _, b := range boards {
		stored[b.ID] = b
	}
	return &fakeBoardShelf{listed: boards, stored: stored}
}

func boardWithScene(id, scene string) port.Board {
	b := *newBoard(scene)
	b.ID = id
	return b
}

// annotationHash はシーンの中の注釈 1 つのいまのハッシュ。「作ったまま」を
// 作るには、run にこの値を持たせる。
func annotationHash(t *testing.T, scene, annotationID string) string {
	t.Helper()

	s, err := domain.ParseScene([]byte(scene))
	if err != nil {
		t.Fatalf("ParseScene: %v", err)
	}
	for _, a := range s.Annotations() {
		if a.ID == annotationID {
			return string(s.AnnotationHash(a))
		}
	}
	t.Fatalf("注釈 %s がシーンに無い", annotationID)
	return ""
}

func saveRun(t *testing.T, mappings *fakeMappings, boardID, annotationID, hash string) {
	t.Helper()

	if _, err := mappings.SaveRun(t.Context(), port.SyncRun{
		BoardID:      boardID,
		AnnotationID: annotationID,
		ContentHash:  hash,
		CreatedAt:    baseTime,
	}); err != nil {
		t.Fatalf("SaveRun: %v", err)
	}
}

func listBoards(t *testing.T, boards port.BoardRepository, mappings port.MappingRepository) []usecase.BoardListEntry {
	t.Helper()

	got, err := usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks()).
		List(t.Context())
	if err != nil {
		t.Fatalf("List() = %v", err)
	}
	return got
}

// 3 状態を数え分ける。件数を状態ごとに変えてあるので、取り違えて数えると
// どこかの欄がずれる。
//
// **別のボードの run を混ぜる。** board-2 には board-1 の「まだ作っていない」と
// 同じ注釈 ID・同じハッシュの run を置いてある。ボードで絞らずに引くと、
// 未作成が作成済みに数えられる。
//
// **キャンバスから消えた注釈の run も混ぜる。** 3 状態を持たない（ADR 0046）
// ので、数えると作成済みか変更ありが 1 件増える。
func TestList_CountsAnnotationStatesPerBoard(t *testing.T) {
	t.Parallel()

	boards := shelf(
		boardWithScene("board-1", threeStatesScene),
		boardWithScene("board-2", emptyScene),
	)
	mappings := &fakeMappings{}
	for _, id := range []string{"a-done1", "a-done2"} {
		saveRun(t, mappings, "board-1", id, annotationHash(t, threeStatesScene, id))
	}
	for _, id := range []string{"a-edit1", "a-edit2", "a-edit3"} {
		saveRun(t, mappings, "board-1", id, "書き換える前のハッシュ")
	}
	saveRun(t, mappings, "board-1", "a-gone", "消えた注釈のハッシュ")
	saveRun(t, mappings, "board-2", "a-new", annotationHash(t, threeStatesScene, "a-new"))

	got := listBoards(t, boards, mappings)

	if len(got) != 2 {
		t.Fatalf("件数 = %d, want 2", len(got))
	}
	want := map[string]usecase.AnnotationCounts{
		"board-1": {Uncreated: 1, Created: 2, Changed: 3},
		// 注釈の無いボードは 0 件で返す。null（読めなかった）と区別する。
		"board-2": {},
	}
	for _, e := range got {
		if e.Counts == nil {
			t.Errorf("%s: Counts = nil, want %+v", e.Board.ID, want[e.Board.ID])
			continue
		}
		if *e.Counts != want[e.Board.ID] {
			t.Errorf("%s: Counts = %+v, want %+v", e.Board.ID, *e.Counts, want[e.Board.ID])
		}
	}
}

// **並びは一覧のまま。** 更新時刻の降順で返る並び（ADR 0019）を、数えるために
// 引き直した順で崩さない。
func TestList_KeepsListOrder(t *testing.T) {
	t.Parallel()

	boards := shelf(
		boardWithScene("board-b", emptyScene),
		boardWithScene("board-a", emptyScene),
		boardWithScene("board-c", emptyScene),
	)

	got := listBoards(t, boards, &fakeMappings{})

	var ids []string
	for _, e := range got {
		ids = append(ids, e.Board.ID)
	}
	if len(ids) != 3 || ids[0] != "board-b" || ids[1] != "board-a" || ids[2] != "board-c" {
		t.Errorf("並び = %v, want [board-b board-a board-c]", ids)
	}
}

// **1 枚のシーンが読めなくても、一覧は返す。** 読めないボードだけ件数を nil に
// する。ここが切れると、壊れたシーンを 1 枚持つだけで、ほかのボードまで一覧から
// 開けなくなる。
//
// 諦めるのは件数だけ。**名前や作成先は一覧のまま出す。** 開けば、読めなかった
// ことはボードの画面が通知で出す。
func TestList_LeavesCountsNilWhenSceneIsUnreadable(t *testing.T) {
	t.Parallel()

	boards := shelf(
		boardWithScene("board-broken", "{"),
		boardWithScene("board-1", threeStatesScene),
	)

	got := listBoards(t, boards, &fakeMappings{})

	if len(got) != 2 {
		t.Fatalf("件数 = %d, want 2（読めないボードも一覧には残す）", len(got))
	}
	if got[0].Counts != nil {
		t.Errorf("board-broken: Counts = %+v, want nil", *got[0].Counts)
	}
	if got[0].Board.Name == "" {
		t.Error("board-broken: 名前が落ちている。一覧の中身は残す")
	}
	if got[1].Counts == nil || got[1].Counts.Uncreated != 6 {
		t.Errorf("board-1: Counts = %+v, want 未作成 6", got[1].Counts)
	}
}

// 一覧を引いてから数えるまでのあいだに消えた（か、メンバーから外れた）ボードは
// 一覧から落とす。**開けないボードを「読めなかった」として並べない。** 押しても
// not_found が返るだけになる。
func TestList_DropsBoardsGoneBeforeCounting(t *testing.T) {
	t.Parallel()

	boards := shelf(boardWithScene("board-1", emptyScene))
	boards.listed = append(boards.listed, boardWithScene("board-gone", emptyScene))

	got := listBoards(t, boards, &fakeMappings{})

	if len(got) != 1 || got[0].Board.ID != "board-1" {
		t.Errorf("一覧 = %+v, want board-1 だけ", got)
	}
}

// failingLatestRuns は最新の run を引くところで失敗する。
type failingLatestRuns struct {
	fakeMappings
	err error
}

func (f *failingLatestRuns) ListLatestRunsByBoard(context.Context, string) ([]port.SyncRun, error) {
	return nil, f.err
}

// **run を引けないのはシーンが壊れているのとは違う。** DB の失敗なので一覧ごと
// 失敗にする。件数を nil にして続けると、DB が落ちているのに「このボードの
// シーンが読めない」と見せることになる。
func TestList_FailsWhenRunsCannotBeRead(t *testing.T) {
	t.Parallel()

	boards := shelf(boardWithScene("board-1", threeStatesScene))
	boom := errors.New("database is locked")

	_, err := usecase.NewBoardService(boards, &failingLatestRuns{err: boom}, usecase.NewBoardLocks()).
		List(t.Context())
	if !errors.Is(err, boom) {
		t.Errorf("List() = %v, want %v", err, boom)
	}
}

// saveRunWith は結末と項目を持つ run を記録する。saveRun は結末を持たない
// （記録していなかった頃の run と同じ）ので、途中で止まった run や届いたか
// 分からない書き込みを置くときはこちらを使う。
func saveRunWith(t *testing.T, mappings *fakeMappings, run port.SyncRun) {
	t.Helper()

	run.CreatedAt = baseTime
	if _, err := mappings.SaveRun(t.Context(), run); err != nil {
		t.Fatalf("SaveRun: %v", err)
	}
}

// 届いたか分からない書き込みの件数を、ボードごとに一覧へ載せる（#442）。開かずに、
// GitHub を確かめるべきボードがあると分かるようにする。
//
// **数え方は削除の確認と同じ**（ADR 0042 の追記）。同じボードについて、カードと
// 削除の確認が違う数を出さないことまで見る。
//
//   - **キャンバスから消えた注釈のぶんも数える。** 確かめる手掛かりは消えた注釈の
//     記録にも残っている（ADR 0046 / 0056）。シーンに残る注釈だけで数えると 1 件減る。
//   - **あとで確定の記録が付いたものは数えない。** 解けた不確かさなので、数えると
//     1 件増える。
//   - **別のボードの書き込みは数えない。** board-2 にも同じ注釈 ID の書き込みを
//     置いてある。ボードで絞らずに数えると board-1 が 1 件増える。
func TestList_CountsUnconfirmedWritesPerBoard(t *testing.T) {
	t.Parallel()

	boards := shelf(
		boardWithScene("board-1", threeStatesScene),
		boardWithScene("board-2", emptyScene),
	)
	mappings := &fakeMappings{}
	// シーンに残っている注釈。確定した作成と、応答を失った作成。
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-1", AnnotationID: "a-done1",
		ContentHash: annotationHash(t, threeStatesScene, "a-done1"),
		Outcome:     port.OutcomeIncomplete, Error: "Post ...: EOF",
		Items: []port.SyncItem{
			{ItemID: "PVTI_1", LocalID: "e1", Action: port.ActionCreated, Confirmed: true},
			{LocalID: "i1", Action: port.ActionCreated},
		},
	})
	// キャンバスから消えた注釈。応答を失った作成だけが残っている。
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-1", AnnotationID: "a-gone", ContentHash: "消えた注釈のハッシュ",
		Outcome: port.OutcomeIncomplete, Error: "Post ...: EOF",
		Items: []port.SyncItem{{LocalID: "e1", Action: port.ActionCreated}},
	})
	// 確定させられなかった更新のあとに、同じ item へ書けた。解けている。
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-1", AnnotationID: "a-done2", ContentHash: "前のハッシュ",
		Outcome: port.OutcomeIncomplete, Error: "Post ...: EOF",
		Items: []port.SyncItem{{ItemID: "PVTI_2", LocalID: "e1", Action: port.ActionUpdated}},
	})
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-1", AnnotationID: "a-done2",
		ContentHash: annotationHash(t, threeStatesScene, "a-done2"),
		Outcome:     port.OutcomeComplete,
		Items: []port.SyncItem{
			{ItemID: "PVTI_2", LocalID: "e1", Action: port.ActionUpdated, Confirmed: true},
		},
	})
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-2", AnnotationID: "a-done1", ContentHash: "別のボード",
		Outcome: port.OutcomeIncomplete, Error: "Post ...: EOF",
		Items: []port.SyncItem{{LocalID: "e1", Action: port.ActionCreated}},
	})

	got := listBoards(t, boards, mappings)

	if len(got) != 2 {
		t.Fatalf("件数 = %d, want 2", len(got))
	}
	want := map[string]int{"board-1": 2, "board-2": 1}
	svc := usecase.NewBoardService(boards, mappings, usecase.NewBoardLocks())
	for _, e := range got {
		id := e.Board.ID
		if e.UnconfirmedWriteCount != want[id] {
			t.Errorf("%s: UnconfirmedWriteCount = %d, want %d", id, e.UnconfirmedWriteCount, want[id])
		}
		d, err := svc.Deletion(t.Context(), id)
		if err != nil {
			t.Fatalf("Deletion(%s) = %v", id, err)
		}
		if d.UnconfirmedWriteCount != e.UnconfirmedWriteCount {
			t.Errorf("%s: 一覧 = %d, 削除の確認 = %d。同じボードについて 2 つの数を出している",
				id, e.UnconfirmedWriteCount, d.UnconfirmedWriteCount)
		}
	}
}

// **シーンが読めなくても、届いたか分からない書き込みは数える。** 出どころは
// sync_items でシーンに依らない。3 状態の件数と一緒に諦めると、確かめるべき
// 書き込みがあるボードで知らせが消える。
func TestList_CountsUnconfirmedWritesEvenWhenSceneIsUnreadable(t *testing.T) {
	t.Parallel()

	boards := shelf(boardWithScene("board-broken", "{"))
	mappings := &fakeMappings{}
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-broken", AnnotationID: "a-1", ContentHash: "ハッシュ",
		Outcome: port.OutcomeIncomplete, Error: "Post ...: EOF",
		Items: []port.SyncItem{
			{LocalID: "e1", Action: port.ActionCreated},
			{LocalID: "i1", Action: port.ActionCreated},
		},
	})

	got := listBoards(t, boards, mappings)

	if len(got) != 1 {
		t.Fatalf("件数 = %d, want 1", len(got))
	}
	if got[0].Counts != nil {
		t.Errorf("Counts = %+v, want nil（シーンは読めない）", *got[0].Counts)
	}
	if got[0].UnconfirmedWriteCount != 2 {
		t.Errorf("UnconfirmedWriteCount = %d, want 2", got[0].UnconfirmedWriteCount)
	}
}

// 前回の実行が途中で失敗した注釈を数える（#442）。届いたか分からない書き込みが
// 0 件でも途中で止まった実行はある（draft issue は作れたが種別の設定で失敗した、
// 項目のあいだで接続が切れた）ので、未確定の件数だけでは拾えない。
//
// **注釈の状態の一覧（`AnnotationStatus.lastRunOutcome`）と同じ判定にする。**
// 見るのはシーンに残っている注釈の最新の run の結末だけ。
//
//   - **3 状態とは別の軸で、作成済み・変更ありの内数。** a-done1 は作成済み、
//     a-edit1 は変更ありで、どちらも途中で止まっている。
//   - **前の run が途中で止まっていても、最新の run が最後まで進んでいれば
//     数えない**（a-done2）。最新を見ずに数えると 1 件増える。
//   - **記録していなかった頃の run（結末が無い）は数えない**（a-edit2）。
//     成功とも失敗とも言えない（ADR 0043）。
//   - **キャンバスから消えた注釈は数えない**（a-gone）。3 状態の件数と同じ範囲。
//   - **別のボードの run は数えない。** board-2 の a-new は途中で止まっている。
func TestList_CountsIncompleteRuns(t *testing.T) {
	t.Parallel()

	boards := shelf(
		boardWithScene("board-1", threeStatesScene),
		boardWithScene("board-2", emptyScene),
	)
	mappings := &fakeMappings{}
	incomplete := func(boardID, annotationID, hash string) {
		saveRunWith(t, mappings, port.SyncRun{
			BoardID: boardID, AnnotationID: annotationID, ContentHash: hash,
			Outcome: port.OutcomeIncomplete, Error: "set kind: boom",
			Items: []port.SyncItem{{
				ItemID: "PVTI_" + annotationID, LocalID: "e1",
				Action: port.ActionCreated, Confirmed: true,
			}},
		})
	}
	incomplete("board-1", "a-done1", annotationHash(t, threeStatesScene, "a-done1"))
	incomplete("board-1", "a-edit1", "書き換える前のハッシュ")
	incomplete("board-1", "a-done2", "前のハッシュ")
	saveRunWith(t, mappings, port.SyncRun{
		BoardID: "board-1", AnnotationID: "a-done2",
		ContentHash: annotationHash(t, threeStatesScene, "a-done2"),
		Outcome:     port.OutcomeComplete,
	})
	saveRun(t, mappings, "board-1", "a-edit2", "書き換える前のハッシュ")
	saveRun(t, mappings, "board-1", "a-edit3", "書き換える前のハッシュ")
	incomplete("board-1", "a-gone", "消えた注釈のハッシュ")
	incomplete("board-2", "a-new", annotationHash(t, threeStatesScene, "a-new"))

	got := listBoards(t, boards, mappings)

	if len(got) != 2 {
		t.Fatalf("件数 = %d, want 2", len(got))
	}
	want := map[string]usecase.AnnotationCounts{
		"board-1": {Uncreated: 1, Created: 2, Changed: 3, Incomplete: 2},
		// 注釈の無いボードでは、途中で止まった run があっても 0 件。
		"board-2": {},
	}
	for _, e := range got {
		if e.Counts == nil {
			t.Errorf("%s: Counts = nil, want %+v", e.Board.ID, want[e.Board.ID])
			continue
		}
		if *e.Counts != want[e.Board.ID] {
			t.Errorf("%s: Counts = %+v, want %+v", e.Board.ID, *e.Counts, want[e.Board.ID])
		}
	}
}

// failingUnconfirmed は届いたか分からない書き込みを引くところで失敗する。
type failingUnconfirmed struct {
	fakeMappings
	err error
}

func (f *failingUnconfirmed) ListUnconfirmedItemsByBoard(
	context.Context, string,
) (map[string][]port.SyncItem, error) {
	return nil, f.err
}

// **届いたか分からない書き込みを引けないのも DB の失敗。** 一覧ごと失敗にする。
// 0 件として続けると、確かめるべき書き込みがあるボードを「何も無い」と見せる。
func TestList_FailsWhenUnconfirmedWritesCannotBeRead(t *testing.T) {
	t.Parallel()

	boards := shelf(boardWithScene("board-1", threeStatesScene))
	boom := errors.New("database is locked")

	_, err := usecase.NewBoardService(boards, &failingUnconfirmed{err: boom}, usecase.NewBoardLocks()).
		List(t.Context())
	if !errors.Is(err, boom) {
		t.Errorf("List() = %v, want %v", err, boom)
	}
}
