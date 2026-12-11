package usecase_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// ---------------------------------------------------------------------------
// GitHub で直された draft issue を、確かめずに上書きしない（ADR 0125）
// ---------------------------------------------------------------------------

// seedEdited は前回 etoki が書いた epic と issue を積み、issue だけ GitHub で
// 直された並びを作る。
func seedEdited(t *testing.T) (*fakeGitHub, *fakeMappings) {
	t.Helper()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	epic := savedItem("PVTI_epic", "e1", port.KindEpic, "決済フローの見直し")
	epic.Body = "全体の方針"
	issue := savedItem("PVTI_issue", "i1", port.KindIssue, "Stripe SDK の更新")
	issue.Body = "SDK を上げる"
	seedRun(t, gh, mappings, epic, issue)

	gh.putDraft("PVTI_issue", port.DraftIssue{
		Title: "Stripe SDK の更新", Body: "SDK を上げる\n\n受け入れ条件: 決済が通る",
	})
	return gh, mappings
}

// updateBoth は epic と issue をどちらも書き換え、新しい issue を 1 件足す依頼。
func updateBoth() domain.Interpretation {
	epic, issue, parent := "PVTI_epic", "PVTI_issue", "e1"
	return domain.Interpretation{
		Summary: "文言を直した",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "決済フローの作り直し", Body: "方針", PreviousItemID: &epic},
			{
				LocalID: "i1", Kind: domain.KindIssue, Title: "Stripe SDK の更新", Body: "SDK を最新にする",
				ParentLocalID: &parent, PreviousItemID: &issue,
			},
			{LocalID: "i2", Kind: domain.KindIssue, Title: "返金導線の整理"},
		},
	}
}

// editedItems は ErrEditedOnGitHub に添えられた項目を取り出す。
func editedItems(t *testing.T, err error) []usecase.EditedItem {
	t.Helper()

	if !errors.Is(err, usecase.ErrEditedOnGitHub) {
		t.Fatalf("Create() = %v, want ErrEditedOnGitHub", err)
	}
	return changedOnGitHub(t, err).Edited
}

// changedOnGitHub は書く前に GitHub を読んで止めた理由を取り出す。
func changedOnGitHub(t *testing.T, err error) *usecase.ChangedOnGitHubError {
	t.Helper()

	var changed *usecase.ChangedOnGitHubError
	if !errors.As(err, &changed) {
		t.Fatalf("Create() = %T (%v), want *ChangedOnGitHubError", err, err)
	}
	return changed
}

// 1 件でも直されていたら、何も作らず何も書かずに止め、直された項目の GitHub の
// いまの内容を返す。作れたぶんだけ作ると、止まったあとで選び直すときに作った
// 項目が重複する。
func TestCreate_StopsBeforeWritingWhenEditedOnGitHub(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	items := editedItems(t, err)

	if run != nil {
		t.Errorf("run = %+v, want nil（何も書いていない）", run)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
	if len(mappings.runs) != 1 {
		t.Errorf("run の数 = %d, want 1（積んだ前回ぶんだけ）", len(mappings.runs))
	}

	// 直されていない epic は返さない。返すと、直していないものまで「GitHub で
	// 直されています」と見せる。
	if len(items) != 1 {
		t.Fatalf("items = %+v, want 直された issue の 1 件", items)
	}
	got := items[0]
	if got.ItemID != "PVTI_issue" {
		t.Errorf("ItemID = %q, want PVTI_issue", got.ItemID)
	}
	if got.Title != "Stripe SDK の更新" || got.Body != "SDK を上げる\n\n受け入れ条件: 決済が通る" {
		t.Errorf("GitHub のいまの内容 = %q / %q", got.Title, got.Body)
	}
	if got.Version == "" {
		t.Error("Version が空。上書きを選ぶときに送り返す値が無い")
	}
}

// 比べるのは全件。最初に違った 1 件で止めると、選び直して押すたびに次の 1 件で
// 止まる。
func TestCreate_ReportsEveryEditedItem(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	gh.putDraft("PVTI_epic", port.DraftIssue{Title: "決済フローの見直し（GitHub で直した）", Body: "全体の方針"})
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	items := editedItems(t, err)

	var ids []string
	for _, it := range items {
		ids = append(ids, it.ItemID)
	}
	slices.Sort(ids)
	if !slices.Equal(ids, []string{"PVTI_epic", "PVTI_issue"}) {
		t.Errorf("直された項目 = %v, want 両方", ids)
	}
}

// 上書きを選んだ項目は、そのとき見せた内容のままなら書き換える。
func TestCreate_OverwritesWhatTheDeveloperSaw(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	seen := editedItems(t, err)[0]

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(),
		usecase.Overwrites{seen.ItemID: seen.Version})
	if err != nil {
		t.Fatalf("Create(上書きを選んで) = %v", err)
	}
	if len(run.Items) != 3 {
		t.Fatalf("len(items) = %d, want 3", len(run.Items))
	}
	if got := gh.drafts["PVTI_issue"]; got.Body != "SDK を最新にする" {
		t.Errorf("GitHub の本文 = %q, want 送った内容で上書き", got.Body)
	}
}

