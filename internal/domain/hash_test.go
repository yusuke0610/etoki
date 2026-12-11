package domain_test

import (
	"testing"

	"github.com/yusuke0610/etoki/internal/domain"
)

// baseElements はほとんどのケースで出発点にする要素列。
func baseElements() []domain.TextElement {
	return []domain.TextElement{
		{ID: "a", Text: "決済フローを見直す"},
		{ID: "b", Text: "Stripe の SDK が古い"},
	}
}

// hash は種別を指定しない既定の呼び出し。種別を見るケースだけが
// hashOfKind を使う。
func hash(elems []domain.TextElement, g domain.Granularity) domain.ContentHash {
	return domain.ComputeContentHash(elems, nil, g, domain.DiagramKindUnspecified)
}

func hashOfKind(
	elems []domain.TextElement, g domain.Granularity, k domain.DiagramKind,
) domain.ContentHash {
	return domain.ComputeContentHash(elems, nil, g, k)
}

// hashOfLinks は矢印のつながりを見るケースの呼び出し。
func hashOfLinks(links []domain.ArrowLink) domain.ContentHash {
	return domain.ComputeContentHash(baseElements(), links, domain.GranularityAuto, domain.DiagramKindUnspecified)
}

// baseLinks は矢印のつながりを見るケースの出発点。囲みの中どうしをつないだ
// 矢印と、片方が囲みの外につながった矢印。
func baseLinks() []domain.ArrowLink {
	return []domain.ArrowLink{
		{
			ID:      "a1",
			Start:   domain.LinkEnd{Bound: true, Inside: true, ElementID: "u"},
			End:     domain.LinkEnd{Bound: true, Inside: true, ElementID: "w"},
			EndHead: true,
		},
		{
			ID:      "a2",
			Start:   domain.LinkEnd{Bound: true, Inside: true, ElementID: "w"},
			End:     domain.LinkEnd{Bound: true},
			EndHead: true,
		},
	}
}

// A-1: テキスト要素が 0 件でも算出できる。
func TestComputeContentHash_NoElements(t *testing.T) {
	t.Parallel()

	got := hash(nil, domain.GranularityAuto)
	if got == "" {
		t.Fatal("hash is empty")
	}
	if got != hash([]domain.TextElement{}, domain.GranularityAuto) {
		t.Error("nil と空スライスで結果が異なる")
	}
}

// A-2: 要素の並び順はハッシュに影響しない。
func TestComputeContentHash_OrderIndependent(t *testing.T) {
	t.Parallel()

	forward := baseElements()
	reversed := []domain.TextElement{forward[1], forward[0]}

	if hash(forward, domain.GranularityAuto) != hash(reversed, domain.GranularityAuto) {
		t.Error("並び順でハッシュが変わっている")
	}
}

// A-3: テキスト内容が変わればハッシュも変わる。
func TestComputeContentHash_TextChangeAltersHash(t *testing.T) {
	t.Parallel()

	changed := baseElements()
	changed[0].Text += "。"

	if hash(baseElements(), domain.GranularityAuto) == hash(changed, domain.GranularityAuto) {
		t.Error("テキストを変えてもハッシュが変わらない")
	}
}

// A-4: テキストが同じでも要素 ID が違えばハッシュは変わる。
func TestComputeContentHash_ElementIDIsPartOfHash(t *testing.T) {
	t.Parallel()

	renamed := baseElements()
	renamed[0].ID = "z"

	if hash(baseElements(), domain.GranularityAuto) == hash(renamed, domain.GranularityAuto) {
		t.Error("要素 ID を変えてもハッシュが変わらない")
	}
}

// A-5: 改行コードの違いは同一視する。
func TestComputeContentHash_NormalizesLineEndings(t *testing.T) {
	t.Parallel()

	lf := []domain.TextElement{{ID: "a", Text: "一行目\n二行目"}}
	crlf := []domain.TextElement{{ID: "a", Text: "一行目\r\n二行目"}}
	cr := []domain.TextElement{{ID: "a", Text: "一行目\r二行目"}}

	want := hash(lf, domain.GranularityAuto)
	if hash(crlf, domain.GranularityAuto) != want {
		t.Error("CRLF が LF と同一視されていない")
	}
	if hash(cr, domain.GranularityAuto) != want {
		t.Error("CR が LF と同一視されていない")
	}
}

