package usecase_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/yusuke0610/etoki/internal/usecase"
)

// 作成を待つあいだに、何件めまで書いたかを読めること（ADR 0150、#613）。
//
// 読むのは書き込みの最中。**作成の排他を取って待つ形にすると、ここで固まる。**
func TestProgress_CountsFinishedItemsWhileCreating(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	svc := newCreationService(t, gh, &fakeMappings{})

	var seen, other []usecase.CreationProgress
	gh.afterCreate = func() {
		p, err := svc.Progress(t.Context(), "board-1", "annot-1")
		if err != nil {
			t.Errorf("Progress() = %v", err)
		}
		seen = append(seen, p)
		o, err := svc.Progress(t.Context(), "board-1", "annot-2")
		if err != nil {
			t.Errorf("Progress(別の注釈) = %v", err)
		}
		other = append(other, o)
	}

	if _, err := svc.Create(
		t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil,
	); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	// 書いている途中の 1 件は数えない（種別と親の設定がまだ残っている）。
	want := []usecase.CreationProgress{
		{Running: true, Done: 0, Total: 3},
		{Running: true, Done: 1, Total: 3},
		{Running: true, Done: 2, Total: 3},
	}
	if !slices.Equal(seen, want) {
		t.Errorf("進み具合 = %+v, want %+v", seen, want)
	}
	for _, o := range other {
		if o != (usecase.CreationProgress{}) {
			t.Errorf("別の注釈の進み具合 = %+v, want 走っていない", o)
		}
	}
}

// 終わった作成の数字を残さない。残すと、次に押した作成が前の件数から始まって見える。
func TestProgress_IsClearedWhenCreationEnds(t *testing.T) {
	t.Parallel()

	tests := map[string]*fakeGitHub{
		"書き終えた":   {fields: projectFields()},
		"途中で失敗した": {fields: projectFields(), failOnTitle: "返金導線の整理"},
	}
	for name, gh := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			svc := newCreationService(t, gh, &fakeMappings{})
			_, err := svc.Create(
				t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
			if failed := gh.failOnTitle != ""; failed != (err != nil) {
				t.Fatalf("Create() = %v", err)
			}

			got, err := svc.Progress(t.Context(), "board-1", "annot-1")
			if err != nil {
				t.Fatalf("Progress() = %v", err)
			}
			if got != (usecase.CreationProgress{}) {
				t.Errorf("進み具合 = %+v, want 走っていない", got)
			}
		})
	}
}

// 書き終えて記録しているあいだは、もう GitHub に書いていない。契約の `running` は
// 書いている最中だけ true。途中で止まったときの記録でも同じ。
func TestProgress_IsNotRunningWhileRecording(t *testing.T) {
	t.Parallel()

	tests := map[string]*fakeGitHub{
		"書き終えた":   {fields: projectFields()},
		"途中で失敗した": {fields: projectFields(), failOnTitle: "返金導線の整理"},
	}
	for name, gh := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			mappings := &fakeMappings{}
			svc := newCreationService(t, gh, mappings)
			recording := 0
			mappings.beforeSaveRun = func() {
				recording++
				got, err := svc.Progress(t.Context(), "board-1", "annot-1")
				if err != nil {
					t.Errorf("Progress() = %v", err)
				}
				if got != (usecase.CreationProgress{}) {
					t.Errorf("記録しているあいだの進み具合 = %+v, want 書いていない", got)
				}
			}

			_, err := svc.Create(
				t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
			if failed := gh.failOnTitle != ""; failed != (err != nil) {
				t.Fatalf("Create() = %v", err)
			}
			if recording != 1 {
				t.Errorf("記録した回数 = %d, want 1", recording)
			}
		})
	}
}

func TestProgress_UnknownBoard(t *testing.T) {
	t.Parallel()

	svc := usecase.NewCreationService(
		&fakeBoards{}, &fakeMappings{}, &fakeGitHub{}, usecase.NewBoardLocks())
	if _, err := svc.Progress(t.Context(), "board-x", "annot-1"); !errors.Is(err, usecase.ErrBoardNotFound) {
		t.Errorf("Progress() = %v, want ErrBoardNotFound", err)
	}
}
