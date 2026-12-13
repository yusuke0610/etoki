package domain_test

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/domain"
)

// validInterpretation は制約をすべて満たす解釈結果を返す。
//
// i2 に親がないのは意図的。epic に属さない単独の issue は誤りではない。
func validInterpretation() domain.Interpretation {
	return domain.Interpretation{
		Summary: "決済まわりの課題出し。カード決済と返金の 2 系統に分かれている。",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "決済フローの見直し", Body: "全体の方針"},
			{LocalID: "i1", Kind: domain.KindIssue, Title: "カード決済のエラー処理", ParentLocalID: ptr("e1")},
			{LocalID: "i2", Kind: domain.KindIssue, Title: "返金導線の整理"},
		},
	}
}

// errorFields は検証エラーの Field を出た順に返す。
func errorFields(t *testing.T, err error) []string {
	t.Helper()

	var errs domain.ValidationErrors
	if !errors.As(err, &errs) {
		t.Fatalf("ValidationErrors ではない: %#v", err)
	}

	fields := make([]string, len(errs))
	for i, e := range errs {
		fields[i] = e.Field
	}
	return fields
}

func TestParseInterpretation(t *testing.T) {
	t.Parallel()

	t.Run("2 階層の出力を読める", func(t *testing.T) {
		t.Parallel()

		raw := []byte(`{
			"summary": "決済まわりの課題出し",
			"items": [
				{"localId": "e1", "kind": "epic", "title": "決済フローの見直し", "body": "全体の方針", "parentLocalId": null},
				{"localId": "i1", "kind": "issue", "title": "カード決済のエラー処理", "body": "", "parentLocalId": "e1"}
			]
		}`)

		in, err := domain.ParseInterpretation(raw, nil)
		if err != nil {
			t.Fatalf("ParseInterpretation() = %v", err)
		}

		if in.Summary != "決済まわりの課題出し" {
			t.Errorf("Summary = %q", in.Summary)
		}
		if len(in.Items) != 2 {
			t.Fatalf("len(Items) = %d, want 2", len(in.Items))
		}
		if in.Items[0].ParentLocalID != nil {
			t.Errorf("Items[0].ParentLocalID = %q, want nil", *in.Items[0].ParentLocalID)
		}
		if in.Items[1].ParentLocalID == nil || *in.Items[1].ParentLocalID != "e1" {
			t.Errorf("Items[1].ParentLocalID = %v, want \"e1\"", in.Items[1].ParentLocalID)
		}
	})

	t.Run("parentLocalId を省いた出力は親なしとして読む", func(t *testing.T) {
		t.Parallel()

		raw := []byte(`{"summary": "s", "items": [{"localId": "e1", "kind": "epic", "title": "t", "body": ""}]}`)

		in, err := domain.ParseInterpretation(raw, nil)
		if err != nil {
			t.Fatalf("ParseInterpretation() = %v", err)
		}
		if in.Items[0].ParentLocalID != nil {
			t.Errorf("ParentLocalID = %q, want nil", *in.Items[0].ParentLocalID)
		}
	})

	// 綴り間違いを素通しにすると、親子関係が黙って失われる。
	t.Run("未知のフィールドを誤りとして扱う", func(t *testing.T) {
		t.Parallel()

		raw := []byte(`{"summary": "s", "items": [{"localId": "i1", "kind": "issue", "title": "t", "parentId": "e1"}]}`)

		if _, err := domain.ParseInterpretation(raw, nil); err == nil {
			t.Fatal("ParseInterpretation() = nil, want error")
		}
	})

	// 作るものが無い、は LLM の読みとして正しい答え（ADR 0103）。
	t.Run("items を空の配列にした出力は、作るものは無いという答えとして読む", func(t *testing.T) {
		t.Parallel()

		raw := []byte(`{"summary": "感想のメモで、作るものは見当たりません", "items": []}`)

		in, err := domain.ParseInterpretation(raw, nil)
		if err != nil {
			t.Fatalf("ParseInterpretation() = %v", err)
		}
		if in.Summary != "感想のメモで、作るものは見当たりません" {
			t.Errorf("Summary = %q", in.Summary)
		}
		if in.Items == nil || len(in.Items) != 0 {
			t.Errorf("Items = %#v, want 空の配列", in.Items)
		}
	})

	// 書き忘れを「作るものは無い」と取り違えない。答えるなら [] と書かせる。
	for name, raw := range map[string]string{
		"items が無い":    `{"summary": "s"}`,
		"items が null": `{"summary": "s", "items": null}`,
	} {
		t.Run(name+"出力を誤りとして扱い、[] の書き方を言う", func(t *testing.T) {
			t.Parallel()

			_, err := domain.ParseInterpretation([]byte(raw), nil)
			if err == nil {
				t.Fatal("ParseInterpretation() = nil, want error")
			}
			if !strings.Contains(err.Error(), "items") || !strings.Contains(err.Error(), "[]") {
				t.Errorf("err = %q, items と [] の書き方を言っていない", err)
			}
		})
	}

	t.Run("JSON の後ろに続く出力を誤りとして扱う", func(t *testing.T) {
		t.Parallel()

		raw := []byte(`{"summary": "s", "items": []} 以上が解釈結果です。`)

		if _, err := domain.ParseInterpretation(raw, nil); err == nil {
			t.Fatal("ParseInterpretation() = nil, want error")
		}
	})

	t.Run("壊れた JSON を誤りとして扱う", func(t *testing.T) {
		t.Parallel()

		if _, err := domain.ParseInterpretation([]byte(`{"summary":`), nil); err == nil {
			t.Fatal("ParseInterpretation() = nil, want error")
		}
	})
}

