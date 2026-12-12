package github_test

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/adapter/github"
	"github.com/yusuke0610/etoki/port"
)

func TestListProjectFields(t *testing.T) {
	t.Parallel()

	body := `{"data":{"node":{"fields":{
		"pageInfo":{"hasNextPage":false,"endCursor":"c1"},
		"nodes":[
			{"id":"F_title","name":"Title","dataType":"TITLE"},
			{"id":"F_parent","name":"Parent","dataType":"TEXT"},
			{"id":"F_kind","name":"Kind","dataType":"SINGLE_SELECT",
			 "options":[{"id":"O_epic","name":"epic"},{"id":"O_issue","name":"issue"}]}
		]}}}}`

	c, got := newClient(t, body)

	fields, err := c.ListProjectFields(t.Context(), "PVT_1")
	if err != nil {
		t.Fatalf("ListProjectFields() = %v", err)
	}

	if len(fields) != 3 {
		t.Fatalf("len(fields) = %d, want 3", len(fields))
	}

	kind := fields[2]
	if kind.ID != "F_kind" || kind.DataType != "SINGLE_SELECT" {
		t.Errorf("fields[2] = %+v", kind)
	}
	if len(kind.Options) != 2 {
		t.Fatalf("len(Options) = %d, want 2", len(kind.Options))
	}
	if kind.Options[0].ID != "O_epic" || kind.Options[0].Name != "epic" {
		t.Errorf("Options[0] = %+v", kind.Options[0])
	}
	// 単一選択でないフィールドに選択肢は付かない。
	if len(fields[1].Options) != 0 {
		t.Errorf("TEXT フィールドに選択肢が付いている: %+v", fields[1].Options)
	}

	req := (*got)[0]
	if req.Path != "/graphql" {
		t.Errorf("path = %q, want /graphql", req.Path)
	}
	if want := "Bearer " + testToken; req.Header.Get("authorization") != want {
		t.Errorf("authorization = %q", req.Header.Get("authorization"))
	}
	if req.Variables["projectId"] != "PVT_1" {
		t.Errorf("projectId = %v", req.Variables["projectId"])
	}
	// 単一選択の選択肢まで取らないと、種別フィールドの値を決められない。
	if !strings.Contains(req.Query, "ProjectV2SingleSelectField") ||
		!strings.Contains(req.Query, "options") {
		t.Errorf("クエリが選択肢を取っていない:\n%s", req.Query)
	}
}

// 途中で打ち切ると、後ろのフィールドが「存在しない」ことになる。
func TestListProjectFields_FollowsPagination(t *testing.T) {
	t.Parallel()

	page1 := `{"data":{"node":{"fields":{
		"pageInfo":{"hasNextPage":true,"endCursor":"cursor-1"},
		"nodes":[{"id":"F_1","name":"One","dataType":"TEXT"}]}}}}`
	page2 := `{"data":{"node":{"fields":{
		"pageInfo":{"hasNextPage":false,"endCursor":"cursor-2"},
		"nodes":[{"id":"F_2","name":"Two","dataType":"TEXT"}]}}}}`

	c, got := newClient(t, page1, page2)

	fields, err := c.ListProjectFields(t.Context(), "PVT_1")
	if err != nil {
		t.Fatalf("ListProjectFields() = %v", err)
	}

	if len(fields) != 2 {
		t.Fatalf("len(fields) = %d, want 2", len(fields))
	}
	if fields[0].ID != "F_1" || fields[1].ID != "F_2" {
		t.Errorf("fields = %+v", fields)
	}

	if len(*got) != 2 {
		t.Fatalf("呼び出し回数 = %d, want 2", len(*got))
	}
	if (*got)[0].Variables["after"] != nil {
		t.Errorf("1 回目の after = %v, want null", (*got)[0].Variables["after"])
	}
	if (*got)[1].Variables["after"] != "cursor-1" {
		t.Errorf("2 回目の after = %v, want cursor-1", (*got)[1].Variables["after"])
	}
}

