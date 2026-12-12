package usecase_test

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

var createdAt = time.Date(2026, 8, 2, 12, 0, 0, 0, time.UTC)

// projectFields は etoki が必要とするフィールドが揃った状態。
func projectFields() []port.ProjectField {
	return []port.ProjectField{
		{ID: "F_title", Name: "Title", DataType: "TITLE"},
		{ID: "F_kind", Name: "Kind", DataType: "SINGLE_SELECT", Options: []port.ProjectFieldOption{
			{ID: "O_epic", Name: "epic"},
			{ID: "O_issue", Name: "issue"},
		}},
		{ID: "F_parent", Name: "Parent", DataType: "TEXT"},
	}
}

func interpretation() domain.Interpretation {
	parent := "e1"
	return domain.Interpretation{
		Summary: "決済まわりの課題出し",
		Items: []domain.InterpretedItem{
			// issue を先に並べても epic が先に作られることを確かめたい。
			{LocalID: "i1", Kind: domain.KindIssue, Title: "Stripe SDK の更新", ParentLocalID: &parent},
			{LocalID: "e1", Kind: domain.KindEpic, Title: "決済フローの見直し", Body: "全体の方針"},
			{LocalID: "i2", Kind: domain.KindIssue, Title: "返金導線の整理"},
		},
	}
}

func currentContentHash(t *testing.T) string {
	t.Helper()

	scene, err := domain.ParseScene([]byte(interpretScene))
	if err != nil {
		t.Fatalf("ParseScene: %v", err)
	}
	return string(scene.AnnotationHash(scene.Annotations()[0]))
}

func newCreationService(t *testing.T, gh *fakeGitHub, mappings *fakeMappings) *usecase.CreationService {
	t.Helper()

	boards := &fakeBoards{board: newBoard(interpretScene)}
	return usecase.NewCreationService(boards, mappings, gh, usecase.NewBoardLocks(),
		usecase.WithCreationClock(func() time.Time { return createdAt }))
}

func TestCreate_CreatesEpicsBeforeIssues(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if err != nil {
		t.Fatalf("Create() = %v", err)
	}

	// issue の親フィールドに epic のタイトルを入れるので、epic が先に確定して
	// いないと値を決められない。
	var titles []string
	for _, c := range gh.calls {
		if c.op == "create" {
			titles = append(titles, c.title)
		}
	}
	want := []string{"決済フローの見直し", "Stripe SDK の更新", "返金導線の整理"}
	if strings.Join(titles, "|") != strings.Join(want, "|") {
		t.Errorf("作成順 = %v, want %v", titles, want)
	}

	if len(run.Items) != 3 {
		t.Fatalf("len(run.Items) = %d, want 3", len(run.Items))
	}
	if run.ID == 0 {
		t.Error("run.ID が発番されていない")
	}
}

// summary は GitHub には作らない。作成前の確認表示にだけ使う（ADR 0006）。
func TestCreate_DoesNotCreateSummary(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	svc := newCreationService(t, gh, &fakeMappings{})

	in := interpretation()
	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	for _, c := range gh.calls {
		if c.op == "create" && c.title == in.Summary {
			t.Errorf("summary が draft issue として作られている: %q", c.title)
		}
	}

	// 作られるのは items の件数ちょうど。まとめノードは増えない。
	created := 0
	for _, c := range gh.calls {
		if c.op == "create" {
			created++
		}
	}
	if created != len(in.Items) {
		t.Errorf("作成件数 = %d, want %d", created, len(in.Items))
	}
}

// 親は epic のタイトルで指す。draft issue は native な親子関係を持てない（ADR 0006）。
func TestCreate_SetsKindAndParent(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	svc := newCreationService(t, gh, &fakeMappings{})

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	// epic は PVTI_a、以降 PVTI_b（i1）、PVTI_c（i2）。
	byItem := map[string][]githubCall{}
	for _, c := range gh.calls {
		if c.op == "field" {
			byItem[c.itemID] = append(byItem[c.itemID], c)
		}
	}

	if got := byItem["PVTI_a"]; len(got) != 1 || got[0].optionID != "O_epic" {
		t.Errorf("epic のフィールド設定 = %+v", got)
	}

	// i1 は種別と親の 2 回。
	i1 := byItem["PVTI_b"]
	if len(i1) != 2 {
		t.Fatalf("issue のフィールド設定 = %d 回, want 2 (%+v)", len(i1), i1)
	}
	if i1[0].optionID != "O_issue" {
		t.Errorf("issue の種別 = %q, want O_issue", i1[0].optionID)
	}
	if i1[1].fieldID != "F_parent" || i1[1].text != "決済フローの見直し" {
		t.Errorf("親の設定 = %+v, want F_parent に epic のタイトル", i1[1])
	}

	// 親のない issue には親を設定しない。
	if got := byItem["PVTI_c"]; len(got) != 1 {
		t.Errorf("親のない issue のフィールド設定 = %d 回, want 1 (%+v)", len(got), got)
	}
}

func TestCreate_RecordsRunWithCurrentHash(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if err != nil {
		t.Fatalf("Create() = %v", err)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1", len(mappings.runs))
	}
	saved := mappings.runs[0]

	// 状態判定の基準は保存済みシーン。実行時点のハッシュを記録する。
	scene, err := domain.ParseScene([]byte(interpretScene))
	if err != nil {
		t.Fatalf("ParseScene: %v", err)
	}
	annotations := scene.Annotations()
	want := string(scene.AnnotationHash(annotations[0]))

	if saved.ContentHash != want {
		t.Errorf("ContentHash = %q, want %q", saved.ContentHash, want)
	}
	if saved.BoardID != "board-1" || saved.AnnotationID != "annot-1" {
		t.Errorf("run = %+v", saved)
	}
	if !saved.CreatedAt.Equal(createdAt) {
		t.Errorf("CreatedAt = %v, want %v", saved.CreatedAt, createdAt)
	}
	if run.Items[0].Kind != port.KindEpic {
		t.Errorf("Items[0].Kind = %q, want epic", run.Items[0].Kind)
	}
}