// JSON として読めなかった出力は、どこから読めないのかを出力の抜粋で言う（#445）。
//
// encoding/json の文言は不正な 1 バイトを 1 文字として出すので、「こ」の先頭の
// 0xE3 が 'ã' に化ける。同じ文が「詳細」と再送の指摘の両方に載る。
func TestParseInterpretation_DescribesUnreadableOutput(t *testing.T) {
	t.Parallel()

	// 抜粋は 40 文字。39 文字の「あ」のあとに 40 文字目の「い」を置き、41 文字目の
	// 「う」が切られることで、数える単位が rune であることと境界の両側を見る。
	forty := strings.Repeat("あ", 39) + "い"

	tests := map[string]struct {
		raw  string
		want string
	}{
		"文章だけが返ったら、先頭を添えて JSON ではないと言う": {
			raw:  "この図には決済まわりの課題が 3 つ描かれています。",
			want: "parse interpretation: 出力が JSON ではありません（先頭: 「この図には決済まわりの課題が 3 つ描かれています。」）",
		},
		"40 文字ちょうどなら切らない": {
			raw:  forty,
			want: "parse interpretation: 出力が JSON ではありません（先頭: 「" + forty + "」）",
		},
		"41 文字なら 40 文字で切り、切ったことを示す": {
			raw:  forty + "う",
			want: "parse interpretation: 出力が JSON ではありません（先頭: 「" + forty + "…」）",
		},
		// JSON の空白は読み飛ばされるので、先頭として見せるのはその後ろから。
		"先頭の空白は抜粋に入れない": {
			raw:  " \n\tこの図には",
			want: "parse interpretation: 出力が JSON ではありません（先頭: 「この図には」）",
		},
		// 改行をそのまま載せると、再送の指摘の箇条書きが途中で割れる。全角の空白は
		// 文章の一部なので書き直さない。
		"改行とタブは書き直し、全角の空白は残す": {
			raw:  "見出し\n　本文\tです",
			want: `parse interpretation: 出力が JSON ではありません（先頭: 「見出し\n　本文\tです」）`,
		},
		// encoding/json は true の綴りの途中（'h'）で失敗する。失敗した場所から
		// 見せると、文章が「his diagram」と欠けて見える。
		"英語の文章も先頭から見せる": {
			raw:  "this diagram has three items.",
			want: "parse interpretation: 出力が JSON ではありません（先頭: 「this diagram has three items.」）",
		},
		// 文字列の中の " をエスケープし忘れると、閉じたあとの「は」で失敗する。
		"JSON の途中で読めなくなったら、読めなくなった所から見せる": {
			raw: `{"summary":"s","items":[{"localId":"i1","kind":"issue","title":"t",` +
				`"body":"彼は"はい"と言った","parentLocalId":null}]}`,
			want: `parse interpretation: 出力の途中から JSON として読めません（「はい"と言った","parentLocalId":null}]}」から）`,
		},
		// 読めなくなった所は、先頭の空白も数えた位置で決まる。
		"先頭に空白があっても、読めなくなった所から見せる": {
			raw:  "  \n" + `{"summary": この図には}`,
			want: "parse interpretation: 出力の途中から JSON として読めません（「この図には}」から）",
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			_, err := domain.ParseInterpretation([]byte(tt.raw), nil)
			if err == nil {
				t.Fatal("ParseInterpretation() = nil, want error")
			}
			if got := err.Error(); got != tt.want {
				t.Errorf("err =\n%s\nwant\n%s", got, tt.want)
			}
		})
	}
}

func TestInterpretation_Validate_Valid(t *testing.T) {
	t.Parallel()

	for _, g := range []domain.Granularity{domain.GranularityAuto, domain.GranularityEpic} {
		if err := validInterpretation().Validate(g); err != nil {
			t.Errorf("Validate(%q) = %v, want nil", g, err)
		}
	}
}

// body は複数行が正しい。title の検査を body まで広げない。
func TestInterpretation_Validate_AllowsMultilineBody(t *testing.T) {
	t.Parallel()

	in := validInterpretation()
	in.Items[0].Body = "## 背景\n\n決済の失敗が続いている。\r\n原因は 2 つある。"

	if err := in.Validate(domain.GranularityAuto); err != nil {
		t.Errorf("Validate() = %v, want nil", err)
	}
}