// 見せたあとで GitHub がまた直されたら、上書きを選んでいても止める。許したのは
// 見せた内容を消すことで、見ていない内容を消すことではない。
func TestCreate_StopsAgainWhenEditedAfterItWasShown(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	seen := editedItems(t, err)[0]

	gh.putDraft("PVTI_issue", port.DraftIssue{Title: "Stripe SDK の更新", Body: "さらに直した"})

	_, err = svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(),
		usecase.Overwrites{seen.ItemID: seen.Version})
	items := editedItems(t, err)
	if len(items) != 1 || items[0].Body != "さらに直した" {
		t.Fatalf("items = %+v, want いまの内容で止まる", items)
	}
	if items[0].Version == seen.Version {
		t.Error("中身が変わったのに Version が同じ。古い上書きの選択が通ってしまう")
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
}

// 見せたあとでタイトルだけが直されても、同じく止める。版は本文だけから作って
// いないことを見る。本文が同じでもタイトルが違えば、見せていない内容である。
func TestCreate_StopsAgainWhenOnlyTheTitleChangedAfterItWasShown(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	seen := editedItems(t, err)[0]
	runs := len(mappings.runs)

	gh.putDraft("PVTI_issue", port.DraftIssue{Title: "Stripe SDK の更新（また直した）", Body: seen.Body})

	_, err = svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(),
		usecase.Overwrites{seen.ItemID: seen.Version})
	items := editedItems(t, err)
	if len(items) != 1 || items[0].Title != "Stripe SDK の更新（また直した）" {
		t.Fatalf("items = %+v, want いまのタイトルで止まる", items)
	}
	if items[0].Version == seen.Version {
		t.Error("タイトルが変わったのに Version が同じ。見せていない内容を上書きする")
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
	if len(mappings.runs) != runs {
		t.Errorf("run の数 = %d, want %d（止めた回は記録しない）", len(mappings.runs), runs)
	}
}

// 上書きの選択は、選んだ項目にだけ効く。別の項目の版を送っても通らない。
func TestCreate_OverwriteAppliesOnlyToTheChosenItem(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	gh.putDraft("PVTI_epic", port.DraftIssue{Title: "決済フローの見直し（GitHub で直した）", Body: "全体の方針"})
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	var issueVersion string
	for _, it := range editedItems(t, err) {
		if it.ItemID == "PVTI_issue" {
			issueVersion = it.Version
		}
	}

	// issue の上書きだけを選び、epic の欄にも同じ値を入れてみる。
	_, err = svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(),
		usecase.Overwrites{"PVTI_issue": issueVersion, "PVTI_epic": issueVersion})
	items := editedItems(t, err)
	if len(items) != 1 || items[0].ItemID != "PVTI_epic" {
		t.Fatalf("items = %+v, want epic だけで止まる", items)
	}
}

