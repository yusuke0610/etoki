package domain_test

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/yusuke0610/etoki/internal/domain"
)

// scene は要素をつないでシーン JSON を組み立てる。実際に Excalidraw が
// 吐く形に合わせ、JSON を経由してパースまで通す。
func scene(t *testing.T, elements ...string) domain.Scene {
	t.Helper()

	raw := `{"type":"excalidraw","elements":[` + strings.Join(elements, ",") + `]}`
	s, err := domain.ParseScene([]byte(raw))
	if err != nil {
		t.Fatalf("ParseScene: %v", err)
	}
	return s
}

// textIDs は抽出結果を ID の昇順で返す。並び順に依存しない比較のため。
func textIDs(texts []domain.TextElement) []string {
	ids := make([]string, 0, len(texts))
	for _, t := range texts {
		ids = append(ids, t.ID)
	}
	slices.Sort(ids)
	return ids
}

func textByID(texts []domain.TextElement, id string) (domain.TextElement, bool) {
	for _, t := range texts {
		if t.ID == id {
			return t, true
		}
	}
	return domain.TextElement{}, false
}

const (
	// etoki の注釈である frame。
	annotFrame = `{"id":"annot-1","type":"frame","name":"決済まわり",
	                "customData":{"etoki":{"granularity":"epic"}}}`
	// ユーザーがブレスト中に使った、注釈ではない frame。
	plainFrame = `{"id":"plain-frame","type":"frame","name":"ただの枠"}`
	// 注釈の直接の子であるテキスト。
	childText = `{"id":"t1","type":"text","text":"Stripe の SDK が古い","frameId":"annot-1"}`
	// 注釈の子である図形と、そこに紐づくラベル。
	childShape = `{"id":"shape-1","type":"rectangle","frameId":"annot-1"}`
	boundLabel = `{"id":"t2","type":"text","text":"Webhook の冪等化","containerId":"shape-1"}`
	// 注釈の外にあるテキスト。
	outsideText = `{"id":"t3","type":"text","text":"関係ない付箋"}`
)

// 注釈の判定：customData.etoki を持つ frame だけが注釈になる。
func TestAnnotations(t *testing.T) {
	t.Parallel()

	s := scene(t, annotFrame, plainFrame, childText, outsideText)

	got := s.Annotations()
	if len(got) != 1 {
		t.Fatalf("注釈の件数 = %d, want 1 (%+v)", len(got), got)
	}
	if got[0].ID != "annot-1" {
		t.Errorf("ID = %q, want %q", got[0].ID, "annot-1")
	}
	if got[0].Name != "決済まわり" {
		t.Errorf("Name = %q", got[0].Name)
	}
	if got[0].Granularity != domain.GranularityEpic {
		t.Errorf("Granularity = %q, want %q", got[0].Granularity, domain.GranularityEpic)
	}
}

// ブレスト中に使われた素の frame は注釈にしない。
func TestAnnotations_IgnoresPlainFrame(t *testing.T) {
	t.Parallel()

	if got := scene(t, plainFrame).Annotations(); len(got) != 0 {
		t.Errorf("注釈の件数 = %d, want 0 (%+v)", len(got), got)
	}
}

// 削除済みの注釈は拾わない。
func TestAnnotations_IgnoresDeleted(t *testing.T) {
	t.Parallel()

	deleted := `{"id":"annot-1","type":"frame","isDeleted":true,
	             "customData":{"etoki":{"granularity":"epic"}}}`

	if got := scene(t, deleted).Annotations(); len(got) != 0 {
		t.Errorf("注釈の件数 = %d, want 0", len(got))
	}
}

// 粒度未指定（customData.etoki はあるが granularity が空）は auto として扱う。
func TestAnnotations_MissingGranularityIsAuto(t *testing.T) {
	t.Parallel()

	noGranularity := `{"id":"annot-1","type":"frame","customData":{"etoki":{}}}`

	got := scene(t, noGranularity).Annotations()
	if len(got) != 1 {
		t.Fatalf("注釈の件数 = %d, want 1", len(got))
	}
	if got[0].Granularity != domain.GranularityAuto {
		t.Errorf("Granularity = %q, want auto", got[0].Granularity)
	}
}