func TestInterpretation_Validate_ItemRules(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name string
		// mutate は妥当な解釈結果を壊す。
		mutate func(*domain.Interpretation)
		// wantFields は報告されてほしい Field。順不同で照合する。
		wantFields []string
	}{
		{
			name:       "summary が空",
			mutate:     func(in *domain.Interpretation) { in.Summary = "  \n " },
			wantFields: []string{"summary"},
		},
		{
			name:       "kind が epic でも issue でもない",
			mutate:     func(in *domain.Interpretation) { in.Items[0].Kind = "project" },
			wantFields: []string{"items[0].kind"},
		},
		{
			name:       "kind が空",
			mutate:     func(in *domain.Interpretation) { in.Items[0].Kind = "" },
			wantFields: []string{"items[0].kind"},
		},
		{
			name:       "title が空白だけ",
			mutate:     func(in *domain.Interpretation) { in.Items[1].Title = "   " },
			wantFields: []string{"items[1].title"},
		},
		{
			// draft issue のタイトルは 1 行として扱われる場所が多く、どう
			// 折り返るかは GitHub 側の都合。作ってからは取り返せない（ADR 0009）。
			name:       "title に改行が入っている",
			mutate:     func(in *domain.Interpretation) { in.Items[1].Title = "カード決済\nのエラー処理" },
			wantFields: []string{"items[1].title"},
		},
		{
			// normalizeTitle が \r\n と \r を \n に畳んでから見る。改行コードの
			// 違いで通り抜ける穴を残さない。
			name:       "title の改行が CRLF",
			mutate:     func(in *domain.Interpretation) { in.Items[1].Title = "カード決済\r\nのエラー処理" },
			wantFields: []string{"items[1].title"},
		},
		{
			name:       "title の改行が CR",
			mutate:     func(in *domain.Interpretation) { in.Items[1].Title = "カード決済\rのエラー処理" },
			wantFields: []string{"items[1].title"},
		},
		{
			// 空と改行は別の指摘。前後の改行だけを削って通すと、LLM が
			// 出したものと違うタイトルで作ることになる。
			name:       "title が前後の改行だけを含む",
			mutate:     func(in *domain.Interpretation) { in.Items[1].Title = "\nカード決済\n" },
			wantFields: []string{"items[1].title"},
		},
		{
			name:       "localId が空",
			mutate:     func(in *domain.Interpretation) { in.Items[2].LocalID = "" },
			wantFields: []string{"items[2].localId"},
		},
		{
			name:       "localId が重複している",
			mutate:     func(in *domain.Interpretation) { in.Items[2].LocalID = "i1" },
			wantFields: []string{"items[2].localId"},
		},
		{
			name:       "parentLocalId の指す localId がない",
			mutate:     func(in *domain.Interpretation) { in.Items[1].ParentLocalID = ptr("e9") },
			wantFields: []string{"items[1].parentLocalId"},
		},
		{
			name:       "自分自身を親にしている",
			mutate:     func(in *domain.Interpretation) { in.Items[1].ParentLocalID = ptr("i1") },
			wantFields: []string{"items[1].parentLocalId"},
		},
		{
			name:       "epic が親を持っている",
			mutate:     func(in *domain.Interpretation) { in.Items[0].ParentLocalID = ptr("i1") },
			wantFields: []string{"items[0].parentLocalId"},
		},
		{
			// 階層は epic ← issue の 1 本だけ（ADR 0006）。
			name:       "issue を親にしている",
			mutate:     func(in *domain.Interpretation) { in.Items[2].ParentLocalID = ptr("i1") },
			wantFields: []string{"items[2].parentLocalId"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			in := validInterpretation()
			tt.mutate(&in)

			err := in.Validate(domain.GranularityAuto)
			if err == nil {
				t.Fatal("Validate() = nil, want error")
			}

			got := errorFields(t, err)
			for _, want := range tt.wantFields {
				if !slices.Contains(got, want) {
					t.Errorf("Field %q が報告されていない: %v", want, got)
				}
			}
			if len(got) != len(tt.wantFields) {
				t.Errorf("報告された Field = %v, want %v", got, tt.wantFields)
			}
		})
	}
}

// 中身が改行だけの title は「空」として弾く。**空の検査を改行の検査より先に
// 置いている。** 改行を落とすと何も残らないので、「1 行にまとめてください」は
// 直しようのない指示になる（ADR 0029）。直す道が残るのは「タイトルを書く」の
// ほうなので、そちらの指摘文を出す。
func TestInterpretation_Validate_TitleOfOnlyLineBreaksIsEmpty(t *testing.T) {
	t.Parallel()

	for _, title := range []string{"\n", "\r", "\r\n", " \n\t"} {
		in := validInterpretation()
		in.Items[1].Title = title

		err := in.Validate(domain.GranularityAuto)
		if err == nil {
			t.Fatalf("Validate() = nil, want error（title = %q）", title)
		}

		got := errorRules(t, err)
		if !slices.Contains(got, domain.RuleTitle) {
			t.Errorf("title = %q の Rule = %v, want %v を含む", title, got, domain.RuleTitle)
		}
		if slices.Contains(got, domain.RuleTitleSingleLine) {
			t.Errorf("title = %q の Rule = %v, want %v を含まない",
				title, got, domain.RuleTitleSingleLine)
		}
	}
}

// 粒度はプロンプトでも指示するが、LLM が従う保証はないので構造で守る。
// 長さの上限は GitHub が課すもので、超えると作成が途中で止まり、そこまでに
// 作った draft issue だけが消せないまま残る（ADR 0009）。**境界を跨いで見る。**
// 「長すぎる」だけを見ると、上限ちょうどを弾く実装でも通る。
func TestInterpretation_Validate_Length(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		title string
		body  string
		want  domain.RuleID
	}{
		{
			name:  "title が上限ちょうど",
			title: strings.Repeat("あ", domain.MaxTitleRunes),
		},
		{
			name:  "title が 1 文字超過",
			title: strings.Repeat("あ", domain.MaxTitleRunes+1),
			want:  domain.RuleTitleLength,
		},
		{
			name: "body が上限ちょうど",
			body: strings.Repeat("あ", domain.MaxBodyRunes),
		},
		{
			name: "body が 1 文字超過",
			body: strings.Repeat("あ", domain.MaxBodyRunes+1),
			want: domain.RuleBodyLength,
		},
		{
			// 数えるのはコードポイント。UTF-8 のバイト数で数えると、日本語の
			// title が上限の 3 分の 1 で弾かれる。
			name:  "多バイト文字でもバイト数では数えない",
			title: strings.Repeat("🙂", domain.MaxTitleRunes),
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			in := validInterpretation()
			if tt.title != "" {
				in.Items[0].Title = tt.title
			}
			if tt.body != "" {
				in.Items[0].Body = tt.body
			}

			err := in.Validate(domain.GranularityAuto)
			if tt.want == "" {
				if err != nil {
					t.Fatalf("Validate() = %v, want nil", err)
				}
				return
			}

			if err == nil {
				t.Fatalf("Validate() = nil, want error")
			}
			if got := errorRules(t, err); !slices.Contains(got, tt.want) {
				t.Errorf("Rule = %v, want %v を含む", got, tt.want)
			}
		})
	}
}

