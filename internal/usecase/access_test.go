package usecase_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/yusuke0610/etoki/internal/usecase"
)

// ボードに触る操作を 1 つの表に並べ、在るボードなら通り、引き当てられなければ
// 「無い」で返ることを固定する。操作者では絞らない（ADR 0124）。
//
// **落ちる側を書く。** 判定は boardGuard に閉じているので、操作を足したときに
// 判定を通さないまま引き当てる取りこぼしは、ここに行が増えないことではなく、
// 無いボードに ErrBoardNotFound が返らないことで現れる。
func TestBoardGuard(t *testing.T) {
	t.Parallel()

	// call は 1 つの操作。ボードの有無だけを変えて同じものを呼ぶ。
	type call struct {
		name string
		do   func(ctx context.Context, boards *fakeBoards) error
	}

	calls := []call{
		{"閲覧", func(ctx context.Context, boards *fakeBoards) error {
			_, err := newBoardService(boards).Find(ctx, "board-1")
			return err
		}},
		// 開く口は Find とは別の引き当て（FindWithFiles）を通る（ADR 0074）。
		// 判定を写し損ねると、画像だけ他人に読ませることになる。
		{"開く", func(ctx context.Context, boards *fakeBoards) error {
			_, err := newBoardService(boards).Open(ctx, "board-1")
			return err
		}},
		{"注釈の状態", func(ctx context.Context, boards *fakeBoards) error {
			_, _, err := usecase.NewAnnotationService(boards, &fakeMappings{}).
				ListStates(ctx, "board-1")
			return err
		}},
		{"実行履歴", func(ctx context.Context, boards *fakeBoards) error {
			_, err := usecase.NewAnnotationService(boards, &fakeMappings{}).
				ListRuns(ctx, "board-1", "annot-1")
			return err
		}},
		{"改名", func(ctx context.Context, boards *fakeBoards) error {
			return newBoardService(boards).Rename(ctx, "board-1", "新しい名前")
		}},
		{"背景の書き換え", func(ctx context.Context, boards *fakeBoards) error {
			return newBoardService(boards).SetPremise(ctx, "board-1", "", "Go と React")
		}},
		{"シーン保存", func(ctx context.Context, boards *fakeBoards) error {
			_, err := newBoardService(boards).SaveScene(ctx, "board-1", emptyScene, nil, baseTime)
			return err
		}},
		{"解釈", func(ctx context.Context, boards *fakeBoards) error {
			llm := &fakeLLM{responses: []string{validLLMOutput}}
			// 判定は始める時点で済む（jobTable.start の prepare）。走らせたあとの
			// ジョブは LLM しか触らないので、待たずに返してよい。
			_, err := usecase.NewInterpretationJobs(usecase.NewInterpretationService(
				boards, &fakeMappings{}, llm, newLimiter())).
				Start(ctx, "board-1", "annot-1", nil)
			return err
		}},
		{"図のドラフト", func(ctx context.Context, boards *fakeBoards) error {
			llm := &fakeLLM{responses: []string{validMermaid}}
			_, err := usecase.NewDiagramJobs(usecase.NewDiagramService(boards, llm, newLimiter())).
				Start(ctx, "board-1", req("段取り"))
			return err
		}},
		{"作成", func(ctx context.Context, boards *fakeBoards) error {
			gh := &fakeGitHub{fields: projectFields()}
			_, err := usecase.NewCreationService(boards, &fakeMappings{}, gh,
				usecase.NewBoardLocks()).
				Create(ctx, "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
			return err
		}},
		// 未確定の書き込みを確かめる口（ADR 0126）。GitHub を引かない「無かった」で
		// 通す。判定は GitHub に触る前に済む。
		{"未確定の確かめ", func(ctx context.Context, boards *fakeBoards) error {
			mappings := &fakeMappings{}
			ids := seedUnconfirmed(t, mappings)
			err := usecase.NewCreationService(boards, mappings, &fakeGitHub{}, usecase.NewBoardLocks()).
				ResolveUnconfirmed(ctx, "board-1", "annot-1", ids["c1"],
					usecase.UnconfirmedAnswer{Resolution: usecase.ResolutionAbsent})
			// 書き込みはボードではなく記録に入るので、boards.writes では見えない。
			// 弾いたなら記録に書いていないこと、通したなら書いたことをここで見る
			// （sentinel を包まずに返し、外の判定を落とす）。
			_, written := mappings.resolvedAt[ids["c1"]]
			switch {
			case err != nil && written:
				return fmt.Errorf("弾いたのに確かめた結果を書いている（%v）", err) //nolint:errorlint // sentinel を包むと外の判定が通ってしまう
			case err == nil && !written:
				return errors.New("通したのに確かめた結果を書いていない")
			}
			return err
		}},
		{"作成先の変更", func(ctx context.Context, boards *fakeBoards) error {
			return newBoardService(boards).SetTarget(ctx, "board-1", newTarget())
		}},
		{"削除", func(ctx context.Context, boards *fakeBoards) error {
			return newBoardService(boards).Delete(ctx, "board-1")
		}},
		{"削除で失われるもの", func(ctx context.Context, boards *fakeBoards) error {
			_, err := newBoardService(boards).Deletion(ctx, "board-1")
			return err
		}},
	}

	for _, c := range calls {
		// 引き当てられたボードなら、どの操作も通す。操作者では絞らない（ADR 0124）。
		t.Run(c.name+"/在るボード", func(t *testing.T) {
			t.Parallel()

			boards := &fakeBoards{board: newBoard(interpretScene)}
			if err := c.do(t.Context(), boards); err != nil {
				t.Fatalf("%s = %v, want 通る", c.name, err)
			}
		})

		// 引き当てられなければ ErrBoardNotFound で返し、何も書かない。
		t.Run(c.name+"/無いボード", func(t *testing.T) {
			t.Parallel()

			missing := newBoard(interpretScene)
			missing.ID = "another-board"
			boards := &fakeBoards{board: missing}
			err := c.do(t.Context(), boards)

			if !errors.Is(err, usecase.ErrBoardNotFound) {
				t.Fatalf("%s = %v, want ErrBoardNotFound", c.name, err)
			}
			if boards.writes != 0 {
				t.Errorf("弾いたのに書き込んでいる: writes = %d", boards.writes)
			}
		})
	}
}

// emptyScene は保存できる最小のシーン。ユースケース側の定数は非公開なので、
// テストからは同じ内容をここに置く。
const emptyScene = `{"type":"excalidraw","version":2,"source":"etoki","elements":[],"appState":{}}`

func newBoardService(boards *fakeBoards) *usecase.BoardService {
	return usecase.NewBoardService(boards, &fakeMappings{}, usecase.NewBoardLocks())
}