// GitHub に送った本文をそのまま run にも控える（ADR 0023）。逆方向同期は
// 実装しないので、ここで取らなければ何を作ったのか二度と分からない。
func TestCreate_RecordsBodySentToGitHub(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(t.Context(), "board-1", "annot-1",
		currentContentHash(t), nil, interpretation(), nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1", len(mappings.runs))
	}

	// 送った本文を itemID で引けるようにしておき、控えたものと突き合わせる。
	sent := make(map[string]string)
	for _, c := range gh.calls {
		if c.op == "create" {
			sent[c.itemID] = c.body
		}
	}

	bodies := make(map[string]string)
	for _, saved := range mappings.runs[0].Items {
		want, ok := sent[saved.ItemID]
		if !ok {
			t.Fatalf("記録された item %q に対応する作成が無い", saved.ItemID)
		}
		if saved.Body != want {
			t.Errorf("%q の Body = %q, want %q", saved.LocalID, saved.Body, want)
		}
		bodies[saved.LocalID] = saved.Body
	}

	// 本文を持つ item が 1 件も無いと、上のループは全部空文字どうしの比較で
	// 素通りする。fixture で本文を入れてある e1 を名指しで見る。
	if bodies["e1"] != "全体の方針" {
		t.Errorf("e1 の Body = %q, want %q", bodies["e1"], "全体の方針")
	}
}

func TestCreate_RejectsMismatchedContentHashBeforeGitHub(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", "stale-hash", nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrContentHashMismatch) {
		t.Fatalf("Create() = %v, want ErrContentHashMismatch", err)
	}

	if len(gh.calls) != 0 {
		t.Errorf("hash が食い違っているのに GitHub を呼んでいる: %+v", gh.calls)
	}
	if len(mappings.runs) != 0 {
		t.Errorf("hash が食い違っているのに run が記録されている: %+v", mappings.runs)
	}
}

// 解釈が前回ぶんとして読んだ run と、いまの最新の run が食い違えば、何も作らず
// 何も記録しない（ADR 0122）。作成してもシーンは変わらないので、ハッシュの照合は
// 別のタブや届かなかった応答のあとの押し直しを通す。
//
// 食い違い方を全部並べる。省略を「照合しない」に倒す実装、有無だけを見る実装、
// 別の注釈の run まで数える実装のどれかが残ると、どれかの行が落ちる。
func TestCreate_RejectsCreationAfterInterpretation(t *testing.T) {
	t.Parallel()

	ptr := func(v int64) *int64 { return &v }
	cases := []struct {
		name string
		// runs はこの注釈に先に積む run の数。other は別の注釈に積む数（後に積む）。
		runs, other int
		base        *int64
		wantErr     bool
	}{
		{"一度も作っていない・前提なし", 0, 0, nil, false},
		{"最新の run を前提にした", 2, 0, ptr(2), false},
		{"別の注釈の run は数えない", 1, 1, ptr(1), false},
		{"作られたあとに前提なしで送った", 1, 0, nil, true},
		{"古い run を前提にした", 2, 0, ptr(1), true},
		{"無い run を前提にした", 0, 0, ptr(1), true},
		{"別の注釈の run を前提にした", 0, 1, ptr(1), true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			gh := &fakeGitHub{fields: projectFields()}
			mappings := &fakeMappings{}
			for range tc.runs {
				seedRun(t, gh, mappings, savedItem("PVTI_old", "e1", port.KindEpic, "決済フローの見直し"))
			}
			for range tc.other {
				if _, err := mappings.SaveRun(t.Context(), port.SyncRun{
					BoardID: "board-1", AnnotationID: "annot-other", ContentHash: "old",
					CreatedAt: createdAt,
				}); err != nil {
					t.Fatalf("seed run: %v", err)
				}
			}
			before := len(mappings.runs)
			svc := newCreationService(t, gh, mappings)

			_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), tc.base, interpretation(), nil)
			if !tc.wantErr {
				if err != nil {
					t.Fatalf("Create() = %v, want 通る", err)
				}
				return
			}
			if !errors.Is(err, usecase.ErrCreationConflict) {
				t.Fatalf("Create() = %v, want ErrCreationConflict", err)
			}
			if len(gh.calls) != 0 {
				t.Errorf("前提が食い違っているのに GitHub を呼んでいる: %+v", gh.calls)
			}
			if len(mappings.runs) != before {
				t.Errorf("前提が食い違っているのに run が記録されている: %+v", mappings.runs[before:])
			}
		})
	}
}

// 任意にすると API を直接叩く経路で検証を素通りできる（ADR 0010）。
func TestCreate_RequiresContentHash(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", "", nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrInvalidInput) {
		t.Fatalf("Create() = %v, want ErrInvalidInput", err)
	}

	if len(gh.calls) != 0 {
		t.Errorf("contentHash が無いのに GitHub を呼んでいる: %+v", gh.calls)
	}
	if len(mappings.runs) != 0 {
		t.Errorf("contentHash が無いのに run が記録されている: %+v", mappings.runs)
	}
}

