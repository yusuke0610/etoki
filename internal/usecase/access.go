package usecase

import (
	"context"
	"errors"
	"fmt"

	"github.com/yusuke0610/etoki/port"
)

// ErrBoardNotFound は対象のボードが存在しないことを表す。
var ErrBoardNotFound = errors.New("etoki: board not found")

// boardGuard はボードを引き当て、無ければ ErrBoardNotFound にする。
//
// ボードに触るユースケースはすべてこれを埋め込み、**`boards.Find` を直に
// 呼ばない。** 判定を 1 箇所に閉じておかないと、足した操作だけ引き当てられ
// なかったボードを「無い」と返し損ねる、という取りこぼしが起きる。
//
// **操作者では絞らない**（ADR 0124）。ログインを通った 1 人が全部のボードを見る。
type boardGuard struct {
	boards port.BoardRepository
}

// access はボードを引き当てて返す。無ければ ErrBoardNotFound。
func (g boardGuard) access(ctx context.Context, boardID string) (*port.Board, error) {
	a, err := g.boards.Find(ctx, boardID)
	if err != nil {
		return nil, err
	}
	return found(a, boardID)
}

// accessWithFiles は access と同じ判定のうえで、ボードを画像ごと返す。
//
// 画像まで要るのはボードを開くときだけ（ADR 0074）。**判定は access と同じ
// found を通す。** 口が 2 つになっても、判定は 1 つのまま保つ。
func (g boardGuard) accessWithFiles(
	ctx context.Context, boardID string,
) (*port.Board, []port.BoardFile, error) {
	a, files, err := g.boards.FindWithFiles(ctx, boardID)
	if err != nil {
		return nil, nil, err
	}
	if a, err = found(a, boardID); err != nil {
		return nil, nil, err
	}
	return a, files, nil
}

// found は引き当てられたかを確かめる。引き当てられなければ ErrBoardNotFound。
func found(a *port.Board, boardID string) (*port.Board, error) {
	if a == nil {
		return nil, fmt.Errorf("%w: %s", ErrBoardNotFound, boardID)
	}
	return a, nil
}