// A-6: 行末の空白の有無は同一視する。
func TestComputeContentHash_IgnoresTrailingWhitespace(t *testing.T) {
	t.Parallel()

	plain := []domain.TextElement{{ID: "a", Text: "一行目\n二行目"}}
	padded := []domain.TextElement{{ID: "a", Text: "一行目   \n二行目\t"}}

	if hash(plain, domain.GranularityAuto) != hash(padded, domain.GranularityAuto) {
		t.Error("行末の空白でハッシュが変わっている")
	}
}

// A-7: Unicode の合成済み文字と結合文字を同一視する。
func TestComputeContentHash_NormalizesUnicode(t *testing.T) {
	t.Parallel()

	// この 2 つは見た目が同じで、バイト列だけが違う。エディタや自動整形が
	// 片方を正規化するとテストが「同じ文字列同士の比較」に化けて無言で
	// 通ってしまうため、直下のガードで検出する。
	const (
		nfcGa = "が"  // が（合成済み）
		nfdGa = "が" // か + 結合濁点
	)
	if nfcGa == nfdGa {
		t.Fatal("テストデータが正規化されている")
	}

	nfc := []domain.TextElement{{ID: "a", Text: nfcGa}}
	nfd := []domain.TextElement{{ID: "a", Text: nfdGa}}
	if hash(nfc, domain.GranularityAuto) != hash(nfd, domain.GranularityAuto) {
		t.Error("NFC と NFD が同一視されていない")
	}
}

// A-8, A-9: 粒度指定はハッシュに含まれる。
func TestComputeContentHash_GranularityIsPartOfHash(t *testing.T) {
	t.Parallel()

	auto := hash(baseElements(), domain.GranularityAuto)
	epic := hash(baseElements(), domain.GranularityEpic)
	issue := hash(baseElements(), domain.GranularityIssue)

	if auto == epic {
		t.Error("指定なしと epic が同じハッシュになっている")
	}
	if epic == issue {
		t.Error("epic と issue が同じハッシュになっている")
	}
	if auto == issue {
		t.Error("指定なしと issue が同じハッシュになっている")
	}
}

// 図の種別はハッシュに含まれる。
//
// **種別は解釈のプロンプトに載る**ので、差し替えれば LLM が読む前提が変わる。
// 含めないと、種別だけを変えたボードが created のまま残り、前の種別で作った
// draft issue が最新であるかのように見える。粒度と同じ扱い。
func TestComputeContentHash_KindIsPartOfHash(t *testing.T) {
	t.Parallel()

	unspecified := hashOfKind(baseElements(), domain.GranularityAuto, domain.DiagramKindUnspecified)

	seen := map[domain.ContentHash]domain.DiagramKind{
		unspecified: domain.DiagramKindUnspecified,
	}
	// **全種類を見る。** 1 つだけ確かめると、種別の一部しか入力に混ぜて
	// いない実装を素通りさせる。
	for _, k := range domain.DiagramKinds() {
		got := hashOfKind(baseElements(), domain.GranularityAuto, k)
		if before, dup := seen[got]; dup {
			t.Errorf("種別 %q と %q が同じハッシュになっている", before, k)
		}
		seen[got] = k
	}
}

// 粒度と種別の境目が区切られていること。
//
// 詰めて書くと、境目が動いただけの別の組み合わせが同じ入力になる。
// ElementBoundaryMatters と同じ形の確認。
func TestComputeContentHash_GranularityKindBoundaryMatters(t *testing.T) {
	t.Parallel()

	split := hashOfKind(baseElements(), domain.Granularity("e"), domain.DiagramKind("pic"))
	joined := hashOfKind(baseElements(), domain.GranularityEpic, domain.DiagramKindUnspecified)

	if split == joined {
		t.Error("粒度と種別の境界が区別されていない")
	}
}

// A-10: 要素を追加すればハッシュは変わる。
func TestComputeContentHash_AddingElementAltersHash(t *testing.T) {
	t.Parallel()

	added := append(baseElements(), domain.TextElement{ID: "c", Text: "Webhook の冪等化"})

	if hash(baseElements(), domain.GranularityAuto) == hash(added, domain.GranularityAuto) {
		t.Error("要素を追加してもハッシュが変わらない")
	}
}