func TestInterpretation_Validate_Granularity(t *testing.T) {
	t.Parallel()

	t.Run("issue 指定なら epic を作れない", func(t *testing.T) {
		t.Parallel()

		err := validInterpretation().Validate(domain.GranularityIssue)
		if err == nil {
			t.Fatal("Validate() = nil, want error")
		}
		if got := errorFields(t, err); !slices.Contains(got, "items[0].kind") {
			t.Errorf("報告された Field = %v", got)
		}
	})

	t.Run("issue 指定で issue だけなら通る", func(t *testing.T) {
		t.Parallel()

		in := domain.Interpretation{
			Summary: "返金導線の整理",
			Items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "返金導線の整理"},
			},
		}
		if err := in.Validate(domain.GranularityIssue); err != nil {
			t.Errorf("Validate() = %v, want nil", err)
		}
	})

	t.Run("epic 指定なのに epic がない", func(t *testing.T) {
		t.Parallel()

		in := domain.Interpretation{
			Summary: "返金導線の整理",
			Items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "返金導線の整理"},
			},
		}

		err := in.Validate(domain.GranularityEpic)
		if err == nil {
			t.Fatal("Validate() = nil, want error")
		}
		if got := errorFields(t, err); !slices.Contains(got, "items") {
			t.Errorf("報告された Field = %v", got)
		}
	})

	t.Run("指定なしなら粒度の制約を課さない", func(t *testing.T) {
		t.Parallel()

		if err := validInterpretation().Validate(domain.GranularityAuto); err != nil {
			t.Errorf("Validate() = %v, want nil", err)
		}
	})
}

// 作るものは無い、はどの粒度でも答えになる（ADR 0103）。粒度は「作るならこの
// 単位で」という指定で、作るものがあることまでは言っていない。epic 指定で空を
// 弾くと、作るものが無い囲みから epic を作り出させることになる。
func TestInterpretation_Validate_AcceptsNoItems(t *testing.T) {
	t.Parallel()

	for _, g := range []domain.Granularity{
		domain.GranularityAuto, domain.GranularityIssue, domain.GranularityEpic,
	} {
		in := domain.Interpretation{Summary: "感想のメモで、作るものは見当たりません", Items: []domain.InterpretedItem{}}
		if err := in.Validate(g); err != nil {
			t.Errorf("Validate(%q) = %v, want nil", g, err)
		}
	}
}

// 最初の 1 件で打ち切ると、LLM は 1 往復で 1 箇所しか直せない（ADR 0005）。
func TestInterpretation_Validate_CollectsAllErrors(t *testing.T) {
	t.Parallel()

	in := domain.Interpretation{
		Summary: "",
		Items: []domain.InterpretedItem{
			{LocalID: "", Kind: "project", Title: ""},
			{LocalID: "i1", Kind: domain.KindIssue, Title: "返金導線の整理", ParentLocalID: ptr("e9")},
		},
	}

	err := in.Validate(domain.GranularityEpic)
	if err == nil {
		t.Fatal("Validate() = nil, want error")
	}

	want := []string{
		"summary",
		"items[0].kind",
		"items[0].title",
		"items[0].localId",
		"items[1].parentLocalId",
		"items", // epic 指定なのに epic がない
	}

	got := errorFields(t, err)
	for _, w := range want {
		if !slices.Contains(got, w) {
			t.Errorf("Field %q が報告されていない: %v", w, got)
		}
	}
	if len(got) != len(want) {
		t.Errorf("報告件数 = %d, want %d (%v)", len(got), len(want), got)
	}
}

func TestValidationErrors_Error(t *testing.T) {
	t.Parallel()

	errs := domain.ValidationErrors{
		{Field: "summary", Message: "説明を入れてください"},
		{Field: "items[0].title", Message: "title を空にはできません"},
	}

	want := "summary: 説明を入れてください\nitems[0].title: title を空にはできません"
	if got := errs.Error(); got != want {
		t.Errorf("Error() = %q, want %q", got, want)
	}
}

func TestItemKind_Valid(t *testing.T) {
	t.Parallel()

	tests := map[domain.ItemKind]bool{
		domain.KindEpic:  true,
		domain.KindIssue: true,
		"":               false,
		"project":        false,
		"Epic":           false,
	}

	for k, want := range tests {
		if got := k.Valid(); got != want {
			t.Errorf("ItemKind(%q).Valid() = %t, want %t", k, got, want)
		}
	}
}