// カーソルが進まないのに次があると言われたら、辿り続けても終わらない。
func TestListProjectFields_StopsWhenPaginationDoesNotAdvance(t *testing.T) {
	t.Parallel()

	tests := map[string]struct {
		responses []string
		wantCalls int
	}{
		"カーソルが空": {
			responses: []string{`{"data":{"node":{"fields":{
				"pageInfo":{"hasNextPage":true,"endCursor":""},
				"nodes":[{"id":"F_1","name":"One","dataType":"TEXT"}]}}}}`},
			wantCalls: 1,
		},
		"カーソルが同じまま": {
			responses: []string{`{"data":{"node":{"fields":{
				"pageInfo":{"hasNextPage":true,"endCursor":"stuck"},
				"nodes":[{"id":"F_1","name":"One","dataType":"TEXT"}]}}}}`},
			// 1 回目でカーソルを受け取り、2 回目で進んでいないと分かる。
			wantCalls: 2,
		},
	}

	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, got := newClient(t, tt.responses...)

			if _, err := c.ListProjectFields(t.Context(), "PVT_1"); err == nil {
				t.Fatal("ListProjectFields() = nil, want error")
			}
			if len(*got) != tt.wantCalls {
				t.Errorf("呼び出し回数 = %d, want %d", len(*got), tt.wantCalls)
			}
		})
	}
}

func TestCreateDraftIssue(t *testing.T) {
	t.Parallel()

	// fullDatabaseId は BigInt で、GitHub は文字列で返す。32 ビットを超える値で
	// 固定しておくと、int に落とす実装も落ちる。
	body := `{"data":{"addProjectV2DraftIssue":{"projectItem":{"id":"PVTI_item1","fullDatabaseId":"123456789012"}}}}`
	c, got := newClient(t, body)

	ref, err := c.CreateDraftIssue(t.Context(), "PVT_1",
		port.DraftIssue{Title: "決済フローの見直し", Body: "全体の方針"})
	if err != nil {
		t.Fatalf("CreateDraftIssue() = %v", err)
	}

	// 返すのは ProjectV2Item の ID。DraftIssue content の ID ではない。
	want := port.ProjectItemRef{ItemID: "PVTI_item1", DatabaseID: 123456789012}
	if ref != want {
		t.Errorf("ref = %+v, want %+v", ref, want)
	}

	req := (*got)[0]
	if !strings.Contains(req.Query, "addProjectV2DraftIssue") {
		t.Errorf("クエリが違う:\n%s", req.Query)
	}
	if !strings.Contains(req.Query, "projectItem { id fullDatabaseId }") {
		t.Errorf("projectItem の id と fullDatabaseId を取っていない:\n%s", req.Query)
	}
	if req.Variables["projectId"] != "PVT_1" {
		t.Errorf("projectId = %v", req.Variables["projectId"])
	}
	if req.Variables["title"] != "決済フローの見直し" {
		t.Errorf("title = %v", req.Variables["title"])
	}
	if req.Variables["body"] != "全体の方針" {
		t.Errorf("body = %v", req.Variables["body"])
	}
}

func TestCreateDraftIssue_Errors(t *testing.T) {
	t.Parallel()

	t.Run("タイトルが空", func(t *testing.T) {
		t.Parallel()

		c, got := newClient(t, `{"data":{}}`)

		if _, err := c.CreateDraftIssue(t.Context(), "PVT_1", port.DraftIssue{}); err == nil {
			t.Fatal("CreateDraftIssue() = nil, want error")
		}
		if len(*got) != 0 {
			t.Error("タイトルが空なのに送信している")
		}
	})

	t.Run("item id が返らない", func(t *testing.T) {
		t.Parallel()

		c, _ := newClient(t, `{"data":{"addProjectV2DraftIssue":{"projectItem":{"id":""}}}}`)

		if _, err := c.CreateDraftIssue(t.Context(), "PVT_1", port.DraftIssue{Title: "t"}); err == nil {
			t.Fatal("CreateDraftIssue() = nil, want error")
		}
	})
}