// 何と比べるか。比べる相手は前回 etoki が書いた内容（畳み込みの控え、ADR 0023）。
func TestCreate_ComparesWithWhatEtokiWroteLast(t *testing.T) {
	t.Parallel()

	tests := map[string]struct {
		// written は前回 etoki が書いた内容（控え）。
		written port.DraftIssue
		// onGitHub は GitHub のいまの内容。
		onGitHub port.DraftIssue
		want     bool
	}{
		"誰も直していない": {
			written:  port.DraftIssue{Title: "題", Body: "一行目\n二行目"},
			onGitHub: port.DraftIssue{Title: "題", Body: "一行目\n二行目"},
		},
		// GitHub の画面で開いて保存し直すと改行が CRLF になる。中身は同じ。
		"改行コードだけ違う": {
			written:  port.DraftIssue{Title: "題", Body: "一行目\n二行目"},
			onGitHub: port.DraftIssue{Title: "題", Body: "一行目\r\n二行目"},
		},
		"タイトルを直した": {
			written:  port.DraftIssue{Title: "題", Body: "本文"},
			onGitHub: port.DraftIssue{Title: "直した題", Body: "本文"},
			want:     true,
		},
		"本文を直した": {
			written:  port.DraftIssue{Title: "題", Body: "本文"},
			onGitHub: port.DraftIssue{Title: "題", Body: "本文\n追記"},
			want:     true,
		},
		"行末の空白を足した": {
			written:  port.DraftIssue{Title: "題", Body: "本文"},
			onGitHub: port.DraftIssue{Title: "題", Body: "本文 "},
			want:     true,
		},
		// 控えを取り始める前（ADR 0023）に作った item は、控えが空のまま。
		// 何を書いたか分からないので、直されたものとして見せる。
		"控えが無い": {
			written:  port.DraftIssue{},
			onGitHub: port.DraftIssue{Title: "題", Body: "本文"},
			want:     true,
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh := &fakeGitHub{fields: projectFields()}
			mappings := &fakeMappings{}
			saved := savedItem("PVTI_a", "e1", port.KindEpic, tt.written.Title)
			saved.Body = tt.written.Body
			seedRun(t, gh, mappings, saved)
			gh.putDraft("PVTI_a", tt.onGitHub)
			svc := newCreationService(t, gh, mappings)

			previous := "PVTI_a"
			in := domain.Interpretation{Summary: "文言を直した", Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "新しい題", Body: "新しい本文", PreviousItemID: &previous},
			}}
			_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)

			if got := errors.Is(err, usecase.ErrEditedOnGitHub); got != tt.want {
				t.Fatalf("止まった = %v (%v), want %v", got, err, tt.want)
			}
			if !tt.want && err != nil {
				t.Fatalf("Create() = %v", err)
			}
		})
	}
}

// 比べるのは最新の控え。前回の更新で書いた内容が GitHub に残っているなら、
// 最初に作ったときの内容と違っても直されたとは言わない。
func TestCreate_ComparesWithTheLatestSnapshot(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	first := savedItem("PVTI_a", "e1", port.KindEpic, "最初の題")
	seedRun(t, gh, mappings, first)
	second := savedItem("PVTI_a", "e1", port.KindEpic, "更新した題")
	second.Action = port.ActionUpdated
	seedRun(t, gh, mappings, second)
	svc := newCreationService(t, gh, mappings)

	previous := "PVTI_a"
	in := domain.Interpretation{Summary: "文言を直した", Items: []domain.InterpretedItem{
		{LocalID: "e1", Kind: domain.KindEpic, Title: "また直した題", PreviousItemID: &previous},
	}}
	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}
}

// 新しく作るだけなら GitHub を読まない。読むのは書き換えるときだけ。
func TestCreate_DoesNotReadWhenOnlyCreating(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	svc := newCreationService(t, gh, &fakeMappings{})

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}
	if len(gh.reads) != 0 {
		t.Errorf("読んだ item = %v, want なし", gh.reads)
	}
}