// GitHub 側の draft issue は削除しない。記録しないと追跡不能になる（ADR 0009）。
func TestCreate_RecordsPartialRunOnFailure(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnTitle: "返金導線の整理"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	// 作れた分は返す。呼び出し側が何ができたのか示せるように。
	if run == nil {
		t.Fatal("run = nil, want 作成済みの記録")
	}

	// **こけた 1 件も載る**（ADR 0056）。GitHub が受理したのか受理していないのかを
	// etoki は知らないので、確定した 2 件に「届いたか分からない 1 件」が続く。
	// 捨てると、受理されていた場合にその draft issue が etoki から辿れない。
	if got := confirmedTitles(run.Items); !slices.Equal(got, []string{"決済フローの見直し", "Stripe SDK の更新"}) {
		t.Errorf("確定した items = %v", got)
	}
	if got := unconfirmedTitles(run.Items); !slices.Equal(got, []string{"返金導線の整理"}) {
		t.Errorf("届いたか分からない items = %v, want [返金導線の整理]", got)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1", len(mappings.runs))
	}
	if len(mappings.runs[0].Items) != 3 {
		t.Errorf("保存された Items = %d 件, want 3", len(mappings.runs[0].Items))
	}
	// 応答を失った作成は item ID を知らない。埋めると、在りもしない item を
	// 更新先として扱える（ADR 0026 の照合が空文字を通す）。
	for _, it := range mappings.runs[0].Items {
		if !it.Confirmed && it.ItemID != "" {
			t.Errorf("未確定なのに item ID = %q", it.ItemID)
		}
	}

	// **記録にも失敗を残す。** 応答にしか出さないと、手掛かりが生きているのは
	// その 1 回ぶんだけで、あとから履歴を見ると「作れた件数が少ない run」に
	// しか見えない（ADR 0043、#110）。
	saved := mappings.runs[0]
	if saved.Outcome != port.OutcomeIncomplete {
		t.Errorf("保存された Outcome = %q, want %q", saved.Outcome, port.OutcomeIncomplete)
	}
	// 理由は応答に載せるものと同じ文字列。片方だけ包みを剥くと、同じ失敗が
	// 2 通りの見え方になる。
	if saved.Error != err.Error() {
		t.Errorf("保存された Error = %q, want %q", saved.Error, err.Error())
	}
}

// 作成の途中でリクエストが切れた（タブを閉じた、リロードした、停止の猶予が
// 尽きた）。GitHub に作れたぶんは記録に残し、残りは作らない（ADR 0051、#140）。
//
// **記録が切れた ctx に引きずられると、作ったのに run が無い状態に落ちる。**
// 3 状態は uncreated のままなので、開き直した開発者が作り直して重複する。
func TestCreate_RecordsRunWhenRequestIsCanceled(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	gh := &fakeGitHub{fields: projectFields()}
	// 1 件目（epic）を作った直後に切る。フェイクのフィールド設定は ctx を
	// 見ないので、epic は最後まで済む。止めるのが GitHub クライアント任せでは
	// なくユースケースであることを、次の issue を作らないことで確かめる。
	gh.afterCreate = cancel
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(ctx, "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}
	if !errors.Is(err, context.Canceled) {
		t.Errorf("Create() = %v, want context.Canceled を包む", err)
	}
	if run == nil {
		t.Fatal("run = nil, want 作れたぶんの記録")
	}

	var created []string
	for _, c := range gh.calls {
		if c.op == "create" {
			created = append(created, c.itemID)
		}
	}
	if strings.Join(created, ",") != "PVTI_a" {
		t.Errorf("作られた draft issue = %v, want [PVTI_a]（切れたあとは作らない）", created)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1", len(mappings.runs))
	}
	saved := mappings.runs[0]
	if saved.Outcome != port.OutcomeIncomplete {
		t.Errorf("Outcome = %q, want %q", saved.Outcome, port.OutcomeIncomplete)
	}
	if len(saved.Items) != 1 || saved.Items[0].ItemID != "PVTI_a" || saved.Items[0].LocalID != "e1" {
		t.Errorf("保存された Items = %+v, want e1 → PVTI_a の 1 件", saved.Items)
	}
}

// 書き込みの途中でリクエストが切れた（ADR 0051、#160 のレビュー）。GitHub が
// 受理したあとに応答だけが失われると、作ったのに ID が分からず記録できない。
// **始めた 1 件は取り消しから切り離して最後まで待つ。** 止めるのは次の 1 件に
// 手を付けないことだけ。
func TestCreate_FinishesTheItemInFlightWhenRequestIsCanceled(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	gh := &fakeGitHub{fields: projectFields(), cancelDuring: cancel}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(ctx, "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1（書き込み中に切れても作れた 1 件は記録する）", len(mappings.runs))
	}
	saved := mappings.runs[0]
	if len(saved.Items) != 1 || saved.Items[0].ItemID != "PVTI_a" {
		t.Errorf("保存された Items = %+v, want PVTI_a の 1 件", saved.Items)
	}
	// 始めた epic はフィールドまで張り終える。途中で止めると、種別の無い
	// draft issue が残る。
	var fields int
	for _, c := range gh.calls {
		if c.op == "field" && c.itemID == "PVTI_a" {
			fields++
		}
	}
	if fields != 1 {
		t.Errorf("PVTI_a のフィールド設定 = %d 回, want 1（種別）", fields)
	}
}

// 完走した run にも結末を書く。**書き忘れを「記録していなかった頃の run」に
// 化けさせない**ため、port 側は不明を保存させない（ADR 0043）。
func TestCreate_RecordsCompleteOutcome(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(
		t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil,
	); err != nil {
		t.Fatalf("Create: %v", err)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1", len(mappings.runs))
	}
	if mappings.runs[0].Outcome != port.OutcomeComplete {
		t.Errorf("Outcome = %q, want %q", mappings.runs[0].Outcome, port.OutcomeComplete)
	}
	if mappings.runs[0].Error != "" {
		t.Errorf("Error = %q, want 空", mappings.runs[0].Error)
	}
}

// 最初の 1 件で応答を失っても run は残す（ADR 0056、#170）。
//
// **ここが以前いちばん痛かった経路。** 1 件も確定しないと run ごと保存されず、
// 3 状態は uncreated のまま。GitHub が受理していた場合、開き直した開発者は
// 何も作られていないと判断して作り直し、消せない draft issue が重複する。
func TestCreate_RecordsRunWhenTheFirstWriteIsLost(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnTitle: "決済フローの見直し"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(
		t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil,
	); !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1（作り直しで重複する）", len(mappings.runs))
	}
	saved := mappings.runs[0]
	if saved.Outcome != port.OutcomeIncomplete {
		t.Errorf("Outcome = %q, want %q", saved.Outcome, port.OutcomeIncomplete)
	}
	if got := confirmedTitles(saved.Items); len(got) != 0 {
		t.Errorf("確定した items = %v, want 0 件", got)
	}
	if got := unconfirmedTitles(saved.Items); !slices.Equal(got, []string{"決済フローの見直し"}) {
		t.Errorf("届いたか分からない items = %v, want [決済フローの見直し]", got)
	}

	// **epic がこけたら子には手を付けない。** 続けると、親の無い issue が
	// 「届いたか分からない」で並ぶ。
	if gh.attemptedCreates != 1 {
		t.Errorf("作成の試行 = %d 回, want 1（こけた epic だけ）", gh.attemptedCreates)
	}
}