// A-11: 図形だけの変更は検知しない。
//
// これはバグではなく仕様である。ハッシュの入力はテキスト要素と、人がつないだ
// 矢印のつながり（#418）だけなので、図形や座標をいくら動かしてもハッシュは
// 変わらない。ADR に記録した既知の限界を、後から善意で「直されて」しまわない
// ようテストで固定する。
func TestComputeContentHash_IgnoresNonTextChanges(t *testing.T) {
	t.Parallel()

	// 座標や図形は TextElement に含まれない。つまり図形だけを動かした
	// ボードから抽出される要素列は、変更前とまったく同一になる。
	before := baseElements()
	afterMovingShapesOnly := baseElements()

	if hash(before, domain.GranularityAuto) != hash(afterMovingShapesOnly, domain.GranularityAuto) {
		t.Error("テキスト以外の変更を検知してしまっている（仕様と異なる）")
	}
}

// A-12: 要素間でテキストを入れ替えるとハッシュは変わる。
func TestComputeContentHash_SwappingTextsAltersHash(t *testing.T) {
	t.Parallel()

	original := baseElements()
	swapped := []domain.TextElement{
		{ID: original[0].ID, Text: original[1].Text},
		{ID: original[1].ID, Text: original[0].Text},
	}

	if hash(original, domain.GranularityAuto) == hash(swapped, domain.GranularityAuto) {
		t.Error("ID とテキストの対応が変わってもハッシュが変わらない")
	}
}

// 区切り文字が正しく効いていることの確認。要素の分割位置が変わっても
// 同じハッシュにならないこと。
func TestComputeContentHash_ElementBoundaryMatters(t *testing.T) {
	t.Parallel()

	one := []domain.TextElement{{ID: "a", Text: "XY"}}
	two := []domain.TextElement{{ID: "a", Text: "X"}, {ID: "aY", Text: ""}}

	if hash(one, domain.GranularityAuto) == hash(two, domain.GranularityAuto) {
		t.Error("要素の境界が区別されていない")
	}
}

// 折り返す前の文字（originalText）で見る（#418）。
//
// text は図形の幅で折り返したあとの文字で、箱の幅を変えただけで改行の位置が
// 動く。中身は同じなので「変更あり」にしない。originalText を持たない古い
// シーンでは text を使うので、折り返していない文字なら、どちらで持っていても
// 同じ値になる。
func TestComputeContentHash_UsesUnwrappedText(t *testing.T) {
	t.Parallel()

	narrow := []domain.TextElement{{ID: "a", Text: "決済フロー\nを見直す", Original: "決済フローを見直す"}}
	wide := []domain.TextElement{{ID: "a", Text: "決済フローを見直\nす", Original: "決済フローを見直す"}}
	if hash(narrow, domain.GranularityAuto) != hash(wide, domain.GranularityAuto) {
		t.Error("折り返しの位置だけでハッシュが変わった")
	}

	edited := []domain.TextElement{{ID: "a", Text: "決済フロー\nを見直す", Original: "決済フローを作り直す"}}
	if hash(narrow, domain.GranularityAuto) == hash(edited, domain.GranularityAuto) {
		t.Error("折り返す前の文字を変えてもハッシュが変わらない")
	}

	legacy := []domain.TextElement{{ID: "a", Text: "決済フローを見直す"}}
	if hash(narrow, domain.GranularityAuto) != hash(legacy, domain.GranularityAuto) {
		t.Error("originalText の無い要素が、同じ文字の originalText を持つ要素と別のハッシュになる")
	}
}

// 人がつないだ矢印のつながりはハッシュの入力に入る（#418、ADR 0096）。
//
// つなぎ直しも、矢じりの付け外しも、囲みの中から外への付け替えも、囲みの
// 中に人が描いた事実の変更なので「変更あり」にする。
func TestComputeContentHash_LinksArePartOfHash(t *testing.T) {
	t.Parallel()

	base := hashOfLinks(baseLinks())
	if base == hashOfLinks(nil) {
		t.Fatal("矢印のつながりを足してもハッシュが変わらない")
	}

	cases := []struct {
		name   string
		mutate func(l []domain.ArrowLink) []domain.ArrowLink
	}{
		{"結び先を別の要素へつなぎ直す", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[0].End.ElementID = "x"
			return l
		}},
		{"囲みの中の結び先を外へ付け替える", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[0].End = domain.LinkEnd{Bound: true}
			return l
		}},
		{"結び先を外す", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[1].End = domain.LinkEnd{}
			return l
		}},
		{"終点の矢じりを外す", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[0].EndHead = false
			return l
		}},
		{"始点に矢じりを付ける", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[0].StartHead = true
			return l
		}},
		{"始点と終点を入れ替える", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[0].Start, l[0].End = l[0].End, l[0].Start
			return l
		}},
		{"矢印を引き直す（ID が変わる）", func(l []domain.ArrowLink) []domain.ArrowLink {
			l[0].ID = "a9"
			return l
		}},
		{"矢印を 1 本消す", func(l []domain.ArrowLink) []domain.ArrowLink { return l[:1] }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if hashOfLinks(tc.mutate(baseLinks())) == base {
				t.Error("ハッシュが変わらない")
			}
		})
	}
}