// 識別子はリンクを組むためだけのもの。読めなくても作成は済んでいるので、
// 失敗にせず 0（知らない）で返す（ADR 0057）。失敗にすると、作ったのに
// 記録されない item が出る。
func TestCreateDraftIssue_DatabaseIDUnreadable(t *testing.T) {
	t.Parallel()

	cases := map[string]string{
		"返らない":       `{"id":"PVTI_1"}`,
		"null":       `{"id":"PVTI_1","fullDatabaseId":null}`,
		"数値で届く":      `{"id":"PVTI_1","fullDatabaseId":42}`,
		"数字ではない":     `{"id":"PVTI_1","fullDatabaseId":"javascript:alert(1)"}`,
		"int64 を超える": `{"id":"PVTI_1","fullDatabaseId":"99999999999999999999"}`,
		"0":          `{"id":"PVTI_1","fullDatabaseId":"0"}`,
		"負":          `{"id":"PVTI_1","fullDatabaseId":"-5"}`,
	}
	for name, item := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, _ := newClient(t, `{"data":{"addProjectV2DraftIssue":{"projectItem":`+item+`}}}`)

			ref, err := c.CreateDraftIssue(t.Context(), "PVT_1", port.DraftIssue{Title: "t"})
			if err != nil {
				t.Fatalf("CreateDraftIssue() = %v, want nil", err)
			}
			want := port.ProjectItemRef{ItemID: "PVTI_1", DatabaseID: 0}
			if ref != want {
				t.Errorf("ref = %+v, want %+v", ref, want)
			}
		})
	}
}

// 更新は 2 往復する。受け取るのは ProjectV2Item の ID だが、GitHub の更新が
// 要求するのは DraftIssue content の ID で、この 2 つは別物（ADR 0026）。
func TestUpdateDraftIssue(t *testing.T) {
	t.Parallel()

	c, got := newClient(t,
		`{"data":{"node":{"fullDatabaseId":"77","content":{"__typename":"DraftIssue","id":"DI_draft1"}}}}`,
		`{"data":{"updateProjectV2DraftIssue":{"draftIssue":{"id":"DI_draft1"}}}}`,
	)

	ref, err := c.UpdateDraftIssue(t.Context(), "PVTI_item1",
		port.DraftIssue{Title: "決済フローの見直し", Body: "方針を書き直した"})
	if err != nil {
		t.Fatalf("UpdateDraftIssue() = %v", err)
	}

	// 識別子は更新の payload ではなく、1 往復目の引き当てから取る（ADR 0057）。
	want := port.ProjectItemRef{ItemID: "PVTI_item1", DatabaseID: 77}
	if ref != want {
		t.Errorf("ref = %+v, want %+v", ref, want)
	}

	if len(*got) != 2 {
		t.Fatalf("リクエスト数 = %d, want 2", len(*got))
	}

	// 1 往復目は item から content を辿るだけ。ここで書き換えない。
	lookup := (*got)[0]
	if lookup.Variables["itemId"] != "PVTI_item1" {
		t.Errorf("itemId = %v", lookup.Variables["itemId"])
	}
	if strings.Contains(lookup.Query, "mutation") {
		t.Errorf("引き当てで書き換えている:\n%s", lookup.Query)
	}
	if !strings.Contains(lookup.Query, "fullDatabaseId") {
		t.Errorf("引き当てで fullDatabaseId を取っていない:\n%s", lookup.Query)
	}

	// 2 往復目が更新。送る ID は content のもので、item のものではない。
	update := (*got)[1]
	if !strings.Contains(update.Query, "updateProjectV2DraftIssue") {
		t.Errorf("クエリが違う:\n%s", update.Query)
	}
	if update.Variables["draftIssueId"] != "DI_draft1" {
		t.Errorf("draftIssueId = %v, want DI_draft1", update.Variables["draftIssueId"])
	}
	if update.Variables["title"] != "決済フローの見直し" {
		t.Errorf("title = %v", update.Variables["title"])
	}
	if update.Variables["body"] != "方針を書き直した" {
		t.Errorf("body = %v", update.Variables["body"])
	}
}