// 手を付けていないなら記録するものが無い。**「作れなかった」とは別。**
//
// 空の run を残すと、状態が created に変わって「作成済み」に見えてしまう。
// 1 件目に手を付ける前にリクエストが切れていたら、GitHub には何も送っていない。
func TestCreate_DoesNotRecordWhenNothingWasAttempted(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())

	gh := &fakeGitHub{fields: projectFields()}
	// フィールドを引き終えた時点で切る。applyItems は 1 件目の手前で ctx を
	// 見るので、GitHub への書き込みは 1 回も起きない（ADR 0051）。
	gh.afterListFields = cancel
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(
		ctx, "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil,
	); !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	if gh.attemptedCreates != 0 {
		t.Errorf("作成の試行 = %d 回, want 0（切れた先で手を付けている）", gh.attemptedCreates)
	}
	if len(gh.calls) != 0 {
		t.Errorf("GitHub に書き込んでいる: %+v", gh.calls)
	}
	if len(mappings.runs) != 0 {
		t.Errorf("何も送っていないのに run が記録されている: %+v", mappings.runs)
	}
}

// 作成には成功したのに記録できなかった状態。GitHub には draft issue が残るのに
// etoki は何も知らないので、手で追える手掛かりがエラーに要る。
func TestCreate_ReportsCreatedItemsWhenSaveFails(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{saveErr: errors.New("db: boom")}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if err == nil {
		t.Fatal("Create() = nil, want error")
	}
	// 作った 3 件すべてが分からないと、どれが残っているのか特定できない。
	for _, id := range []string{"PVTI_a", "PVTI_b", "PVTI_c"} {
		if !strings.Contains(err.Error(), id) {
			t.Errorf("作成済みの item ID %s が示されていない: %v", id, err)
		}
	}
}

// フィールドを引けない時点で止める。種別も親子も無い draft issue を作っても、
// 開発者が手で直すしかなくなる。
func TestCreate_StopsWhenFieldsCannotBeListed(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{listErr: errors.New("github: boom")}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil); err == nil {
		t.Fatal("Create() = nil, want error")
	}
	if len(gh.calls) != 0 {
		t.Errorf("フィールドを引けていないのに作成している: %+v", gh.calls)
	}
	if len(mappings.runs) != 0 {
		t.Errorf("フィールドを引けていないのに run を記録している: %+v", mappings.runs)
	}
}

// 黙って作成を続けると、種別も親子も無い draft issue が並ぶだけになる。
func TestCreate_RequiresProjectFields(t *testing.T) {
	t.Parallel()

	tests := map[string][]port.ProjectField{
		"種別フィールドが無い": {
			{ID: "F_parent", Name: "Parent", DataType: "TEXT"},
		},
		"親フィールドが無い": {
			{ID: "F_kind", Name: "Kind", DataType: "SINGLE_SELECT", Options: []port.ProjectFieldOption{
				{ID: "O_epic", Name: "epic"}, {ID: "O_issue", Name: "issue"},
			}},
		},
		"選択肢が足りない": {
			{ID: "F_kind", Name: "Kind", DataType: "SINGLE_SELECT", Options: []port.ProjectFieldOption{
				{ID: "O_epic", Name: "epic"},
			}},
			{ID: "F_parent", Name: "Parent", DataType: "TEXT"},
		},
	}

	for name, fields := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh := &fakeGitHub{fields: fields}
			mappings := &fakeMappings{}
			svc := newCreationService(t, gh, mappings)

			_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
			if !errors.Is(err, usecase.ErrProjectFieldMissing) {
				t.Fatalf("Create() = %v, want ErrProjectFieldMissing", err)
			}
			// 何を作ればよいのか分かるメッセージであること。
			if !strings.Contains(err.Error(), "Kind") && !strings.Contains(err.Error(), "Parent") {
				t.Errorf("不足しているフィールド名が示されていない: %v", err)
			}
			if len(gh.calls) != 0 {
				t.Error("フィールドが揃っていないのに作成している")
			}
			if len(mappings.runs) != 0 {
				t.Error("フィールドが揃っていないのに run を記録している")
			}
		})
	}
}

// フロントを経由しない呼び出しでも 2 階層の制約が守られる必要がある。
func TestCreate_RevalidatesInterpretation(t *testing.T) {
	t.Parallel()

	tests := map[string]domain.Interpretation{
		"summary が空": {
			Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t"},
			},
		},
		"epic が親を持つ": {
			Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t1"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "t2", ParentLocalID: ptrTo("e1")},
			},
		},
		// 同名の epic を作ると、その配下は GitHub 上で 1 つにまとまる。
		// draft issue は削除できないので、書き込みの前に落ちる必要がある。
		"epic のタイトルが重複している": {
			Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "i1", Kind: domain.KindIssue, Title: "ログイン", ParentLocalID: ptrTo("e2")},
			},
		},
		// 解釈では「作るものは無い」という答えだが、作る依頼としては中身が無い
		// （ADR 0103）。検査は作成の入口が持つ。
		"項目が無い":   {Summary: "s"},
		"項目が空の配列": {Summary: "s", Items: []domain.InterpretedItem{}},
	}

	for name, in := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			// 入力だけで決まる 400 は、GitHub に問い合わせる前に返す。引いてから
			// 弾くと、GitHub が落ちているときに 400 が 502 に化ける。
			gh := &fakeGitHub{fields: projectFields(), listErr: errors.New("検証の前に GitHub を引いた")}
			mappings := &fakeMappings{}
			svc := newCreationService(t, gh, mappings)

			_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, in, nil)
			if !errors.Is(err, usecase.ErrInvalidInput) {
				t.Fatalf("Create() = %v, want ErrInvalidInput", err)
			}
			if len(gh.calls) != 0 {
				t.Error("検証を通っていないのに作成している")
			}
		})
	}
}

