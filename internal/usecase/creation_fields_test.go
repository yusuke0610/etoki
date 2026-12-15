package usecase_test

import (
	"errors"
	"testing"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// 種別と親を設定し終えたかを項目ごとに記録する（ADR 0139、#441）。

// fieldsOf は保存した最新の run の項目ごとの Fields を LocalID で引く。
//
// **返り値の run ではなく、保存したほうを見る。** 画面が読むのは記録で、
// 返り値だけに載せて保存し損ねる実装を通さない。
func fieldsOf(t *testing.T, mappings *fakeMappings) map[string]port.FieldsResult {
	t.Helper()

	if len(mappings.runs) == 0 {
		t.Fatal("run が保存されていない")
	}
	got := map[string]port.FieldsResult{}
	for _, it := range mappings.runs[len(mappings.runs)-1].Items {
		got[it.LocalID] = it.Fields
	}
	return got
}

// savedItemOf は保存した最新の run から LocalID の項目を引く。無ければ落とす。
func savedItemOf(t *testing.T, mappings *fakeMappings, localID string) port.SyncItem {
	t.Helper()

	if len(mappings.runs) == 0 {
		t.Fatal("run が保存されていない")
	}
	for _, it := range mappings.runs[len(mappings.runs)-1].Items {
		if it.LocalID == localID {
			return it
		}
	}
	t.Fatalf("%s が保存されていない", localID)
	return port.SyncItem{}
}

// 設定し終えた項目は set。**親のある issue も含める。** 種別の設定だけで
// set にする実装を通さない。
func TestCreate_RecordsFieldsSet(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields()}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	if _, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil); err != nil {
		t.Fatalf("Create() = %v", err)
	}

	want := map[string]port.FieldsResult{
		"e1": port.FieldsSet, "i1": port.FieldsSet, "i2": port.FieldsSet,
	}
	got := fieldsOf(t, mappings)
	for id, w := range want {
		if got[id] != w {
			t.Errorf("%s.Fields = %q, want %q", id, got[id], w)
		}
	}
}

// 種別の設定で止まった項目は、確定のまま not_set で残る。ふつうの「作成した」と
// 見分けが付かないと、種別の無い draft issue がビューから漏れても誰も気づけない。
func TestCreate_RecordsFieldsNotSetWhenKindFails(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnField: "F_kind"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	run := mappings.runs[len(mappings.runs)-1]
	if len(run.Items) != 1 {
		t.Fatalf("items = %+v, want 最初の epic の 1 件", run.Items)
	}
	if it := run.Items[0]; !it.Confirmed || it.Fields != port.FieldsNotSet {
		t.Errorf("e1 = confirmed %v / fields %q, want 確定のまま not_set", it.Confirmed, it.Fields)
	}
}

// 親の設定で止まった項目も not_set。**種別は設定できている。** 種別の設定が
// 通った時点で set にする実装を通さない。前に設定し終えた epic は set のまま。
func TestCreate_RecordsFieldsNotSetWhenParentFails(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnField: "F_parent"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	got := fieldsOf(t, mappings)
	if got["e1"] != port.FieldsSet {
		t.Errorf("e1.Fields = %q, want set（親を持たないので設定し終えている）", got["e1"])
	}
	// 確定のまま not_set。draft issue は書けているので、届いたか分からない行に
	// 落とす実装を通さない。
	if it := savedItemOf(t, mappings, "i1"); !it.Confirmed || it.Fields != port.FieldsNotSet {
		t.Errorf("i1 = confirmed %v / fields %q, want 確定のまま not_set（親の設定で止まった）", it.Confirmed, it.Fields)
	}
	if _, ok := got["i2"]; ok {
		t.Errorf("i2 が記録されている（止まったあとに進んでいる）: %+v", got)
	}
}

// 親を外した更新で、残っていた親を消せなかったものも not_set。GitHub には古い
// 親が残っていて、ビューでは前の epic の下に並び続ける。
func TestCreate_RecordsFieldsNotSetWhenClearingParentFails(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnField: "F_parent"}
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
	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), latestRunID(t, mappings), in, nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	if it := savedItemOf(t, mappings, "i1"); !it.Confirmed || it.Fields != port.FieldsNotSet {
		t.Errorf("i1 = confirmed %v / fields %q, want 確定のまま not_set", it.Confirmed, it.Fields)
	}
}

// draft issue の書き込みが届いたか分からない項目は、設定に進んでいないので
// not_set。届いたと確かめられていない行を set にすると、記録の検査
// （SaveRun と CHECK）に弾かれて run ごと残らない。
func TestCreate_RecordsFieldsNotSetWhenDraftWriteIsUnknown(t *testing.T) {
	t.Parallel()

	gh := &fakeGitHub{fields: projectFields(), failOnTitle: "決済フローの見直し"}
	mappings := &fakeMappings{}
	svc := newCreationService(t, gh, mappings)

	_, err := svc.Create(t.Context(), "board-1", "annot-1", currentContentHash(t), nil, interpretation(), nil)
	if !errors.Is(err, usecase.ErrCreationIncomplete) {
		t.Fatalf("Create() = %v, want ErrCreationIncomplete", err)
	}

	run := mappings.runs[len(mappings.runs)-1]
	if len(run.Items) != 1 {
		t.Fatalf("items = %+v, want 届いたか分からない epic の 1 件", run.Items)
	}
	if it := run.Items[0]; it.Confirmed || it.Fields != port.FieldsNotSet {
		t.Errorf("e1 = confirmed %v / fields %q, want 未確定で not_set", it.Confirmed, it.Fields)
	}
}
