package usecase_test

import (
	"errors"
	"slices"
	"testing"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// ---------------------------------------------------------------------------
// 親に GitHub にある epic を指す（ADR 0134）
// ---------------------------------------------------------------------------

// seedParentEpic は前回作った epic と issue を積む。epic を書き換えずに、その下へ
// issue を足す並びの出発点。
func seedParentEpic(t *testing.T) (*fakeGitHub, *fakeMappings) {
	t.Helper()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings,
		savedItem("PVTI_epic", "e1", port.KindEpic, "決済フローの見直し"),
		savedItem("PVTI_issue", "i1", port.KindIssue, "Stripe SDK の更新"),
	)
	return gh, mappings
}

// underEpic は itemID の epic の子として issue を 1 件作る依頼。
func underEpic(itemID string) domain.Interpretation {
	return domain.Interpretation{
		Summary: "子を足す",
		Items: []domain.InterpretedItem{
			{LocalID: "i9", Kind: domain.KindIssue, Title: "返金導線の整理", ParentItemID: &itemID},
		},
	}
}

// parentTexts は Parent フィールドに書いた値を、書いた順に返す。
func parentTexts(gh *fakeGitHub) []string {
	var out []string
	for _, c := range gh.calls {
		if c.op == "field" && c.fieldID == "F_parent" {
			out = append(out, c.text)
		}
	}
	return out
}

// S1. 子の Parent には epic のタイトルが入り、epic そのものは書き換えない。
// 前に作った epic を書き換えずにその下へ足す、がこの欄の目的。
func TestCreate_ParentItemIDKeepsTheEpic(t *testing.T) {
	t.Parallel()

	gh, mappings := seedParentEpic(t)
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), underEpic("PVTI_epic"), nil)
	if err != nil {
		t.Fatalf("Create() = %v", err)
	}

	for _, c := range gh.calls {
		if c.itemID == "PVTI_epic" {
			t.Errorf("epic に書いている: %+v", c)
		}
	}
	if got := parentTexts(gh); !slices.Equal(got, []string{"決済フローの見直し"}) {
		t.Errorf("Parent = %q, want [決済フローの見直し]", got)
	}

	// 作ったのは子の 1 件だけ。親を localId で指していないので、記録の
	// parentLocalId は空のまま（ADR 0134）。
	if run == nil || len(run.Items) != 1 {
		t.Fatalf("run = %+v, want 子の 1 件", run)
	}
	if got := run.Items[0]; got.Title != "返金導線の整理" || got.ParentLocalID != nil {
		t.Errorf("記録 = %+v", got)
	}
}

// S2. Parent に書くのは GitHub でいまのタイトル。etoki の控え（作った時点の
// タイトル）を書くと、GitHub で直された epic からは子が外れて見える。
func TestCreate_ParentItemIDUsesTheCurrentTitle(t *testing.T) {
	t.Parallel()

	gh, mappings := seedParentEpic(t)
	gh.putDraft("PVTI_epic", port.DraftIssue{Title: "決済フローの作り直し（GitHub で直した）"})
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), underEpic("PVTI_epic"), nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}
	if got := parentTexts(gh); !slices.Equal(got, []string{"決済フローの作り直し（GitHub で直した）"}) {
		t.Errorf("Parent = %q, want GitHub のいまのタイトル", got)
	}
}

// S3. 指せるのはその注釈の畳み込みにある epic だけ。外れた ID は GitHub を
// 読みもせずに 409 で止める。読むと、任意の node ID で無関係な item の
// タイトルを子の Parent に写せる。
func TestCreate_ParentItemIDMustBeAnEpicOfThisAnnotation(t *testing.T) {
	t.Parallel()

	tests := map[string]string{
		"畳み込みに無い":   "PVTI_other",
		"issue を指す": "PVTI_issue",
	}
	for name, itemID := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh, mappings := seedParentEpic(t)
			// 畳み込みに無い item も GitHub には在る。在っても読まないことを見る。
			gh.putDraft("PVTI_other", port.DraftIssue{Title: "別の注釈の epic"})
			svc := newCreationService(t, gh, mappings)

			run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), underEpic(itemID), nil)
			if !errors.Is(err, usecase.ErrPreviousItemUnknown) {
				t.Fatalf("Create() = %v, want ErrPreviousItemUnknown", err)
			}
			if run != nil {
				t.Errorf("run = %+v, want nil", run)
			}
			if len(gh.reads) != 0 {
				t.Errorf("GitHub を読んでいる: %v", gh.reads)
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

// S4. 指した epic が GitHub で issue に変換された・消されたなら、何も書かずに
// parent_unavailable で止める。書き換える相手が無くなったとき
// （ErrDraftUnavailable）とは打ち手が違う。選び直すのは親。
func TestCreate_StopsWhenTheParentIsNoLongerADraft(t *testing.T) {
	t.Parallel()

	tests := map[string]func(gh *fakeGitHub){
		"issue に変換された": func(gh *fakeGitHub) { gh.converted = map[string]bool{"PVTI_epic": true} },
		"消された":         func(gh *fakeGitHub) { delete(gh.drafts, "PVTI_epic") },
	}
	for name, change := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh, mappings := seedParentEpic(t)
			change(gh)
			svc := newCreationService(t, gh, mappings)

			run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), underEpic("PVTI_epic"), nil)
			if !errors.Is(err, usecase.ErrParentUnavailable) {
				t.Fatalf("Create() = %v, want ErrParentUnavailable", err)
			}
			if errors.Is(err, usecase.ErrDraftUnavailable) || errors.Is(err, usecase.ErrDraftUnreadable) {
				t.Errorf("Create() = %v, 別の理由と混ぜている", err)
			}
			if run != nil {
				t.Errorf("run = %+v, want nil", run)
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

// S5. 親のタイトルを読めなければ書かない。読めないまま作ると、子は親の無い
// issue として GitHub に残り、消せない（ADR 0009）。
func TestCreate_StopsWhenTheParentCannotBeRead(t *testing.T) {
	t.Parallel()

	gh, mappings := seedParentEpic(t)
	gh.readErr = errors.New("github: connection reset by peer")
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), underEpic("PVTI_epic"), nil)
	if !errors.Is(err, usecase.ErrDraftUnreadable) {
		t.Fatalf("Create() = %v, want ErrDraftUnreadable", err)
	}
	if run != nil {
		t.Errorf("run = %+v, want nil", run)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書いている: %+v", gh.calls)
	}
}