// 保存の検査が入る前に保存されたシーンもありうるので、作成でも読める値か
// 見る。解釈と同じ規則で、種別も見る（#276）。
func TestCreate_RejectsUnknownAnnotationMeta(t *testing.T) {
	t.Parallel()

	for name, meta := range map[string]string{
		"種別": `"granularity":"","kind":"gantt"`,
		"粒度": `"granularity":"project"`,
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			scene := strings.Replace(interpretScene, `"granularity":""`, meta, 1)
			gh := &fakeGitHub{fields: projectFields()}
			svc := usecase.NewCreationService(&fakeBoards{board: newBoard(scene)},
				&fakeMappings{}, gh, usecase.NewBoardLocks())

			_, err := svc.Create(t.Context(), "board-1", "annot-1", "sha256:whatever", nil, interpretation(), nil)
			if !errors.Is(err, usecase.ErrInvalidInput) {
				t.Fatalf("Create() = %v, want ErrInvalidInput", err)
			}
			if len(gh.calls) != 0 {
				t.Errorf("GitHub を叩いている: %+v", gh.calls)
			}
		})
	}
}

func TestCreate_NotFound(t *testing.T) {
	t.Parallel()

	t.Run("ボードが無い", func(t *testing.T) {
		t.Parallel()

		gh := &fakeGitHub{fields: projectFields()}
		svc := newCreationService(t, gh, &fakeMappings{})

		_, err := svc.Create(t.Context(), "no-such-board", "annot-1", currentContentHash(t), nil, interpretation(), nil)
		if !errors.Is(err, usecase.ErrBoardNotFound) {
			t.Fatalf("Create() = %v, want ErrBoardNotFound", err)
		}
	})

	t.Run("注釈が無い", func(t *testing.T) {
		t.Parallel()

		gh := &fakeGitHub{fields: projectFields()}
		svc := newCreationService(t, gh, &fakeMappings{})

		_, err := svc.Create(t.Context(), "board-1", "no-such-annot", currentContentHash(t), nil, interpretation(), nil)
		if !errors.Is(err, usecase.ErrAnnotationNotFound) {
			t.Fatalf("Create() = %v, want ErrAnnotationNotFound", err)
		}
	})
}

// フィールド名は GitHub 側の都合に合わせられる必要がある。
func TestCreate_UsesConfiguredFieldNames(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: []port.ProjectField{
		{ID: "F_type", Name: "種別", DataType: "SINGLE_SELECT", Options: []port.ProjectFieldOption{
			{ID: "O_e", Name: "Epic"}, {ID: "O_i", Name: "ISSUE"},
		}},
		{ID: "F_oya", Name: "親", DataType: "TEXT"},
	}}

	boards := &fakeBoards{board: newBoard(interpretScene)}
	svc := usecase.NewCreationService(boards, &fakeMappings{}, gh, usecase.NewBoardLocks(),
		usecase.WithFieldNames("種別", "親"),
		usecase.WithCreationClock(func() time.Time { return createdAt }))

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	const epicTitle = "決済フローの見直し"

	// フィールドの操作は itemID しか持たないので、どの item かを引けるようにする。
	titles := make(map[string]string)
	for _, c := range gh.calls {
		if c.op == "create" {
			titles[c.itemID] = c.title
		}
	}

	// 種別と親の両方が設定した名前で解決されていること。片方しか見ないと、
	// もう片方が既定の名前のままでも気付けない。
	kinds, parents := 0, 0
	for _, c := range gh.calls {
		switch {
		case c.op == "field" && c.fieldID == "F_type":
			// 選択肢名の大文字小文字は揃わないことがある。全部 epic になって
			// いても件数は合うので、item ごとに期待する選択肢を照らす。
			want := "O_i"
			if titles[c.itemID] == epicTitle {
				want = "O_e"
			}
			if c.optionID != want {
				t.Errorf("%q の種別 = %q, want %q", titles[c.itemID], c.optionID, want)
			}
			kinds++
		case c.op == "field" && c.fieldID == "F_oya":
			if c.text != epicTitle {
				t.Errorf("親の値 = %q, want epic のタイトル", c.text)
			}
			parents++
		}
	}
	if kinds != 3 || parents != 1 {
		t.Errorf("設定したフィールド名が使われていない: 種別 %d 回, 親 %d 回", kinds, parents)
	}
}

func ptrTo[T any](v T) *T { return &v }

// ---------------------------------------------------------------------------
// changed の注釈に対する更新（ADR 0026）
// ---------------------------------------------------------------------------

// seedRun は前回ぶんの run を積む。更新の相手を用意するために使う。
//
// **GitHub にも同じ内容を置く。** 前回 etoki が書いたものが、そのまま GitHub に
// 残っている並び。書き換える前に読んで比べる（ADR 0125）ので、置かないと
// 更新はどれも読めずに止まる。
func seedRun(t *testing.T, gh *fakeGitHub, mappings *fakeMappings, items ...port.SyncItem) {
	t.Helper()

	for _, it := range items {
		if it.Confirmed && it.ItemID != "" {
			gh.putDraft(it.ItemID, port.DraftIssue{Title: it.Title, Body: it.Body})
		}
	}

	if _, err := mappings.SaveRun(t.Context(), port.SyncRun{
		BoardID: "board-1", AnnotationID: "annot-1", ContentHash: "old",
		CreatedAt: createdAt, Items: items,
	}); err != nil {
		t.Fatalf("seed run: %v", err)
	}
}