// 対応づけの解決（ADR 0026）。
//
// LLM には `p1` のような短い ref を出させ、境界へ出るのは解決済みの item ID に
// する。node ID は長く不透明で、復唱させると取り違える。
func TestParseInterpretation_ResolvesPreviousRefs(t *testing.T) {
	t.Parallel()

	previous := []domain.PreviousItem{
		{Ref: "p1", ItemID: "PVTI_a", Kind: domain.KindEpic, Title: "決済基盤", Body: "入口"},
		{Ref: "p2", ItemID: "PVTI_b", Kind: domain.KindIssue, Title: "カード決済", Body: ""},
	}

	item := func(localID string, ref string) string {
		if ref == "" {
			return `{"localId":"` + localID + `","kind":"issue","title":"t","body":"",` +
				`"parentLocalId":null,"previousRef":null}`
		}
		return `{"localId":"` + localID + `","kind":"issue","title":"t","body":"",` +
			`"parentLocalId":null,"previousRef":"` + ref + `"}`
	}
	doc := func(items ...string) []byte {
		return []byte(`{"summary":"s","items":[` + strings.Join(items, ",") + `]}`)
	}

	t.Run("既知の ref は item ID に解決される", func(t *testing.T) {
		t.Parallel()

		in, err := domain.ParseInterpretation(doc(item("i1", "p2")), previous)
		if err != nil {
			t.Fatalf("ParseInterpretation() = %v", err)
		}
		if in.Items[0].PreviousItemID == nil {
			t.Fatal("previousItemId が nil のまま")
		}
		if got := *in.Items[0].PreviousItemID; got != "PVTI_b" {
			t.Errorf("previousItemId = %q, want PVTI_b", got)
		}
	})

	// 新しく作るほうが取り返しがつく。既定はこちら。
	t.Run("ref が無ければ新規のまま", func(t *testing.T) {
		t.Parallel()

		in, err := domain.ParseInterpretation(doc(item("i1", "")), previous)
		if err != nil {
			t.Fatalf("ParseInterpretation() = %v", err)
		}
		if in.Items[0].PreviousItemID != nil {
			t.Errorf("previousItemId = %v, want nil", *in.Items[0].PreviousItemID)
		}
	})

	// 綴り間違いはそのまま修正指示になって再送で直る（ADR 0005）。
	t.Run("未知の ref は検証エラー", func(t *testing.T) {
		t.Parallel()

		_, err := domain.ParseInterpretation(doc(item("i1", "p9")), previous)

		var verrs domain.ValidationErrors
		if !errors.As(err, &verrs) {
			t.Fatalf("ParseInterpretation() = %v, want ValidationErrors", err)
		}
		if !strings.Contains(verrs.Error(), "p9") {
			t.Errorf("どの ref が問題かが読めない: %s", verrs.Error())
		}
	})

	// 1 つの draft issue を 2 件で奪い合えない。通すと、あとに処理したほうの
	// 内容だけが残り、もう片方は「作ったつもり」で消える。
	t.Run("同じ ref を 2 件が指すと検証エラー", func(t *testing.T) {
		t.Parallel()

		_, err := domain.ParseInterpretation(doc(item("i1", "p1"), item("i2", "p1")), previous)

		var verrs domain.ValidationErrors
		if !errors.As(err, &verrs) {
			t.Fatalf("ParseInterpretation() = %v, want ValidationErrors", err)
		}
	})

	// 前回ぶんを渡していない解釈で ref が出てきたら、モデルが作り話をしている。
	t.Run("前回ぶんが無いのに ref があれば検証エラー", func(t *testing.T) {
		t.Parallel()

		_, err := domain.ParseInterpretation(doc(item("i1", "p1")), nil)

		var verrs domain.ValidationErrors
		if !errors.As(err, &verrs) {
			t.Fatalf("ParseInterpretation() = %v, want ValidationErrors", err)
		}
	})

	t.Run("前回ぶんが無く ref も無ければ全件新規", func(t *testing.T) {
		t.Parallel()

		in, err := domain.ParseInterpretation(doc(item("i1", ""), item("i2", "")), nil)
		if err != nil {
			t.Fatalf("ParseInterpretation() = %v", err)
		}
		for _, it := range in.Items {
			if it.PreviousItemID != nil {
				t.Errorf("%s が新規になっていない", it.LocalID)
			}
		}
	})
}

// 作成のリクエストは画面から送られてくるので、解釈の出口を通らない。
// 取り合いは Validate 側でも見る必要がある。
func TestValidate_RejectsDuplicatePreviousItemID(t *testing.T) {
	t.Parallel()

	id := "PVTI_a"
	in := domain.Interpretation{
		Summary: "s",
		Items: []domain.InterpretedItem{
			{LocalID: "i1", Kind: domain.KindIssue, Title: "t", PreviousItemID: &id},
			{LocalID: "i2", Kind: domain.KindIssue, Title: "t", PreviousItemID: &id},
		},
	}

	var verrs domain.ValidationErrors
	if err := in.Validate(domain.GranularityAuto); !errors.As(err, &verrs) {
		t.Fatalf("Validate() = %v, want ValidationErrors", err)
	}
}