// 矢印は ID で並べる。要素の並び（重なりの順）が変わっても、つながりが同じなら
// 同じハッシュ（#418）。「前面へ移動」だけで「変更あり」にしない。
func TestComputeContentHash_LinksOrderIndependent(t *testing.T) {
	t.Parallel()

	links := baseLinks()
	reversed := []domain.ArrowLink{links[1], links[0]}
	if hashOfLinks(links) != hashOfLinks(reversed) {
		t.Error("矢印の並び順でハッシュが変わった")
	}
}

// 囲みの外の結び先は ID を入れない（ADR 0096 の「外の結び先は名前を出さない」と
// 同じ）。外の何につないでいるかは囲みの中身ではない。
func TestComputeContentHash_OutsideEndIgnoresTarget(t *testing.T) {
	t.Parallel()

	links := baseLinks()
	other := baseLinks()
	other[1].End.ElementID = "somewhere-else"
	if hashOfLinks(links) != hashOfLinks(other) {
		t.Error("囲みの外の結び先の ID でハッシュが変わった")
	}
}

// テキストの節と矢印の節は区切られている。区切りが無いと、矢印 1 本の書き方と
// 同じバイト列になるテキスト（ID が同じで、本文が端の書き方そのもの）が、
// 矢印と同じハッシュになる。
func TestComputeContentHash_TextAndLinkSectionsAreSeparate(t *testing.T) {
	t.Parallel()

	link := []domain.ArrowLink{{
		ID:    "a1",
		Start: domain.LinkEnd{Bound: true, Inside: true, ElementID: "u"},
		End:   domain.LinkEnd{Bound: true, Inside: true, ElementID: "w"},
	}}
	// 端 1 つの書き方は「区切り・矢じり（0/1）・印（i）・要素 ID」。
	lookalike := []domain.TextElement{{ID: "a1", Text: "0iu\x1f0iw"}}

	links := domain.ComputeContentHash(nil, link, domain.GranularityAuto, domain.DiagramKindUnspecified)
	texts := domain.ComputeContentHash(lookalike, nil, domain.GranularityAuto, domain.DiagramKindUnspecified)
	if links == texts {
		t.Error("テキストの節と矢印の節が区別されていない")
	}
}

// 結び先の ID が区切りと同じバイトを含んでも、別のつなぎ方と同じハッシュに
// ならない。区切りだけで並べると、2 つの結び先の境目がずれた組が同じ並びになる。
func TestComputeContentHash_LinkIDsKeepTheirBoundaries(t *testing.T) {
	t.Parallel()

	inside := func(id string) domain.LinkEnd {
		return domain.LinkEnd{Bound: true, Inside: true, ElementID: id}
	}
	hashOf := func(start, end string) domain.ContentHash {
		links := []domain.ArrowLink{{ID: "a1", Start: inside(start), End: inside(end)}}
		return domain.ComputeContentHash(nil, links, domain.GranularityAuto, domain.DiagramKindUnspecified)
	}

	if hashOf("u\x1f0iv", "w") == hashOf("u", "v\x1f0iw") {
		t.Error("結び先の境目がずれた組が同じハッシュになった")
	}
}

func TestGranularityValid(t *testing.T) {
	t.Parallel()

	valid := []domain.Granularity{
		domain.GranularityAuto,
		domain.GranularityEpic,
		domain.GranularityIssue,
	}
	for _, g := range valid {
		if !g.Valid() {
			t.Errorf("Granularity(%q).Valid() = false, want true", g)
		}
	}

	if domain.Granularity("project").Valid() {
		t.Error(`Granularity("project").Valid() = true, want false`)
	}
}