func TestUpdateDraftIssue_Errors(t *testing.T) {
	t.Parallel()

	// Project には本物の issue も並ぶ。etoki が作った item が誰かの手で
	// 置き換わっていることもあるので、中身を確かめずに更新を投げると
	// 他人の issue を書き換えうる。
	t.Run("draft issue ではない", func(t *testing.T) {
		t.Parallel()

		c, got := newClient(t, `{"data":{"node":{"content":{"__typename":"Issue"}}}}`)

		if _, err := c.UpdateDraftIssue(t.Context(), "PVTI_item1",
			port.DraftIssue{Title: "t"}); err == nil {
			t.Fatal("UpdateDraftIssue() = nil, want error")
		}
		// 引き当てだけで止まる。更新を投げていない。
		if len(*got) != 1 {
			t.Errorf("リクエスト数 = %d, want 1", len(*got))
		}
	})

	t.Run("item が無い", func(t *testing.T) {
		t.Parallel()

		c, got := newClient(t, `{"data":{"node":null}}`)

		if _, err := c.UpdateDraftIssue(t.Context(), "PVTI_gone",
			port.DraftIssue{Title: "t"}); err == nil {
			t.Fatal("UpdateDraftIssue() = nil, want error")
		}
		if len(*got) != 1 {
			t.Errorf("リクエスト数 = %d, want 1", len(*got))
		}
	})

	t.Run("入口で弾く", func(t *testing.T) {
		t.Parallel()

		c, got := newClient(t, `{"data":{}}`)

		if _, err := c.UpdateDraftIssue(t.Context(), "", port.DraftIssue{Title: "t"}); err == nil {
			t.Error("item id が空なのにエラーにならない")
		}
		if _, err := c.UpdateDraftIssue(t.Context(), "PVTI_1", port.DraftIssue{}); err == nil {
			t.Error("タイトルが空なのにエラーにならない")
		}
		if len(*got) != 0 {
			t.Errorf("入口で弾かずに送信している: %d 回", len(*got))
		}
	})
}

// 書き換える前に GitHub のいまの内容を読む（ADR 0125）。引き当ては更新の
// 1 往復目と同じクエリで、書き換えない。
func TestReadDraftIssue(t *testing.T) {
	t.Parallel()

	c, got := newClient(t,
		`{"data":{"node":{"fullDatabaseId":"77","content":{"__typename":"DraftIssue","id":"DI_draft1",`+
			`"title":"GitHub で直した題","body":"受け入れ条件\r\n- 決済できる"}}}}`,
	)

	draft, err := c.ReadDraftIssue(t.Context(), "PVTI_item1")
	if err != nil {
		t.Fatalf("ReadDraftIssue() = %v", err)
	}

	// 改行は読んだまま返す。揃えるのは比べる側（usecase）の仕事。
	want := port.DraftIssue{Title: "GitHub で直した題", Body: "受け入れ条件\r\n- 決済できる"}
	if draft != want {
		t.Errorf("draft = %+v, want %+v", draft, want)
	}

	if len(*got) != 1 {
		t.Fatalf("リクエスト数 = %d, want 1", len(*got))
	}
	req := (*got)[0]
	if req.Variables["itemId"] != "PVTI_item1" {
		t.Errorf("itemId = %v", req.Variables["itemId"])
	}
	if strings.Contains(req.Query, "mutation") {
		t.Errorf("読むだけのはずが書き換えている:\n%s", req.Query)
	}
	if !strings.Contains(req.Query, "... on DraftIssue { id title body }") {
		t.Errorf("draft issue の title と body を取っていない:\n%s", req.Query)
	}
}

func TestReadDraftIssue_Errors(t *testing.T) {
	t.Parallel()

	// 書き換えられない item は読めたことにしない。読めた item と書ける item を
	// 揃えておかないと、確かめたのに書けない、が起きる。
	//
	// **何であったかで sentinel を分ける**（#434）。ユースケース層が項目ごとに
	// 「変換された」「消えた」と止めるので、取り違えると違う出口を案内する。
	tests := map[string]struct {
		body string
		want error
	}{
		"issue に変換された": {`{"data":{"node":{"content":{"__typename":"Issue"}}}}`, port.ErrDraftConverted},
		"item が無い":     {`{"data":{"node":null}}`, port.ErrDraftGone},
		// GitHub は消えた node に NOT_FOUND を添えて返す。読めなかった（502）に
		// 落とすと、消えたことが届かない。
		"item が無い（NOT_FOUND つき）": {
			`{"data":{"node":null},"errors":[{"type":"NOT_FOUND","path":["node"],"message":"Could not resolve to a node with the global id of 'PVTI_item1'"}]}`,
			port.ErrDraftGone,
		},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, got := newClient(t, tt.body)
			_, err := c.ReadDraftIssue(t.Context(), "PVTI_item1")
			if !errors.Is(err, tt.want) {
				t.Fatalf("ReadDraftIssue() = %v, want %v", err, tt.want)
			}
			// 更新でも同じ判定を通る。**引き当てで止まり、書き換えに進まない。**
			_, err = c.UpdateDraftIssue(t.Context(), "PVTI_item1", port.DraftIssue{Title: "t"})
			if !errors.Is(err, tt.want) {
				t.Errorf("UpdateDraftIssue() = %v, want %v", err, tt.want)
			}
			if len(*got) != 2 {
				t.Fatalf("リクエスト数 = %d, want 2（読みと更新の引き当てを 1 往復ずつ）", len(*got))
			}
			for i, req := range *got {
				if strings.Contains(req.Query, "mutation") {
					t.Errorf("%d 往復目で書き換えている:\n%s", i+1, req.Query)
				}
			}
		})
	}

	// 消えたと言えるのは、data があり、エラーがどれも NOT_FOUND のときだけ。
	// 権限不足が混ざれば読めなかったのであって、消えたとは限らない。data が丸ごと
	// null なら、どこまで読めたのかが分からない。
	notGone := map[string]string{
		"FORBIDDEN が混ざる": `{"data":{"node":null},"errors":[{"type":"NOT_FOUND","message":"x"},{"type":"FORBIDDEN","message":"y"}]}`,
		"data が null":    `{"data":null,"errors":[{"type":"NOT_FOUND","message":"x"}]}`,
	}
	for name, body := range notGone {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, _ := newClient(t, body)
			_, err := c.ReadDraftIssue(t.Context(), "PVTI_item1")
			if err == nil || errors.Is(err, port.ErrDraftGone) {
				t.Fatalf("ReadDraftIssue() = %v, want 消えたとは言わないエラー", err)
			}
		})
	}

	t.Run("入口で弾く", func(t *testing.T) {
		t.Parallel()

		c, got := newClient(t, `{"data":{}}`)
		if _, err := c.ReadDraftIssue(t.Context(), ""); err == nil {
			t.Error("item id が空なのにエラーにならない")
		}
		if len(*got) != 0 {
			t.Errorf("入口で弾かずに送信している: %d 回", len(*got))
		}
	})
}