// latestRunID は、解釈がいま読むはずの前回ぶんの run を返す（ADR 0122）。
// 前回ぶんを積んだあとに作るテストは、これを作成に渡す。
func latestRunID(t *testing.T, mappings *fakeMappings) *int64 {
	t.Helper()

	run, err := mappings.FindLatestRun(t.Context(), "board-1", "annot-1")
	if err != nil {
		t.Fatalf("FindLatestRun: %v", err)
	}
	if run == nil {
		return nil
	}
	return &run.ID
}

func savedItem(itemID, localID string, kind port.ItemKind, title string) port.SyncItem {
	return port.SyncItem{
		ItemID: itemID, LocalID: localID, Kind: kind, Title: title,
		Action: port.ActionCreated, Confirmed: true, CreatedAt: createdAt,
	}
}

// 更新は作成と同じ run に混ざる。何をしたのかは Action に残る。
func TestCreate_UpdatesPreviousItems(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings, savedItem("PVTI_old_epic", "e1", port.KindEpic, "決済フローの見直し"))

	svc := newCreationService(t, gh, mappings)

	previous := "PVTI_old_epic"
	in := domain.Interpretation{
		Summary: "文言を直した",
		Items: []domain.InterpretedItem{
			{
				LocalID: "e1", Kind: domain.KindEpic, Title: "決済フローの作り直し",
				Body: "方針を書き直した", PreviousItemID: &previous,
			},
			{LocalID: "i1", Kind: domain.KindIssue, Title: "新しく足す issue"},
		},
	}

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
	if err != nil {
		t.Fatalf("Create() = %v", err)
	}

	if len(run.Items) != 2 {
		t.Fatalf("len(items) = %d, want 2", len(run.Items))
	}

	// 更新した item は前回の ID を保つ。新しく作り直すと GitHub 側に重複が残る。
	if run.Items[0].ItemID != "PVTI_old_epic" {
		t.Errorf("更新した item の ID = %q, want PVTI_old_epic", run.Items[0].ItemID)
	}
	if run.Items[0].Action != port.ActionUpdated {
		t.Errorf("action = %q, want %q", run.Items[0].Action, port.ActionUpdated)
	}
	if run.Items[1].Action != port.ActionCreated {
		t.Errorf("新規の action = %q, want %q", run.Items[1].Action, port.ActionCreated)
	}

	// 書き換えたのであって作り直していない。
	var created, updated int
	for _, c := range gh.calls {
		switch c.op {
		case "create":
			created++
		case "update":
			updated++
		}
	}
	if created != 1 || updated != 1 {
		t.Errorf("create = %d, update = %d, want 1 と 1", created, updated)
	}

	// 記録するのは更新後のシーンのハッシュ。次の判定が created にならないと、
	// 更新したのに「変更あり」のまま残る。
	if run.ContentHash != currentContentHash(t) {
		t.Errorf("ContentHash = %q, want 更新後の値", run.ContentHash)
	}
}

// item の数値の識別子が、作成でも更新でも記録（port.SyncItem）まで届くこと
// （ADR 0057）。詰め替えで写し忘れると、item ごとのリンクが黙って出なくなる。
// 更新で届くことが、列を足す前の item を後から埋める経路になっている。
func TestCreate_RecordsItemDatabaseID(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{
		fields:             projectFields(),
		updatedDatabaseIDs: map[string]int64{"PVTI_old_epic": 777},
	}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings, savedItem("PVTI_old_epic", "e1", port.KindEpic, "決済フローの見直し"))

	svc := newCreationService(t, gh, mappings)

	previous := "PVTI_old_epic"
	in := domain.Interpretation{
		Summary: "文言を直した",
		Items: []domain.InterpretedItem{
			{
				LocalID: "e1", Kind: domain.KindEpic, Title: "決済フローの作り直し",
				PreviousItemID: &previous,
			},
			{LocalID: "i1", Kind: domain.KindIssue, Title: "新しく足す issue"},
		},
	}

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	// seedRun のぶんと合わせて 2 件。見るのは今回の run。
	if len(mappings.runs) != 2 {
		t.Fatalf("保存された run = %d 件, want 2", len(mappings.runs))
	}
	got := make(map[string]int64)
	for _, it := range mappings.runs[1].Items {
		got[it.LocalID] = it.ItemDatabaseID
	}
	// 更新は引き直しで取った値、作成は作成の応答の値。どちらも別の値にして
	// あるので、取り違えても落ちる。
	want := map[string]int64{"e1": 777, "i1": createdDatabaseID(1)}
	for id, w := range want {
		if got[id] != w {
			t.Errorf("%s の ItemDatabaseID = %d, want %d", id, got[id], w)
		}
	}
}

// 更新先がその注釈のものでなければ、1 件も作らず 1 件も更新せずに止める。
// 確かめずに通すと、任意の node ID で無関係な draft issue を書き換えられる。
func TestCreate_RejectsUnknownPreviousItem(t *testing.T) {
	t.Parallel()

	for name, seed := range map[string][]port.SyncItem{
		"一度も作っていない":    nil,
		"別の item は作った": {savedItem("PVTI_mine", "e1", port.KindEpic, "自分のもの")},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			gh := &fakeGitHub{fields: projectFields()}
			mappings := &fakeMappings{}
			if seed != nil {
				seedRun(t, gh, mappings, seed...)
			}
			before := len(mappings.runs)

			svc := newCreationService(t, gh, mappings)

			stranger := "PVTI_someone_else"
			in := domain.Interpretation{
				Summary: "s",
				Items: []domain.InterpretedItem{
					{LocalID: "i1", Kind: domain.KindIssue, Title: "t", PreviousItemID: &stranger},
				},
			}

			_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
			if !errors.Is(err, usecase.ErrPreviousItemUnknown) {
				t.Fatalf("Create() = %v, want ErrPreviousItemUnknown", err)
			}
			if len(gh.calls) != 0 {
				t.Errorf("GitHub を叩いている: %+v", gh.calls)
			}
			if len(mappings.runs) != before {
				t.Error("run を記録している")
			}
		})
	}
}