// 種別は customData.etoki から読む。
func TestAnnotations_ReadsKind(t *testing.T) {
	t.Parallel()

	withKind := `{"id":"annot-1","type":"frame",
	              "customData":{"etoki":{"granularity":"","kind":"sequence"}}}`

	got := scene(t, withKind).Annotations()
	if len(got) != 1 {
		t.Fatalf("注釈の件数 = %d, want 1", len(got))
	}
	if got[0].Kind != domain.DiagramKindSequence {
		t.Errorf("Kind = %q, want sequence", got[0].Kind)
	}
}

// 種別未指定（キーが無い）は「指定なし」として扱う。粒度と同じ。
func TestAnnotations_MissingKindIsUnspecified(t *testing.T) {
	t.Parallel()

	got := scene(t, annotFrame).Annotations()
	if len(got) != 1 {
		t.Fatalf("注釈の件数 = %d, want 1", len(got))
	}
	if got[0].Kind != domain.DiagramKindUnspecified {
		t.Errorf("Kind = %q, want unspecified", got[0].Kind)
	}
}

// 抽出の中核：frameId の直接の子と、containerId で図形に紐づくラベルの両方を集める。
//
// 後者を辿らないと、図形の中に書かれた文字がまるごとハッシュから抜ける。
// frame の名前も解釈の入力に含める。名前は解釈の材料なので、ハッシュから
// 外しても（TestAnnotationHash_IgnoresOwnName）ここからは外さない（#303）。
func TestAnnotationTexts_FollowsFrameAndContainer(t *testing.T) {
	t.Parallel()

	s := scene(t, annotFrame, childText, childShape, boundLabel, outsideText)

	got := s.AnnotationTexts("annot-1")

	want := []string{"annot-1", "t1", "t2"} // frame 名 + 直接の子 + ラベル
	if diff := textIDs(got); !slices.Equal(diff, want) {
		t.Fatalf("抽出された ID = %v, want %v", diff, want)
	}

	if label, ok := textByID(got, "t2"); !ok || label.Text != "Webhook の冪等化" {
		t.Errorf("ラベルの本文 = %+v", label)
	}
	if name, ok := textByID(got, "annot-1"); !ok || name.Text != "決済まわり" {
		t.Errorf("frame 名 = %+v", name)
	}
}

// 図形の幅で折り返す前の文字（originalText）も運ぶ。text は自動で入った改行を
// 含み、日本語では語の途中で切れる（「チームの開\n発者」）。解釈にはこちらを渡す。
//
// text は変えない。ハッシュの入力で、変えると保存済みの注釈が一斉に「変更あり」に
// なる。
func TestAnnotationTexts_CarriesUnwrappedText(t *testing.T) {
	t.Parallel()

	wrapped := `{"id":"t1","type":"text","text":"チームの開\n発者","originalText":"チームの開発者","frameId":"annot-1"}`
	s := scene(t, annotFrame, wrapped)

	got, ok := textByID(s.AnnotationTexts("annot-1"), "t1")
	if !ok {
		t.Fatal("t1 が抽出されていない")
	}
	if got.Original != "チームの開発者" {
		t.Errorf("Original = %q, want 折り返す前の文字", got.Original)
	}
	if got.Text != "チームの開\n発者" {
		t.Errorf("Text = %q, want 折り返したあとの文字のまま", got.Text)
	}
}

// 注釈の外のテキストは拾わない。
func TestAnnotationTexts_ExcludesOutside(t *testing.T) {
	t.Parallel()

	s := scene(t, annotFrame, childText, outsideText)

	if ids := textIDs(s.AnnotationTexts("annot-1")); slices.Contains(ids, "t3") {
		t.Errorf("外のテキストを拾っている: %v", ids)
	}
}

// 別の注釈に属するテキストは混ざらない。
func TestAnnotationTexts_IsolatesAnnotations(t *testing.T) {
	t.Parallel()

	other := `{"id":"annot-2","type":"frame","customData":{"etoki":{}}}`
	otherText := `{"id":"t9","type":"text","text":"別の囲み","frameId":"annot-2"}`

	s := scene(t, annotFrame, childText, other, otherText)

	if ids := textIDs(s.AnnotationTexts("annot-1")); slices.Contains(ids, "t9") {
		t.Errorf("別の注釈のテキストが混ざっている: %v", ids)
	}
	if ids := textIDs(s.AnnotationTexts("annot-2")); !slices.Equal(ids, []string{"t9"}) {
		t.Errorf("annot-2 の抽出 = %v, want [t9]", ids)
	}
}

