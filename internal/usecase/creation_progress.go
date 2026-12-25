package usecase

import (
	"context"
	"sync"
)

// CreationProgress は走っている作成が、いま何件めまで GitHub に書いたか（ADR 0150）。
type CreationProgress struct {
	// Running は GitHub に書いている最中か。書く前の確かめと、書き終えて記録して
	// いるあいだは false。
	Running bool
	// Done は書き終えた件数。書いている途中の 1 件は数えない。
	Done int
	// Total はこの作成で書く件数。
	Total int
}

// creationProgress は走っている作成の進み具合を持つ。
//
// **覚えるのはメモリだけで、記録（run）とは別物。** 何が作られたかの正本は run
// （ADR 0009）で、ここは待っている画面に見せる数だけを持つ。プロセスが終われば
// 消えるが、作成そのものも同じプロセスの中で走る。
//
// ボードごとに 1 つで足りる。作成は同じボードの中で並走しない（BoardLocks）。
type creationProgress struct {
	mu      sync.Mutex
	byBoard map[string]annotationProgress
}

type annotationProgress struct {
	annotationID string
	done, total  int
}

func newCreationProgress() *creationProgress {
	return &creationProgress{byBoard: make(map[string]annotationProgress)}
}

// start は書き始めを記録し、1 件書くごとに呼ぶ関数と、終わったら呼ぶ関数を返す。
func (p *creationProgress) start(boardID, annotationID string, total int) (wrote, finish func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.byBoard[boardID] = annotationProgress{annotationID: annotationID, total: total}

	return func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			a := p.byBoard[boardID]
			a.done++
			p.byBoard[boardID] = a
		}, func() {
			p.mu.Lock()
			defer p.mu.Unlock()
			delete(p.byBoard, boardID)
		}
}

func (p *creationProgress) of(boardID, annotationID string) CreationProgress {
	p.mu.Lock()
	defer p.mu.Unlock()

	a, ok := p.byBoard[boardID]
	if !ok || a.annotationID != annotationID {
		return CreationProgress{}
	}
	return CreationProgress{Running: true, Done: a.done, Total: a.total}
}

// Progress は、その注釈で走っている作成の進み具合を返す。走っていなければゼロ値。
//
// **作成の排他（BoardLocks）は取らない。** 取ると、作成が終わるまで返らない。
// GitHub も読まない。
func (s *CreationService) Progress(
	ctx context.Context, boardID, annotationID string,
) (CreationProgress, error) {
	if _, err := s.access(ctx, boardID); err != nil {
		return CreationProgress{}, err
	}
	return s.progress.of(boardID, annotationID), nil
}