func TestSetItemFieldValue(t *testing.T) {
	t.Parallel()

	body := `{"data":{"updateProjectV2ItemFieldValue":{"projectV2Item":{"id":"PVTI_item1"}}}}`

	tests := []struct {
		name  string
		value port.FieldValue
		want  map[string]any
	}{
		{
			name:  "テキスト",
			value: port.FieldValue{FieldID: "F_parent", Text: ptr("e1")},
			want:  map[string]any{"text": "e1"},
		},
		{
			name:  "単一選択",
			value: port.FieldValue{FieldID: "F_kind", OptionID: ptr("O_epic")},
			want:  map[string]any{"singleSelectOptionId": "O_epic"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			c, got := newClient(t, body)

			if err := c.SetItemFieldValue(t.Context(), "PVT_1", "PVTI_item1", tt.value); err != nil {
				t.Fatalf("SetItemFieldValue() = %v", err)
			}

			req := (*got)[0]
			if !strings.Contains(req.Query, "updateProjectV2ItemFieldValue") {
				t.Errorf("クエリが違う:\n%s", req.Query)
			}
			if req.Variables["itemId"] != "PVTI_item1" {
				t.Errorf("itemId = %v", req.Variables["itemId"])
			}
			if req.Variables["fieldId"] != tt.value.FieldID {
				t.Errorf("fieldId = %v", req.Variables["fieldId"])
			}

			value, _ := req.Variables["value"].(map[string]any)
			if len(value) != len(tt.want) {
				t.Fatalf("value = %v, want %v", value, tt.want)
			}
			for k, want := range tt.want {
				if value[k] != want {
					t.Errorf("value[%q] = %v, want %v", k, value[k], want)
				}
			}
		})
	}
}

// 黙って通すと、意図と違うフィールドが更新される。
func TestSetItemFieldValue_RejectsInvalidValue(t *testing.T) {
	t.Parallel()

	tests := map[string]port.FieldValue{
		"両方指定":        {FieldID: "F_1", Text: ptr("a"), OptionID: ptr("O_1")},
		"どちらも指定なし":    {FieldID: "F_1"},
		"フィールド ID なし": {Text: ptr("a")},
	}

	for name, v := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, got := newClient(t, `{"data":{}}`)

			if err := c.SetItemFieldValue(t.Context(), "PVT_1", "PVTI_1", v); err == nil {
				t.Fatal("SetItemFieldValue() = nil, want error")
			}
			if len(*got) != 0 {
				t.Error("不正な値なのに送信している")
			}
		})
	}
}