// 削除済みの要素は抽出しない。
func TestAnnotationTexts_IgnoresDeleted(t *testing.T) {
	t.Parallel()

	deletedText := `{"id":"t8","type":"text","text":"消した付箋","frameId":"annot-1","isDeleted":true}`

	s := scene(t, annotFrame, childText, deletedText)

	if ids := textIDs(s.AnnotationTexts("annot-1")); slices.Contains(ids, "t8") {
		t.Errorf("削除済みのテキストを拾っている: %v", ids)
	}
}

// 図形の外（注釈の外の図形）に紐づくラベルは拾わない。
func TestAnnotationTexts_ExcludesLabelOfOutsideShape(t *testing.T) {
	t.Parallel()

	outsideShape := `{"id":"shape-9","type":"rectangle"}`
	outsideLabel := `{"id":"t7","type":"text","text":"外の図形のラベル","containerId":"shape-9"}`

	s := scene(t, annotFrame, childText, outsideShape, outsideLabel)

	if ids := textIDs(s.AnnotationTexts("annot-1")); slices.Contains(ids, "t7") {
		t.Errorf("注釈外の図形のラベルを拾っている: %v", ids)
	}
}

// frameId と containerId の両方に該当しても重複させない。
func TestAnnotationTexts_NoDuplicates(t *testing.T) {
	t.Parallel()

	both := `{"id":"t4","type":"text","text":"両方","frameId":"annot-1","containerId":"shape-1"}`

	s := scene(t, annotFrame, childShape, both)

	if ids := textIDs(s.AnnotationTexts("annot-1")); !slices.Equal(ids, []string{"annot-1", "t4"}) {
		t.Errorf("抽出 = %v, want [annot-1 t4]", ids)
	}
}

// 名前のない frame は入力に空文字を混ぜない。
func TestAnnotationTexts_UnnamedFrame(t *testing.T) {
	t.Parallel()

	unnamed := `{"id":"annot-1","type":"frame","customData":{"etoki":{}}}`

	s := scene(t, unnamed, childText)

	if ids := textIDs(s.AnnotationTexts("annot-1")); !slices.Equal(ids, []string{"t1"}) {
		t.Errorf("抽出 = %v, want [t1]", ids)
	}
}

// シーンから直接ハッシュを出せる。ラベルを書き換えるとハッシュが変わる。
// ER 図のように 1 つの囲みへテキストが多く並んでも取りこぼさない。
//
// ひな形（`web/src/excalidraw/template.ts`）の ER 図は、実体名を図形のラベル
// （containerId 経由）に、属性行を frame の直接の子に置く。**2 つの経路が同じ
// 囲みで混ざる**のはこの形だけなので、片方だけ辿る実装になっていないことを
// 実体 3 つ × 属性 2 行の形で確かめる。
//
// **どれが実体名でどれが属性かは区別しない。** 平坦な一覧から構造を復元する
// のは中核思想 2 に反する。ここで見るのは、全部が入力に並ぶことだけ。
func TestAnnotationTexts_CollectsManyTextsThroughBothPaths(t *testing.T) {
	t.Parallel()

	elements := []string{annotFrame}
	var want []string
	for i := range 3 {
		shape := fmt.Sprintf("er-shape-%d", i)
		name := fmt.Sprintf("er-name-%d", i)
		elements = append(elements,
			fmt.Sprintf(`{"id":%q,"type":"rectangle","frameId":"annot-1"}`, shape),
			// 実体名は図形のラベル。containerId 経由でしか辿れない。
			fmt.Sprintf(`{"id":%q,"type":"text","text":"実体","containerId":%q}`, name, shape),
		)
		want = append(want, name)

		for j := range 2 {
			attr := fmt.Sprintf("er-attr-%d-%d", i, j)
			// 属性行は frame の直接の子。
			elements = append(elements,
				fmt.Sprintf(`{"id":%q,"type":"text","text":"属性","frameId":"annot-1"}`, attr))
			want = append(want, attr)
		}
	}

	got := scene(t, elements...).AnnotationTexts("annot-1")

	for _, id := range want {
		if _, ok := textByID(got, id); !ok {
			t.Errorf("%s を拾えていない", id)
		}
	}
	// 囲みの名前ぶんだけ多い。数まで見ないと、余分なものを拾っていても気づけない。
	if len(got) != len(want)+1 {
		t.Errorf("抽出した件数 = %d, want %d: %v", len(got), len(want)+1, textIDs(got))
	}
}