// 親に GitHub にある epic を指す parentItemId（ADR 0134）は、画面と API を直接
// 叩く経路でだけ来る。指す先がその注釈の epic かはユースケース層が畳み込みと
// 照らす。ここで見るのは、入力だけで決まる組み合わせ。
func TestValidate_ParentItemID(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		items []domain.InterpretedItem
		// wantField は報告されてほしい Field。空ならエラーなしを期待する。
		wantField string
	}{
		{
			name: "issue が GitHub にある epic を指す",
			items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t", ParentItemID: ptr("PVTI_e")},
			},
		},
		{
			// 階層は 2 段だけ（ADR 0006）。どちらの欄で指しても epic は親を持てない。
			name: "epic に parentItemId",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t", ParentItemID: ptr("PVTI_e")},
			},
			wantField: "items[0].parentItemId",
		},
		{
			// どちらの親を書けばよいのかが決まらない。片方を黙って捨てない。
			name: "parentLocalId と同時に持つ",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t1"},
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t2", ParentLocalID: ptr("e1"), ParentItemID: ptr("PVTI_e")},
			},
			wantField: "items[1].parentItemId",
		},
		{
			name: "空文字",
			items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t", ParentItemID: ptr("")},
			},
			wantField: "items[0].parentItemId",
		},
		{
			// 同じリクエストで書き換える epic は parentLocalId で指す。
			// parentItemId で指すと、子の Parent に書き換える前のタイトルが入る。
			// 書き換える項目が後ろに並んでいても弾く（順に依らない）。
			name: "同じリクエストで書き換える epic を指す",
			items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t1", ParentItemID: ptr("PVTI_e")},
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t2", PreviousItemID: ptr("PVTI_e")},
			},
			wantField: "items[0].parentItemId",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			err := domain.Interpretation{Summary: "s", Items: tt.items}.Validate(domain.GranularityAuto)
			if tt.wantField == "" {
				if err != nil {
					t.Fatalf("Validate() = %v, want nil", err)
				}
				return
			}

			var verrs domain.ValidationErrors
			if !errors.As(err, &verrs) {
				t.Fatalf("Validate() = %v, want ValidationErrors", err)
			}
			if len(verrs) != 1 {
				t.Fatalf("エラーが %d 件: %v（1 件を期待）", len(verrs), verrs)
			}
			if verrs[0].Field != tt.wantField || verrs[0].Rule != domain.RuleParentItemID {
				t.Errorf("got (%s, %s), want (%s, %s)", verrs[0].Field, verrs[0].Rule, tt.wantField, domain.RuleParentItemID)
			}
		})
	}
}

// 粒度 epic の注釈でも、GitHub にある epic の子だけを送れる（ADR 0134）。作れた
// epic を書き換えずに子だけ送り直すのがこの欄の目的で、弾くと epic を書き換える
// しか道が無くなる。親の無い issue だけなら、これまでどおり弾く。
func TestValidate_GranularityEpicCountsParentItemID(t *testing.T) {
	t.Parallel()

	ok := domain.Interpretation{Summary: "s", Items: []domain.InterpretedItem{
		{LocalID: "i1", Kind: domain.KindIssue, Title: "t", ParentItemID: ptr("PVTI_e")},
	}}
	if err := ok.Validate(domain.GranularityEpic); err != nil {
		t.Errorf("Validate() = %v, want nil", err)
	}

	ng := domain.Interpretation{Summary: "s", Items: []domain.InterpretedItem{
		{LocalID: "i1", Kind: domain.KindIssue, Title: "t"},
	}}
	if got := errorRules(t, ng.Validate(domain.GranularityEpic)); !slices.Equal(got, []domain.RuleID{domain.RuleGranularityEpic}) {
		t.Errorf("rules = %v, want [granularityEpic]", got)
	}
}

// 親は epic のタイトル文字列で指す（ADR 0006）。同名の epic が並ぶと、その配下は
// GitHub 上で 1 つにまとまり、どちらの子なのか区別が付かなくなる。エラーにならず
// 作成は最後まで通り、draft issue は削除できないので気づいた時点では取り返せない。
// **作る前に弾く。**
func TestInterpretation_Validate_RejectsDuplicateEpicTitle(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		items []domain.InterpretedItem
		// wantFields は報告されてほしい Field。nil ならエラーなしを期待する。
		wantFields []string
	}{
		{
			name: "同じタイトルの epic が 2 件",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "認証"},
			},
			wantFields: []string{"items[1].title"},
		},
		{
			// Parent には生の title が入るので GitHub 上では別文字列になるが、
			// 人には見分けが付かない。「なぜか 2 つある」は同じように起きる。
			name: "前後の空白だけが違う epic",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "  認証  "},
			},
			wantFields: []string{"items[1].title"},
		},
		{
			// 合成済みと結合文字。入力方式が違うだけで表示は同じ。
			// ComputeContentHash が NFC で揃えているのと同じ扱いにする。
			name: "Unicode の正規化形だけが違う epic",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "ガード"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "ガード"},
			},
			wantFields: []string{"items[1].title"},
		},
		{
			// 改行を含む title はそもそも通らない（RuleTitleSingleLine）ので、
			// 重複判定まで届かない。**2 件とも自分の改行で弾かれる。**
			// 重複として 1 件だけ報告する形にすると、先に直すべき改行が
			// 修正指示から落ちる。
			name: "改行だけが違う epic は重複より先に改行で弾かれる",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証\r\n方式"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "認証\n方式"},
			},
			wantFields: []string{"items[0].title", "items[1].title"},
		},
		{
			// 行の途中の空白は見分けが付く。畳むと壊れないものを弾くことになる。
			name: "行の途中の空白だけが違う epic",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証 方式"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "認証方式"},
			},
		},
		{
			// 3 件目も 1 件目と衝突する。最初の 1 件で打ち切ると、LLM は
			// 1 往復で 1 箇所しか直せない（ADR 0005）。
			name: "同じタイトルの epic が 3 件",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "e3", Kind: domain.KindEpic, Title: "認証"},
			},
			wantFields: []string{"items[1].title", "items[2].title"},
		},
		{
			// issue は親として指されない。同名でも構造は壊れないので弾かない。
			name: "同じタイトルの issue が 2 件",
			items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "ログイン"},
				{LocalID: "i2", Kind: domain.KindIssue, Title: "ログイン"},
			},
		},
		{
			name: "epic と issue が同じタイトル",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "i1", Kind: domain.KindIssue, Title: "認証"},
			},
		},
		{
			// 見分けが付くうえ、GitHub 側でも別文字列。畳むと壊れないものを弾く。
			name: "大文字小文字だけが違う epic",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "API 設計"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "api 設計"},
			},
		},
		{
			// NFKC まで掛ければ同一視されるが、正規化は NFC で止める。
			name: "全角半角だけが違う epic",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "API 設計"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "ＡＰＩ 設計"},
			},
		},
		{
			// 空のタイトルは title 自体の指摘で出る。重複としても報告すると、
			// 元を 1 箇所直せば消える指摘が修正指示に混ざる。
			name: "タイトルが空の epic が 2 件",
			items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: ""},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "   "},
			},
			wantFields: []string{"items[0].title", "items[1].title"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			in := domain.Interpretation{Summary: "この囲みの解釈", Items: tt.items}

			err := in.Validate(domain.GranularityAuto)
			if tt.wantFields == nil {
				if err != nil {
					t.Fatalf("Validate() = %v, want nil", err)
				}
				return
			}

			if err == nil {
				t.Fatal("Validate() = nil, want error")
			}
			got := errorFields(t, err)
			if !slices.Equal(got, tt.wantFields) {
				t.Errorf("報告された Field = %v, want %v", got, tt.wantFields)
			}
		})
	}
}