// 作成できるかは表示のために引く。判定には使わない（ADR 0017）。
func TestCanWriteProject(t *testing.T) {
	t.Parallel()

	for name, tt := range map[string]struct {
		response string
		want     bool
	}{
		"書ける":  {`{"data":{"node":{"viewerCanUpdate":true}}}`, true},
		"書けない": {`{"data":{"node":{"viewerCanUpdate":false}}}`, false},
		// 辿れない ID は node が null で返る。招待されただけでリポジトリに
		// 権限が無い利用者はこれを受け取る（ADR 0017）。表示は「書けない」で
		// よい。エラーにすると、権限が無いことを障害として見せてしまう。
		"辿れない": {`{"data":{"node":null}}`, false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			c, _ := newClient(t, tt.response)

			got, err := c.CanWriteProject(t.Context(), "PVT_1")
			if err != nil {
				t.Fatalf("CanWriteProject() = %v", err)
			}
			if got != tt.want {
				t.Errorf("CanWriteProject() = %v, want %v", got, tt.want)
			}
		})
	}
}

func TestCanWriteProject_RequiresProjectID(t *testing.T) {
	t.Parallel()

	c, _ := newClient(t)

	if _, err := c.CanWriteProject(t.Context(), ""); err == nil {
		t.Fatal("CanWriteProject(\"\") = nil, want error")
	}
}

// itemsPage は Project の item の 1 ページぶんの応答。
func itemsPage(hasNext bool, cursor string, nodes ...string) string {
	next := "false"
	if hasNext {
		next = "true"
	}
	return `{"data":{"node":{"items":{
		"pageInfo":{"hasNextPage":` + next + `,"endCursor":"` + cursor + `"},
		"nodes":[` + strings.Join(nodes, ",") + `]}}}}`
}

func itemNode(id, databaseID, typename string) string {
	return `{"id":"` + id + `","fullDatabaseId":"` + databaseID + `",` +
		`"content":{"__typename":"` + typename + `"}}`
}

// 数値の識別子で item を引く。見つけたらそこで辿るのをやめる（ADR 0126）。
func TestFindProjectItem(t *testing.T) {
	t.Parallel()

	c, got := newClient(t,
		itemsPage(true, "cursor-1",
			itemNode("PVTI_1", "101", "DraftIssue"),
			itemNode("PVTI_2", "102", "Issue")),
		itemsPage(true, "cursor-2",
			itemNode("PVTI_3", "103", "DraftIssue")),
		// ここまで来たら辿りすぎ。
		itemsPage(false, "cursor-3",
			itemNode("PVTI_x", "103", "DraftIssue")),
	)

	res, err := c.FindProjectItem(t.Context(), "PVT_1", 103)
	if err != nil {
		t.Fatalf("FindProjectItem() = %v", err)
	}
	want := port.ProjectItem{ItemID: "PVTI_3", DatabaseID: 103, DraftIssue: true}
	if res.Item == nil || *res.Item != want || res.Truncated {
		t.Fatalf("FindProjectItem() = %+v / %+v, want %+v", res, res.Item, want)
	}

	if len(*got) != 2 {
		t.Fatalf("呼び出し回数 = %d, want 2（見つけたら止める）", len(*got))
	}
	first := (*got)[0]
	if first.Variables["projectId"] != "PVT_1" || first.Variables["after"] != nil {
		t.Errorf("1 回目の変数 = %v", first.Variables)
	}
	if (*got)[1].Variables["after"] != "cursor-1" {
		t.Errorf("2 回目の after = %v, want cursor-1", (*got)[1].Variables["after"])
	}
	// draft issue かどうかを決める材料と、照合する識別子を取っている。
	for _, w := range []string{"items(first: $first, after: $after)", "fullDatabaseId", "__typename"} {
		if !strings.Contains(first.Query, w) {
			t.Errorf("query に %q が無い: %s", w, first.Query)
		}
	}
}

// 中身が draft issue でない item も、見つかったものとして返す。弾くかどうかは
// 呼び出し側が決める。
func TestFindProjectItem_NotDraftIssue(t *testing.T) {
	t.Parallel()

	for _, node := range []string{
		itemNode("PVTI_1", "101", "Issue"),
		itemNode("PVTI_1", "101", "PullRequest"),
		// 中身を読めない item は content が null で届く。
		`{"id":"PVTI_1","fullDatabaseId":"101","content":null}`,
	} {
		c, _ := newClient(t, itemsPage(false, "c", node))

		res, err := c.FindProjectItem(t.Context(), "PVT_1", 101)
		if err != nil {
			t.Fatalf("FindProjectItem(%s) = %v", node, err)
		}
		if res.Item == nil || res.Item.ItemID != "PVTI_1" || res.Item.DraftIssue {
			t.Errorf("FindProjectItem(%s) = %+v, want 見つかったが draft issue ではない", node, res.Item)
		}
	}
}