// 入れ子の frame は辿らない（ADR 0047）。
//
// **これは仕様であって取りこぼしではない。** 内側の frame に入れた要素は
// frameId が内側を指すので、外側の注釈の子には出てこない。境界を frame で
// 描くテンプレートを作ると、境界の中に書いた文字がまるごとハッシュと解釈から
// 抜ける。だから境界は矩形で描かせる（containerId 経由なら拾える）。
//
// **辿るように変えるならここが落ちる。** 仕様変更なので ADR に記録してから
// 直す。黙って辿ると、ユーザーが自分の用途で注釈の中に置いた frame の中身まで
// 入力に混ざる。
func TestAnnotationTexts_DoesNotFollowNestedFrames(t *testing.T) {
	t.Parallel()

	innerFrame := `{"id":"inner","type":"frame","name":"外部サービス","frameId":"annot-1"}`
	insideInner := `{"id":"t9","type":"text","text":"Stripe","frameId":"inner"}`

	got := scene(t, annotFrame, childText, innerFrame, insideInner).AnnotationTexts("annot-1")

	if _, ok := textByID(got, "t9"); ok {
		t.Error("入れ子の frame の中身を拾っている（仕様と異なる）")
	}
	// 1 段目まではこれまでどおり拾う。入れ子があるだけで抽出が止まらないこと。
	if _, ok := textByID(got, "t1"); !ok {
		t.Error("直接の子まで拾えなくなっている")
	}
}

// 種別を変えるとハッシュが変わる（シーン経由でも同じ）。
func TestAnnotationHash_KindMatters(t *testing.T) {
	t.Parallel()

	unspecified := scene(t, annotFrame, childText)
	sequence := scene(t,
		`{"id":"annot-1","type":"frame","name":"決済まわり",
		  "customData":{"etoki":{"granularity":"epic","kind":"sequence"}}}`,
		childText)

	if unspecified.AnnotationHash(unspecified.Annotations()[0]) ==
		sequence.AnnotationHash(sequence.Annotations()[0]) {
		t.Error("種別を変えてもハッシュが変わらない")
	}
}

func TestAnnotationHash(t *testing.T) {
	t.Parallel()

	before := scene(t, annotFrame, childShape, boundLabel)
	after := scene(t, annotFrame, childShape,
		`{"id":"t2","type":"text","text":"Webhook の冪等化（優先）","containerId":"shape-1"}`)

	a := before.Annotations()[0]

	if before.AnnotationHash(a) == after.AnnotationHash(after.Annotations()[0]) {
		t.Error("図形のラベルを変えてもハッシュが変わらない")
	}
}

// 粒度を変えるとハッシュが変わる（シーン経由でも同じ）。
func TestAnnotationHash_GranularityMatters(t *testing.T) {
	t.Parallel()

	epic := scene(t, annotFrame, childText)
	issue := scene(t,
		`{"id":"annot-1","type":"frame","name":"決済まわり","customData":{"etoki":{"granularity":"issue"}}}`,
		childText)

	if epic.AnnotationHash(epic.Annotations()[0]) ==
		issue.AnnotationHash(issue.Annotations()[0]) {
		t.Error("粒度を変えてもハッシュが変わらない")
	}
}

// 囲み自身の名前はハッシュの入力に入らない（#303）。
//
// 名前は人が読む見出しで、付け替えただけで「変更あり」に落ちると、状態を
// 戻す道が絵解き直し（LLM と作成）しか無い。解釈の入力には残す
// （TestAnnotationTexts_FollowsFrameAndContainer）ので、次に絵解けば新しい
// 名前で読まれる。外す・付ける・変えるの 3 つとも、子のテキストが同じなら
// 同じハッシュになる。
func TestAnnotationHash_IgnoresOwnName(t *testing.T) {
	t.Parallel()

	frame := func(name string) string {
		return fmt.Sprintf(`{"id":"annot-1","type":"frame","name":%s,
		                     "customData":{"etoki":{"granularity":"epic"}}}`, name)
	}
	hash := func(t *testing.T, frameJSON string) domain.ContentHash {
		t.Helper()
		s := scene(t, frameJSON, childText)
		return s.AnnotationHash(s.Annotations()[0])
	}

	cases := []struct {
		name          string
		before, after string
	}{
		{"名前を変える", `"決済まわり"`, `"支払いの流れ"`},
		{"名前の無い囲みに名前を付ける", `null`, `"決済まわり"`},
		{"名前を外す", `"決済まわり"`, `""`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if before, after := hash(t, frame(tc.before)), hash(t, frame(tc.after)); before != after {
				t.Errorf("名前だけ変えてハッシュが変わった: %s → %s", before, after)
			}
		})
	}
}