// 重複の指摘は、どちらと衝突しているのかが読み取れる文にする。この文は
// そのまま LLM への修正指示になる（buildRetryMessage）。
func TestInterpretation_Validate_DuplicateEpicTitleMessage(t *testing.T) {
	t.Parallel()

	in := domain.Interpretation{
		Summary: "この囲みの解釈",
		Items: []domain.InterpretedItem{
			{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
			{LocalID: "e2", Kind: domain.KindEpic, Title: "認証"},
		},
	}

	var verrs domain.ValidationErrors
	if err := in.Validate(domain.GranularityAuto); !errors.As(err, &verrs) {
		t.Fatalf("Validate() = %v, want ValidationErrors", err)
	}
	if len(verrs) != 1 {
		t.Fatalf("報告された件数 = %d, want 1 (%v)", len(verrs), verrs)
	}

	// 衝突した相手を localId で名指しする。タイトルだけを出すと、同じ文字列が
	// 並ぶ出力の中でどれを直せばよいかが決まらない。
	for _, want := range []string{`"認証"`, `"e1"`} {
		if !strings.Contains(verrs[0].Message, want) {
			t.Errorf("Message に %s が含まれていない: %q", want, verrs[0].Message)
		}
	}
}

// manyItems は上限の検査だけを破る項目を n 件作る。
//
// **ほかの制約は満たす。** 満たさないと、件数の上限を見ていない実装でも
// 別の指摘で緑になり、この制約に到達したかを見分けられなくなる。
func manyItems(n int) []domain.InterpretedItem {
	items := make([]domain.InterpretedItem, 0, n)
	for i := range n {
		items = append(items, domain.InterpretedItem{
			LocalID: fmt.Sprintf("i%d", i),
			Kind:    domain.KindIssue,
			Title:   fmt.Sprintf("t%d", i),
		})
	}
	return items
}

// errorRules は検証エラーが名乗った制約を出た順に返す。
func errorRules(t *testing.T, err error) []domain.RuleID {
	t.Helper()

	var errs domain.ValidationErrors
	if !errors.As(err, &errs) {
		t.Fatalf("ValidationErrors ではない: %#v", err)
	}

	rules := make([]domain.RuleID, len(errs))
	for i, e := range errs {
		rules[i] = e.Rule
	}
	return rules
}

// 検査と LLM への指示が食い違わないことを固定する。
//
// **これが落ちるのは、検査を足してプロンプトに書かなかったとき（またはその逆）。**
// 指示していない制約で弾くと、LLM は直しようのない再送を繰り返す。逆に、検査の
// 無い制約を指示すると、守らせるつもりの無いことを指示していることになる。
//
// 固定できないもの: 既存の RuleID を使い回して、その指示文が実際には覆っていない
// 検査を足す経路。文の意味までは機械で見られない。
func TestRules_MatchValidation(t *testing.T) {
	t.Parallel()

	// 制約ごとに、それを破る解釈結果。**Rules に足したらここにも足す。**
	broken := map[domain.RuleID]struct {
		in domain.Interpretation
		g  domain.Granularity
	}{
		domain.RuleSummary: {in: domain.Interpretation{
			Items: []domain.InterpretedItem{{LocalID: "e1", Kind: domain.KindEpic, Title: "t"}},
		}},
		domain.RuleItemsCount: {in: domain.Interpretation{Summary: "s", Items: manyItems(domain.MaxItems + 1)}},
		domain.RuleKind: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{{LocalID: "x1", Kind: "project", Title: "t"}},
		}},
		domain.RuleTitle: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{{LocalID: "e1", Kind: domain.KindEpic, Title: "  "}},
		}},
		domain.RuleTitleSingleLine: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{{LocalID: "e1", Kind: domain.KindEpic, Title: "認証\nの見直し"}},
		}},
		domain.RuleTitleLength: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{{
				LocalID: "e1", Kind: domain.KindEpic,
				Title: strings.Repeat("あ", domain.MaxTitleRunes+1),
			}},
		}},
		domain.RuleBodyLength: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{{
				LocalID: "e1", Kind: domain.KindEpic, Title: "t",
				Body: strings.Repeat("あ", domain.MaxBodyRunes+1),
			}},
		}},
		domain.RuleEpicTitleUnique: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "認証"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "認証"},
			},
		}},
		domain.RuleLocalID: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{{LocalID: "", Kind: domain.KindEpic, Title: "t"}},
		}},
		domain.RuleLocalIDUnique: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t1"},
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t2"},
			},
		}},
		domain.RuleEpicHasNoParent: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t1"},
				{LocalID: "e2", Kind: domain.KindEpic, Title: "t2", ParentLocalID: ptr("e1")},
			},
		}},
		domain.RuleParentExists: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t", ParentLocalID: ptr("e9")},
			},
		}},
		domain.RuleParentIsEpic: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t1"},
				{LocalID: "i2", Kind: domain.KindIssue, Title: "t2", ParentLocalID: ptr("i1")},
			},
		}},
		domain.RulePreviousItemID: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t1", PreviousItemID: ptr("PVTI_a")},
				{LocalID: "i2", Kind: domain.KindIssue, Title: "t2", PreviousItemID: ptr("PVTI_a")},
			},
		}},
		domain.RuleParentItemID: {in: domain.Interpretation{Summary: "s",
			Items: []domain.InterpretedItem{
				{LocalID: "e1", Kind: domain.KindEpic, Title: "t1"},
				{LocalID: "i1", Kind: domain.KindIssue, Title: "t2", ParentLocalID: ptr("e1"), ParentItemID: ptr("PVTI_e")},
			},
		}},
		domain.RuleGranularityIssue: {
			in: domain.Interpretation{Summary: "s",
				Items: []domain.InterpretedItem{{LocalID: "e1", Kind: domain.KindEpic, Title: "t"}},
			},
			g: domain.GranularityIssue,
		},
		domain.RuleGranularityEpic: {
			in: domain.Interpretation{Summary: "s",
				Items: []domain.InterpretedItem{{LocalID: "i1", Kind: domain.KindIssue, Title: "t"}},
			},
			g: domain.GranularityEpic,
		},
	}

	known := make(map[domain.RuleID]bool, len(domain.Rules))
	for _, r := range domain.Rules {
		known[r.ID] = true
	}

	seen := make(map[domain.RuleID]bool, len(domain.Rules))

	for rule, tt := range broken {
		err := tt.in.Validate(tt.g)
		if err == nil {
			t.Errorf("%s: Validate() = nil, want error", rule)
			continue
		}
		for _, got := range errorRules(t, err) {
			if !known[got] {
				t.Errorf("%s: 未登録の RuleID %q を名乗っている。Rules に足すこと", rule, got)
			}
			seen[got] = true
		}
		if !seen[rule] {
			t.Errorf("%s: この制約を破ったのに、その RuleID が報告されていない", rule)
		}
	}

	// previousRef は ParseInterpretation でだけ解決する（ADR 0026）ので、
	// Validate を通らない。入口が違うだけで、同じ制約表に載る。
	_, err := domain.ParseInterpretation(
		[]byte(`{"summary":"s","items":[{"localId":"i1","kind":"issue","title":"t","body":"","parentLocalId":null,"previousRef":"p9"}]}`),
		[]domain.PreviousItem{{Ref: "p1", ItemID: "PVTI_a", Kind: domain.KindIssue, Title: "t"}},
	)
	if err == nil {
		t.Fatal("ParseInterpretation() = nil, want error")
	}
	for _, got := range errorRules(t, err) {
		if !known[got] {
			t.Errorf("未登録の RuleID %q を名乗っている", got)
		}
		seen[got] = true
	}

	// **登録した制約はすべて到達可能でなければならない。** 到達しないものは、
	// 検査の無い指示を出しているか、破り方を書き忘れているかのどちらか。
	for _, r := range domain.Rules {
		if !seen[r.ID] {
			t.Errorf("RuleID %q を報告する経路が無い。検査が無いか、破る例が足りない", r.ID)
		}
	}
}

// プロンプトに載る制約は Rules から組み立てる。手で書き写さない。
func TestInterpretationConstraints_RendersEveryInstruction(t *testing.T) {
	t.Parallel()

	got := domain.InterpretationConstraints()

	for _, r := range domain.Rules {
		// 指示が空なのは「LLM の出力では起こりえない」もの。出しようのない
		// フィールドの説明がプロンプトに混ざらないよう、載せない。
		if r.Instruction == "" {
			continue
		}
		if !strings.Contains(got, "- "+r.Instruction+"\n") {
			t.Errorf("RuleID %q の指示が制約一覧に出ていない", r.ID)
		}
	}

	if lines := strings.Count(got, "\n"); lines != countInstructed() {
		t.Errorf("制約一覧の行数 = %d, want %d（指示のある制約の件数）", lines, countInstructed())
	}
}

func countInstructed() int {
	n := 0
	for _, r := range domain.Rules {
		if r.Instruction != "" {
			n++
		}
	}
	return n
}