// GitHub が受理していないと言い切れる失敗は、手を付けた 1 件として記録しない
// （ADR 0056 の追記、#438）。GitHub 側に何も無いので、記録すると「届いたか
// 分からない」と出て、同じ下書きから選び直せなくなる。
//
// 1 件目で断られたら run を残さない。注釈は作成済みにならず、下書きの項目は
// 選ばれたまま送り直せる。**原因の sentinel は残す。** 画面の打ち手（権限・
// ログイン）はそちらで決まる。
func TestCreate_DoesNotRecordRejectedFirstWrite(t *testing.T) {
	t.Parallel()

	for _, tt := range []struct {
		name  string
		cause error
	}{
		{name: "原因の名乗り無し（レート制限）"},
		{name: "401", cause: port.ErrNotAuthenticated},
		{name: "data の無い FORBIDDEN", cause: port.ErrForbidden},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			gh := &fakeGitHub{
				fields: projectFields(), rejectOnTitle: "決済フローの見直し", rejectErr: tt.cause,
			}
			mappings := &fakeMappings{}
			svc := newCreationService(t, gh, mappings)

			run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
			if !errors.Is(err, usecase.ErrCreationIncomplete) || !errors.Is(err, port.ErrNotAccepted) {
				t.Fatalf("Create() = %v, want ErrCreationIncomplete と ErrNotAccepted", err)
			}
			if tt.cause != nil && !errors.Is(err, tt.cause) {
				t.Errorf("Create() = %v, want %v も辿れる", err, tt.cause)
			}
			if !strings.Contains(err.Error(), "決済フローの見直し") {
				t.Errorf("どの項目で断られたかが無い: %v", err)
			}
			if run != nil {
				t.Errorf("run = %+v, want nil", run)
			}
			if len(mappings.runs) != 0 {
				t.Errorf("保存された run = %+v, want 0 件（GitHub に何も無い）", mappings.runs)
			}
			// 断られた epic の子には手を付けない。
			if gh.attemptedCreates != 1 {
				t.Errorf("作成の試行 = %d 回, want 1", gh.attemptedCreates)
			}
		})
	}
}

// 2 件目以降で断られたら、それまでの run は残し、断られた 1 件は items に
// 載せない。理由は run の error に残る（ADR 0043）。
func TestCreate_LeavesRejectedWriteOutOfRun(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), rejectOnTitle: "返金導線の整理"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}
	if run == nil {
		t.Fatal("run = nil, want 作れた 2 件の記録")
	}
	if got := confirmedTitles(run.Items); !slices.Equal(got, []string{"決済フローの見直し", "Stripe SDK の更新"}) {
		t.Errorf("確定した items = %v", got)
	}
	if got := unconfirmedTitles(run.Items); len(got) != 0 {
		t.Errorf("届いたか分からない items = %v, want 0 件（断られた 1 件は GitHub に無い）", got)
	}

	if len(mappings.runs) != 1 {
		t.Fatalf("保存された run = %d 件, want 1", len(mappings.runs))
	}
	saved := mappings.runs[0]
	if len(saved.Items) != 2 {
		t.Errorf("保存された Items = %d 件, want 2", len(saved.Items))
	}
	if saved.Outcome != port.OutcomeIncomplete {
		t.Errorf("Outcome = %q, want %q", saved.Outcome, port.OutcomeIncomplete)
	}
	if !strings.Contains(saved.Error, "返金導線の整理") || !strings.Contains(saved.Error, "rejected") {
		t.Errorf("Error = %q, want 断られた項目と理由", saved.Error)
	}
}

// 更新で断られたときも載せない。相手の ID は分かっているが、書き換えは
// 起きていない。
func TestCreate_LeavesRejectedUpdateOutOfRun(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), rejectOnTitle: "断られるほう"}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings,
		savedItem("PVTI_a", "e1", port.KindEpic, "先に通るほう"),
		savedItem("PVTI_b", "i1", port.KindIssue, "前のタイトル"),
	)
	svc := newCreationService(t, gh, mappings)

	first, second := "PVTI_a", "PVTI_b"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "書き換えたほう", PreviousItemID: &first},
			{LocalID: "i1", Kind: domain.KindIssue, Title: "断られるほう", PreviousItemID: &second},
		},
	}

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}
	if run == nil {
		t.Fatal("run = nil, want 書き換えた 1 件の記録")
	}
	if len(run.Items) != 1 || run.Items[0].ItemID != "PVTI_a" || !run.Items[0].Confirmed {
		t.Errorf("items = %+v, want 確定した PVTI_a の 1 件だけ", run.Items)
	}
}

// draft issue を書いたあとのフィールド設定で断られても、その 1 件は確定として
// 記録する。断られたのはフィールドだけで、draft issue はもう変わっている
// （ADR 0009 / 0026）。
func TestCreate_RecordsItemWhenFieldWriteIsRejected(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), rejectOnField: "F_kind"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) || !errors.Is(err, port.ErrNotAccepted) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete と ErrNotAccepted", err)
	}
	if run == nil {
		t.Fatal("run = nil。draft issue は作られているのに記録が残らない")
	}
	if got := confirmedTitles(run.Items); !slices.Equal(got, []string{"決済フローの見直し"}) {
		t.Errorf("確定した items = %v, want [決済フローの見直し]", got)
	}
	if len(run.Items) != 1 || run.Items[0].ItemID != "PVTI_a" {
		t.Errorf("items = %+v, want 作った PVTI_a の 1 件", run.Items)
	}
}