// 名前を付けた囲みのハッシュは、子のテキストとメタデータだけから出した値と
// 一致する（#303）。
//
// **名前の無い囲みは、名前を外す前とハッシュが変わらない**ことの裏付けでもある。
// 名前を「空として」入力に混ぜる実装（区切りだけ残る形）は上のテストを通るが、
// ここで落ちる。そうなると、名前を付けていない作成済みの囲みまで、導入した
// 時点で一斉に「変更あり」に見える。
func TestAnnotationHash_IsChildTextsAndMetadataOnly(t *testing.T) {
	t.Parallel()

	s := scene(t, annotFrame, childText, childShape, boundLabel)

	want := domain.ComputeContentHash([]domain.TextElement{
		{ID: "t1", Text: "Stripe の SDK が古い"},
		{ID: "t2", Text: "Webhook の冪等化"},
	}, nil, domain.GranularityEpic, domain.DiagramKindUnspecified)

	if got := s.AnnotationHash(s.Annotations()[0]); got != want {
		t.Errorf("AnnotationHash = %s, want %s（子のテキストとメタデータだけの値）", got, want)
	}
}

// 貼った画像の実体（files）はハッシュの入力に入らない（#102）。
//
// 画像はシーンの外（board_files）へ移すので、移す前と後で同じシーンが同じ
// ハッシュになる必要がある。入力に入っていると、移しただけで作成済みの注釈が
// 一斉に「変更あり」に落ちる。画像の要素（fileId）は両方に残す。抜くのは実体だけ。
func TestAnnotationHash_IgnoresFiles(t *testing.T) {
	t.Parallel()

	image := `{"id":"img-1","type":"image","fileId":"file-1","frameId":"annot-1"}`
	elements := strings.Join([]string{annotFrame, childText, image}, ",")

	parse := func(raw string) domain.Scene {
		t.Helper()
		s, err := domain.ParseScene([]byte(raw))
		if err != nil {
			t.Fatalf("ParseScene: %v", err)
		}
		return s
	}

	withFiles := parse(`{"type":"excalidraw","elements":[` + elements + `],
		"files":{"file-1":{"id":"file-1","mimeType":"image/png",
		                   "dataURL":"data:image/png;base64,AAAA","created":1}}}`)
	withoutFiles := parse(`{"type":"excalidraw","elements":[` + elements + `]}`)

	if got, want := withoutFiles.AnnotationHash(withoutFiles.Annotations()[0]),
		withFiles.AnnotationHash(withFiles.Annotations()[0]); got != want {
		t.Errorf("files を抜くとハッシュが変わる: got %s, want %s", got, want)
	}
}

// 文字は、集めた経路によらず要素の並び順で返す。並びは解釈のプロンプトと、解釈の
// ジョブの鍵に入る。呼ぶたびに入れ替わると、同じ囲みの解釈が別のジョブになる。
func TestAnnotationTexts_KeepsElementOrder(t *testing.T) {
	t.Parallel()

	var elements, want []string
	elements = append(elements, annotFrame)
	want = append(want, "annot-1")
	for i := range 20 {
		label, text := fmt.Sprintf("label-%d", 99-i), fmt.Sprintf("text-%d", 99-i)
		elements = append(elements,
			fmt.Sprintf(`{"id":"box-%d","type":"rectangle","frameId":"annot-1"}`, i),
			fmt.Sprintf(`{"id":%q,"type":"text","text":"x","containerId":"box-%d"}`, label, i),
			fmt.Sprintf(`{"id":%q,"type":"text","text":"x","frameId":"annot-1"}`, text))
		want = append(want, label, text)
	}

	var got []string
	for _, e := range scene(t, elements...).AnnotationTexts("annot-1") {
		got = append(got, e.ID)
	}
	if !slices.Equal(got, want) {
		t.Errorf("AnnotationTexts() の並び = %v, want %v", got, want)
	}
}