// S6 / S7. 入力だけで決まる組み合わせは、畳み込みも GitHub も見る前に 400 で
// 弾く。中身は domain の TestValidate_ParentItemID が見ている。ここで見るのは
// Create がその検査を通すこと。
func TestCreate_RejectsInvalidParentItemID(t *testing.T) {
	t.Parallel()

	epic := "PVTI_epic"
	tests := map[string]domain.Interpretation{
		// S6. 書き換えた後のタイトルを親にするなら parentLocalId で指す。
		"同じリクエストで書き換える epic": {Summary: "s", Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "決済フローの作り直し", PreviousItemID: &epic},
			{LocalID: "i9", Kind: domain.KindIssue, Title: "返金導線の整理", ParentItemID: &epic},
		}},
		// S7.
		"epic に付ける": {Summary: "s", Items: []domain.InterpretedItem{
			{LocalID: "e2", Kind: domain.KindEpic, Title: "新しい epic", ParentItemID: &epic},
		}},
	}
	for name, in := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh, mappings := seedParentEpic(t)
			svc := newCreationService(t, gh, mappings)

			_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
			if !errors.Is(err, usecase.ErrInvalidInput) {
				t.Fatalf("Create() = %v, want ErrInvalidInput", err)
			}
			if len(gh.reads) != 0 || len(gh.calls) != 0 {
				t.Errorf("GitHub に触れている: reads=%v calls=%+v", gh.reads, gh.calls)
			}
		})
	}
}

// S8. 同じ epic を親に指す子が何件あっても、読むのは 1 回。子ごとに読むと、
// 読むあいだに GitHub で直されたとき、同じ親の子どうしで Parent が割れる。
func TestCreate_ReadsEachParentOnce(t *testing.T) {
	t.Parallel()

	gh, mappings := seedParentEpic(t)
	svc := newCreationService(t, gh, mappings)

	epic := "PVTI_epic"
	in := domain.Interpretation{Summary: "s", Items: []domain.InterpretedItem{
		{LocalID: "i8", Kind: domain.KindIssue, Title: "返金導線の整理", ParentItemID: &epic},
		{LocalID: "i9", Kind: domain.KindIssue, Title: "領収書の再発行", ParentItemID: &epic},
	}}
	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}
	if !slices.Equal(gh.reads, []string{"PVTI_epic"}) {
		t.Errorf("読んだ item = %v, want [PVTI_epic]", gh.reads)
	}
	if got := parentTexts(gh); !slices.Equal(got, []string{"決済フローの見直し", "決済フローの見直し"}) {
		t.Errorf("Parent = %q", got)
	}
}

// 新しく作る epic の子と、GitHub にある epic の子が同じリクエストに並んでも、
// それぞれの親のタイトルが入る。表を 1 つにまとめると、localId と item ID の
// 取り違えに気づけない。
func TestCreate_MixesNewAndExistingParents(t *testing.T) {
	t.Parallel()

	gh, mappings := seedParentEpic(t)
	svc := newCreationService(t, gh, mappings)

	epic, newEpic := "PVTI_epic", "e2"
	in := domain.Interpretation{Summary: "s", Items: []domain.InterpretedItem{
		{LocalID: "i8", Kind: domain.KindIssue, Title: "返金導線の整理", ParentItemID: &epic},
		{LocalID: "e2", Kind: domain.KindEpic, Title: "請求書の見直し"},
		{LocalID: "i9", Kind: domain.KindIssue, Title: "請求書の PDF", ParentLocalID: &newEpic},
	}}
	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}
	if got := parentTexts(gh); !slices.Equal(got, []string{"決済フローの見直し", "請求書の見直し"}) {
		t.Errorf("Parent = %q, want [決済フローの見直し 請求書の見直し]", got)
	}
}