// 読めなければ書かない。確かめられなかったものを、確かめたように上書きしない。
func TestCreate_StopsWhenTheDraftCannotBeRead(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	gh.readErr = errors.New("github: connection reset by peer")
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	if !errors.Is(err, usecase.ErrDraftUnreadable) {
		t.Fatalf("Create() = %v, want ErrDraftUnreadable", err)
	}
	if run != nil {
		t.Errorf("run = %+v, want nil", run)
	}
	// GitHub の手掛かり（何であったか）は本文に残す。
	if got := err.Error(); !strings.Contains(got, "PVTI_epic") || !strings.Contains(got, "connection reset by peer") {
		t.Errorf("err = %q, want item ID と GitHub の手掛かりを含む", got)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
	if len(mappings.runs) != 1 {
		t.Errorf("run の数 = %d, want 1", len(mappings.runs))
	}
}

// 作成先の Project に触れないなら、作成先の設定を直す案内にする。「GitHub に
// 繋がらない」と言うと、待てば直るように読める。フィールドの確かめ
// （resolveFields）と同じ写し方。
func TestCreate_ReadForbiddenIsForbidden(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t)
	gh.readErr = fmt.Errorf("github: read: %w", port.ErrForbidden)
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	if !errors.Is(err, port.ErrForbidden) {
		t.Fatalf("Create() = %v, want port.ErrForbidden", err)
	}
	if errors.Is(err, usecase.ErrDraftUnreadable) {
		t.Errorf("Create() = %v, sentinel を入れ子にしている", err)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
}

// 更新先が draft issue でなくなっていたら（issue に変換された・消された）、
// 何も作らず何も書かずに止め、項目ごとにどうなっていたかを返す（#434）。
// 読めなかった（ErrDraftUnreadable）と混ぜると、どの項目を外せばよいかが
// 本文にしか出ない。
func TestCreate_StopsWhenTheTargetIsNoLongerADraft(t *testing.T) {
	t.Parallel()

	tests := map[string]struct {
		change func(gh *fakeGitHub)
		want   usecase.UnavailableReason
	}{
		"issue に変換された": {
			change: func(gh *fakeGitHub) { gh.converted = map[string]bool{"PVTI_epic": true} },
			want:   usecase.UnavailableConverted,
		},
		"消された": {
			change: func(gh *fakeGitHub) { delete(gh.drafts, "PVTI_epic") },
			want:   usecase.UnavailableDeleted,
		},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh, mappings := seedEdited(t)
			// issue は直されていない形に戻し、epic だけを見る。
			gh.putDraft("PVTI_issue", port.DraftIssue{Title: "Stripe SDK の更新", Body: "SDK を上げる"})
			tt.change(gh)
			svc := newCreationService(t, gh, mappings)

			run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
			if !errors.Is(err, usecase.ErrDraftUnavailable) {
				t.Fatalf("Create() = %v, want ErrDraftUnavailable", err)
			}
			if errors.Is(err, usecase.ErrDraftUnreadable) || errors.Is(err, usecase.ErrEditedOnGitHub) {
				t.Errorf("Create() = %v, 別の理由と混ぜている", err)
			}
			if run != nil {
				t.Errorf("run = %+v, want nil", run)
			}
			changed := changedOnGitHub(t, err)
			want := []usecase.UnavailableItem{{ItemID: "PVTI_epic", Reason: tt.want}}
			if !slices.Equal(changed.Unavailable, want) {
				t.Errorf("Unavailable = %+v, want %+v", changed.Unavailable, want)
			}
			if len(changed.Edited) != 0 {
				t.Errorf("Edited = %+v, want 空", changed.Edited)
			}
			if len(gh.calls) != 0 {
				t.Errorf("GitHub に書いている: %+v", gh.calls)
			}
			if len(mappings.runs) != 1 {
				t.Errorf("run の数 = %d, want 1", len(mappings.runs))
			}
		})
	}
}

// 変換された項目と直された項目が同時にあれば、1 回の 409 で両方を返す。片方ずつ
// 返すと、片方を直して押し直したところでもう片方で止まる。
func TestCreate_ReportsEditedAndUnavailableTogether(t *testing.T) {
	t.Parallel()

	gh, mappings := seedEdited(t) // PVTI_issue は GitHub で直されている
	gh.converted = map[string]bool{"PVTI_epic": true}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), updateBoth(), nil)
	// 外すか作り直すまで進めない理由のほうを code にする。上書きを選んでも通らない。
	if !errors.Is(err, usecase.ErrDraftUnavailable) {
		t.Fatalf("Create() = %v, want ErrDraftUnavailable", err)
	}
	changed := changedOnGitHub(t, err)
	if want := []usecase.UnavailableItem{{ItemID: "PVTI_epic", Reason: usecase.UnavailableConverted}}; !slices.Equal(changed.Unavailable, want) {
		t.Errorf("Unavailable = %+v, want %+v", changed.Unavailable, want)
	}
	if len(changed.Edited) != 1 || changed.Edited[0].ItemID != "PVTI_issue" {
		t.Errorf("Edited = %+v, want PVTI_issue だけ", changed.Edited)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
}