// 最後まで辿って無ければ「無い」。Project を読めない（node: null）ときも同じ。
func TestFindProjectItem_NotFound(t *testing.T) {
	t.Parallel()

	for name, responses := range map[string][]string{
		"最後まで無い": {
			itemsPage(true, "cursor-1", itemNode("PVTI_1", "101", "DraftIssue")),
			itemsPage(false, "cursor-2", itemNode("PVTI_2", "102", "DraftIssue")),
		},
		"Project を読めない": {`{"data":{"node":null}}`},
	} {
		c, got := newClient(t, responses...)

		res, err := c.FindProjectItem(t.Context(), "PVT_1", 999)
		if err != nil {
			t.Fatalf("%s: FindProjectItem() = %v", name, err)
		}
		if res.Item != nil || res.Truncated {
			t.Errorf("%s: FindProjectItem() = %+v, want 無い（打ち切りでもない）", name, res)
		}
		if len(*got) != len(responses) {
			t.Errorf("%s: 呼び出し回数 = %d, want %d", name, len(*got), len(responses))
		}
	}
}

// 上限まで辿って無ければ、「無い」ではなく「そこまでしか見ていない」と返す。
//
// **上限ちょうどで辿り終えたときは打ち切りではない。** 片側だけを見ると、常に
// 打ち切ったと返す実装が素通りする（.claude/rules/test-effectiveness.md）。
func TestFindProjectItem_StopsAtPageLimit(t *testing.T) {
	t.Parallel()

	pages := make([]string, github.MaxItemPages)
	for i := range pages {
		pages[i] = itemsPage(true, fmt.Sprintf("cursor-%d", i+1),
			itemNode(fmt.Sprintf("PVTI_%d", i), fmt.Sprint(i+1), "DraftIssue"))
	}

	c, got := newClient(t, append(pages, itemsPage(false, "last", itemNode("PVTI_z", "999999", "DraftIssue")))...)
	res, err := c.FindProjectItem(t.Context(), "PVT_1", 999999)
	if err != nil {
		t.Fatalf("FindProjectItem() = %v", err)
	}
	if res.Item != nil || !res.Truncated {
		t.Errorf("FindProjectItem() = %+v, want 打ち切り", res)
	}
	if len(*got) != github.MaxItemPages {
		t.Errorf("呼び出し回数 = %d, want %d", len(*got), github.MaxItemPages)
	}

	// 最後のページがちょうど上限の回で終わるなら、全部見ている。
	pages[len(pages)-1] = itemsPage(false, "last", itemNode("PVTI_last", "1", "Issue"))
	c, _ = newClient(t, pages...)
	res, err = c.FindProjectItem(t.Context(), "PVT_1", 999999)
	if err != nil {
		t.Fatalf("FindProjectItem(ちょうど) = %v", err)
	}
	if res.Item != nil || res.Truncated {
		t.Errorf("FindProjectItem(ちょうど) = %+v, want 無い（打ち切りではない）", res)
	}
}

func TestFindProjectItem_Errors(t *testing.T) {
	t.Parallel()

	c, got := newClient(t, itemsPage(false, "c"))

	if _, err := c.FindProjectItem(t.Context(), "", 1); err == nil {
		t.Error("FindProjectItem(projectID なし) = nil, want error")
	}
	if _, err := c.FindProjectItem(t.Context(), "PVT_1", 0); err == nil {
		t.Error("FindProjectItem(識別子 0) = nil, want error")
	}
	// 入力で弾けるものは GitHub に問い合わせない。
	if len(*got) != 0 {
		t.Errorf("呼び出し回数 = %d, want 0", len(*got))
	}

	// 進まないカーソルは辿り続けずにエラーにする。
	c, _ = newClient(t, itemsPage(true, "stuck"))
	if _, err := c.FindProjectItem(t.Context(), "PVT_1", 1); err == nil {
		t.Error("FindProjectItem(進まないカーソル) = nil, want error")
	}
}