// 注釈ごとの読み取りが、シーン全体を辿り直さないこと。辿り直すと、かかる時間が
// 「注釈の数 × 要素の数」になる。このシーン（約 9 MB）で数分かかり、そのあいだ
// ボードの一覧が返らない。いまは 1 秒かからないので、遅い CI でも上限に届かない。
func TestAnnotationReads_DoNotScanWholeScene(t *testing.T) {
	t.Parallel()

	const (
		n     = 20_000
		limit = 5 * time.Second
	)
	elements := make([]string, 0, 7*n+1)
	for i := range n {
		elements = append(elements,
			fmt.Sprintf(`{"id":"a%d","type":"frame","name":"n","customData":{"etoki":{}}}`, i),
			fmt.Sprintf(`{"id":"w%d","type":"arrow","frameId":"a%d","startBinding":{"elementId":"a%d"},"endBinding":{"elementId":"t"}}`, i, i, i))
	}
	// 矢印の結び先と同じ ID の、削除された要素を並べる。端を引くたびにこの並びを
	// 辿る形でも、かかる時間は同じだけ伸びる。
	elements = append(elements, `{"id":"t","type":"rectangle"}`)
	for range 5 * n {
		elements = append(elements, `{"id":"t","type":"rectangle","isDeleted":true}`)
	}
	s := scene(t, elements...)
	annotations := s.Annotations()
	if len(annotations) != n {
		t.Fatalf("注釈 = %d 件, want %d", len(annotations), n)
	}

	// 読み取りの口を全部通す。1 つだけ辿り直す形に戻っても落ちるようにする。
	reads := map[string]func(domain.Annotation){
		"AnnotationHash":        func(a domain.Annotation) { s.AnnotationHash(a) },
		"AnnotationTexts":       func(a domain.Annotation) { s.AnnotationTexts(a.ID) },
		"AnnotationConnections": func(a domain.Annotation) { s.AnnotationConnections(a.ID) },
	}
	for name, read := range reads {
		start := time.Now()
		for i, a := range annotations {
			read(a)
			if elapsed := time.Since(start); elapsed > limit {
				t.Fatalf("%s が %d / %d 件で %s かかった, want 全件で %s 以内", name, i+1, n, elapsed, limit)
			}
		}
	}
}

func TestParseScene_Invalid(t *testing.T) {
	t.Parallel()

	if _, err := domain.ParseScene([]byte(`{`)); err == nil {
		t.Error("ParseScene: want error for malformed json, got nil")
	}
}

// customData を持たない要素があってもパースは壊れない。
func TestParseScene_TolerantOfUnknownFields(t *testing.T) {
	t.Parallel()

	raw := `{"type":"excalidraw","version":2,"source":"https://excalidraw.com",
	         "elements":[{"id":"x","type":"rectangle","strokeColor":"#000","seed":1}],
	         "appState":{"viewBackgroundColor":"#fff"}}`

	s, err := domain.ParseScene([]byte(raw))
	if err != nil {
		t.Fatalf("ParseScene: %v", err)
	}
	if len(s.Elements) != 1 {
		t.Errorf("要素数 = %d, want 1", len(s.Elements))
	}
}

// 知らない粒度と種別は、指定なしに丸めずに弾く（ADR 0047）。指定なし（空）と
// 既知の値は通す。常に弾く実装を通さないため、通す側も並べる。
func TestAnnotation_CheckMeta(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name    string
		a       domain.Annotation
		wantErr bool
	}{
		{"指定なし", domain.Annotation{}, false},
		{"既知の値", domain.Annotation{
			Granularity: domain.GranularityEpic, Kind: domain.DiagramKindSequence}, false},
		{"知らない粒度", domain.Annotation{Granularity: "project"}, true},
		{"知らない種別", domain.Annotation{Kind: "gantt"}, true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()

			if err := tt.a.CheckMeta(); (err != nil) != tt.wantErr {
				t.Errorf("CheckMeta() = %v, wantErr %v", err, tt.wantErr)
			}
		})
	}
}