// 途中で失敗しても、そこまでの更新は run に残す。GitHub 側の書き換えは
// 取り消せないので、記録しないと何が変わったのか追えない（ADR 0009）。
func TestCreate_RecordsPartialUpdate(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnTitle: "こけるほう"}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings,
		savedItem("PVTI_a", "e1", port.KindEpic, "先に通るほう"),
		savedItem("PVTI_b", "i1", port.KindIssue, "こけるほう"),
	)

	svc := newCreationService(t, gh, mappings)

	first, second := "PVTI_a", "PVTI_b"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "書き換えたほう", PreviousItemID: &first},
			{LocalID: "i1", Kind: domain.KindIssue, Title: "こけるほう", PreviousItemID: &second},
		},
	}

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}
	if run == nil {
		t.Fatal("run が nil。途中まで進んだことを記録していない")
	}
	// **更新では相手の ID が分かっている。** 分からないのは書き換えが届いたか
	// どうかだけなので、ID を載せたまま未確定で記録する（ADR 0056）。
	if got := confirmedTitles(run.Items); !slices.Equal(got, []string{"書き換えたほう"}) {
		t.Errorf("確定した items = %v, want [書き換えたほう]", got)
	}
	if len(run.Items) != 2 || run.Items[1].ItemID != "PVTI_b" || run.Items[1].Confirmed {
		t.Errorf("items = %+v, want PVTI_b が未確定で続く", run.Items)
	}
}

// confirmedTitles は確定した書き込みのタイトルを並べる。
func confirmedTitles(items []port.SyncItem) []string {
	var out []string
	for _, it := range items {
		if it.Confirmed {
			out = append(out, it.Title)
		}
	}
	return out
}

// unconfirmedTitles は届いたか分からない書き込みのタイトルを並べる（ADR 0056）。
func unconfirmedTitles(items []port.SyncItem) []string {
	var out []string
	for _, it := range items {
		if !it.Confirmed {
			out = append(out, it.Title)
		}
	}
	return out
}

// 親子は epic のタイトルによる手作りの外部キー（ADR 0006）。epic のタイトルを
// 書き換えたら、同じ解釈に入っている子の Parent も張り直さないと迷子になる。
func TestCreate_RepointsChildrenWhenEpicTitleChanges(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings,
		savedItem("PVTI_epic", "e1", port.KindEpic, "古い epic のタイトル"),
		savedItem("PVTI_child", "i1", port.KindIssue, "子"),
	)

	svc := newCreationService(t, gh, mappings)

	epicID, childID := "PVTI_epic", "PVTI_child"
	parent := "e1"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "新しい epic のタイトル", PreviousItemID: &epicID},
			{
				LocalID: "i1", Kind: domain.KindIssue, Title: "子",
				ParentLocalID: &parent, PreviousItemID: &childID,
			},
		},
	}

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	var parentSet string
	for _, c := range gh.calls {
		if c.op == "field" && c.itemID == "PVTI_child" && c.fieldID == "F_parent" {
			parentSet = c.text
		}
	}
	if parentSet != "新しい epic のタイトル" {
		t.Errorf("子の Parent = %q, want 新しい epic のタイトル", parentSet)
	}
}

// 手直しで kind を変えられる（ADR 0024）。更新でも Kind フィールドを張り直さないと、
// 中身と種別が食い違ったまま GitHub に残る。
func TestCreate_RepointsKindOnUpdate(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings, savedItem("PVTI_was_epic", "e1", port.KindEpic, "元は epic"))

	svc := newCreationService(t, gh, mappings)

	id := "PVTI_was_epic"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "i1", Kind: domain.KindIssue, Title: "issue に変えた", PreviousItemID: &id},
		},
	}

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	var optionID string
	for _, c := range gh.calls {
		if c.op == "field" && c.itemID == "PVTI_was_epic" && c.fieldID == "F_kind" {
			optionID = c.optionID
		}
	}
	if optionID != "O_issue" {
		t.Errorf("Kind = %q, want O_issue", optionID)
	}
}

// 子だったものを top-level に変えたら、GitHub 側の Parent 値を消す。
// 放っておくと、親を外したはずの item が古い epic にぶら下がったまま残る。
func TestCreate_ClearsParentWhenItemBecomesTopLevel(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings, savedItem("PVTI_child", "i1", port.KindIssue, "子だったもの"))

	svc := newCreationService(t, gh, mappings)

	id := "PVTI_child"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "i1", Kind: domain.KindIssue, Title: "独り立ちした", PreviousItemID: &id},
		},
	}

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	var cleared bool
	for _, c := range gh.calls {
		if c.op == "field" && c.itemID == "PVTI_child" && c.fieldID == "F_parent" && c.text == "" {
			cleared = true
		}
	}
	if !cleared {
		t.Errorf("Parent を消していない: %+v", gh.calls)
	}
}

// 新規作成では消さない。空のフィールドを空で上書きする往復が増えるだけ。
func TestCreate_DoesNotClearParentOnNewItems(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	svc := newCreationService(t, gh, &fakeMappings{})

	in := domain.Interpretation{
		Summary: "s",
		Items:   []domain.InterpretedItem{{LocalID: "i1", Kind: domain.KindIssue, Title: "新規"}},
	}

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, in, nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	for _, c := range gh.calls {
		if c.op == "field" && c.fieldID == "F_parent" {
			t.Errorf("新規なのに Parent を触っている: %+v", c)
		}
	}
}

// draft issue は書けたが、そのあとのフィールド設定で失敗した並び。
// 捨てると GitHub 側は変わったのに履歴は古いままになり、次の 3 状態判定が
// 実物と食い違う（ADR 0009 / 0026）。
func TestCreate_RecordsItemWhenFieldWriteFails(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnField: "F_kind"}
	mappings := &fakeMappings{}
	seedRun(t, gh, mappings, savedItem("PVTI_a", "e1", port.KindEpic, "前のタイトル"))

	svc := newCreationService(t, gh, mappings)

	id := "PVTI_a"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "書き換えたタイトル", PreviousItemID: &id},
		},
	}

	run, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}
	if run == nil {
		t.Fatal("run が nil。draft issue は書き換わっているのに記録が残らない")
	}
	if len(run.Items) != 1 || run.Items[0].Title != "書き換えたタイトル" {
		t.Fatalf("items = %+v, want 書き換え後の 1 件", run.Items)
	}
	if run.Items[0].Action != port.ActionUpdated {
		t.Errorf("action = %q, want %q", run.Items[0].Action, port.ActionUpdated)
	}
}
