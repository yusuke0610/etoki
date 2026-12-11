// Package domain は etoki のエンティティと、外部に触れない純粋ロジックを持つ。
package domain

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"io"
	"slices"
	"strings"

	"golang.org/x/text/unicode/norm"
)

// ContentHash は注釈範囲の内容から算出したハッシュ。
type ContentHash string

// Granularity は開発者が注釈に指定する粒度。
type Granularity string

// Granularity の取りうる値。
//
// ゼロ値が GranularityAuto になるよう空文字にしている。粒度の指定は任意であり、
// 「指定しない」が既定の状態であるため。
const (
	// GranularityAuto は粒度を指定せず LLM に委ねることを表す。
	GranularityAuto Granularity = ""
	// GranularityEpic は範囲全体を epic として扱うよう指示する。
	GranularityEpic Granularity = "epic"
	// GranularityIssue は範囲全体を issue として扱うよう指示する。
	GranularityIssue Granularity = "issue"
)

// Valid は g が定義済みの粒度かどうかを返す。
func (g Granularity) Valid() bool {
	switch g {
	case GranularityAuto, GranularityEpic, GranularityIssue:
		return true
	default:
		return false
	}
}

// TextElement は注釈範囲に含まれる Excalidraw のテキスト要素。
type TextElement struct {
	// ID は Excalidraw 要素の ID。
	ID string
	// Text は要素のテキスト。
	Text string
	// Original は折り返す前のテキスト（Excalidraw の originalText）。無ければ空。
	//
	// Text は図形の幅で自動的に折り返したあとの文字で、日本語では語の途中に改行が
	// 入る（「チームの開\n発者」）。解釈にもハッシュにも Original を使う（Unwrapped）。
	Original string
}

// Unwrapped は折り返す前の文字。originalText を持たない古いシーンでは Text。
//
// **解釈もハッシュもこれを読む**（#413 / #418）。Text は箱の幅で改行の位置が
// 動くので、ハッシュに使うと幅を変えただけで「変更あり」になる。
func (t TextElement) Unwrapped() string {
	if t.Original != "" {
		return t.Original
	}
	return t.Text
}

// ArrowLink は content_hash に入れる、人がつないだ矢印 1 本（#418）。
//
// 解釈に渡すつながり（Connection）とは**別の形で持つ。** あちらは LLM が読む
// ための名前で、こちらは「何と何をつないだか」を要素 ID で見る。名前で見ると、
// 同じ文字の別の箱へつなぎ直しても気づけない。
type ArrowLink struct {
	// ID は矢印の要素 ID。テキストと同じく ID で並べるので、重なりの順は入らない。
	ID string
	// Start / End は始点・終点のつながり。
	Start, End LinkEnd
	// StartHead / EndHead は始点側・終点側に矢じりがあるか。形は見ない。
	StartHead, EndHead bool
}

// LinkEnd は矢印の端が何につながっているか。
type LinkEnd struct {
	// Bound は何かにつながっているか。
	Bound bool
	// Inside はつながっている先が囲みの中にあるか。
	Inside bool
	// ElementID は囲みの中の結び先の要素 ID。**囲みの外なら読まない**
	// （ADR 0096 と同じく、外の何につないだかは囲みの中身ではない）。
	ElementID string
}

// ハッシュ入力の区切りに使う制御文字。
//
// 通常のテキストに現れないバイトを使うことで、要素の境界とテキスト本体が
// 混同されるのを防ぐ。例えば区切りに改行を使うと、改行を含むテキスト 1 件と
// 2 件の要素が同じ入力になりうる。
const (
	unitSep   = 0x1F // 要素 ID とテキストの区切り
	recordSep = 0x1E // 要素と要素の区切り
	groupSep  = 0x1D // テキスト・矢印・粒度指定・図の種別の節の区切り
)

// 矢印の端の書き方。どれも 1 バイトの印を先に置き、結び先の要素 ID は長さを
// 付けて書く（writeID）。
const (
	linkEndUnbound = 'n' // つながっていない
	linkEndOutside = 'o' // 囲みの外につながっている（相手は書かない）
	linkEndInside  = 'i' // 囲みの中につながっている（続けて要素 ID）
)

// ComputeContentHash は注釈範囲のテキスト要素と、人がつないだ矢印、粒度指定・
// 図の種別からハッシュを算出する。
//
// 算出対象は**囲みの中に人が書いたものと、読み方として人が選んだもの**
// （ADR 0093）。テキストは折り返す前の文字（Unwrapped）で見る。矢印は何と何を
// つないだかと矢じりの有無だけで、図形の形・座標・重なりの順は検知しない。
// これは既知の限界であり、仕様として受け入れている。開発者はいつでも手動で
// 再実行できるため、検知漏れが取り返しのつかない状態にはならない。
//
// **粒度と種別は図形ではなくメタデータなので、テキストと同じ入力に含める。**
// どちらも解釈のプロンプトに載る（granularityInstruction / kindInstruction）
// ので、変えれば LLM が読む前提が変わる。含めないと、種別を差し替えても
// created のままになり、前の種別で作った draft issue が最新であるかのように
// 見える。
func ComputeContentHash(elements []TextElement, links []ArrowLink, g Granularity, k DiagramKind) ContentHash {
	// 呼び出し側のスライスを並べ替えないよう複製する。
	sorted := slices.Clone(elements)
	slices.SortStableFunc(sorted, func(a, b TextElement) int {
		return strings.Compare(a.ID, b.ID)
	})

	h := sha256.New()
	for _, e := range sorted {
		h.Write([]byte(e.ID))
		h.Write([]byte{unitSep})
		h.Write([]byte(normalizeText(e.Unwrapped())))
		h.Write([]byte{recordSep})
	}

	// **矢印も ID で並べる。** 要素の並びは重なりの順で、「前面へ移動」だけで
	// 変わる。並びのまま書くと、つながりは同じなのに「変更あり」になる。
	sortedLinks := slices.Clone(links)
	slices.SortStableFunc(sortedLinks, func(a, b ArrowLink) int {
		return strings.Compare(a.ID, b.ID)
	})
	h.Write([]byte{groupSep})
	for _, l := range sortedLinks {
		writeID(h, l.ID)
		writeLinkEnd(h, l.Start, l.StartHead)
		writeLinkEnd(h, l.End, l.EndHead)
		h.Write([]byte{recordSep})
	}

	h.Write([]byte{groupSep})
	h.Write([]byte(g))

	// **区切りを挟む。** 詰めて書くと、粒度と種別の境目が動いただけの別の
	// 組み合わせ（"e" + "pic" と "epic" + 指定なし）が同じ入力になる。
	//
	// **指定なしでも書く。** 書かない形にすれば種別を持つ前の値と一致させられる
	// が、算出の入力が種別の有無で分岐することになる。分岐は「なぜここだけ
	// 特別なのか」を知らないと消せない形で残るので、一度きりの移行のために
	// 恒久的な分岐を抱えない（ADR 0047）。移行の代償は、既存の created な注釈が
	// 一度だけ changed に見えることで、再実行すれば揃う。
	h.Write([]byte{groupSep})
	h.Write([]byte(k))

	return ContentHash(hex.EncodeToString(h.Sum(nil)))
}

// writeLinkEnd は矢印の片方の端を書く。矢じりの有無を先に、結び先を後に置く。
func writeLinkEnd(h io.Writer, end LinkEnd, head bool) {
	headByte := byte('0')
	if head {
		headByte = '1'
	}
	_, _ = h.Write([]byte{unitSep, headByte})
	switch {
	case !end.Bound:
		_, _ = h.Write([]byte{linkEndUnbound})
	case !end.Inside:
		_, _ = h.Write([]byte{linkEndOutside})
	default:
		_, _ = h.Write([]byte{linkEndInside})
		writeID(h, end.ElementID)
	}
}

// writeID は矢印と結び先の要素 ID を、バイト長を先に付けて書く。
//
// **区切り文字に頼らない。** 保存の検証は ID の文字を絞らないので、区切りと
// 同じバイトを含む ID も届く。区切りだけで並べると、両端が囲みの中にある
// 矢印で「u」と「v␟0iw」をつないだものと、「u␟0iv」と「w」をつないだもの
// が同じ並びになり、つなぎ直しても作成済みのまま見える。長さを先に書けば、
// ID がどんなバイトを含んでも境目は 1 通りに決まる。
func writeID(h io.Writer, id string) {
	_, _ = h.Write(binary.AppendUvarint(nil, uint64(len(id))))
	_, _ = h.Write([]byte(id))
}

// normalizeText は表示上まったく同じテキストが同じバイト列になるよう整える。
//
// 正規化しないと、編集環境の違い（改行コード）や入力方式の違い（合成済みか
// 結合文字か）だけで「変更あり」と誤判定してしまう。
//
// **epic のタイトルの重複判定（normalizeTitle）も同じ正規化を使う**（ADR 0028）。
// 「見た目が同じものは同じ」の定義をここ 1 つに保つため。ハッシュの都合だけで
// 変えると、タイトルの衝突判定も一緒に動く。
func normalizeText(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	s = norm.NFC.String(s)

	lines := strings.Split(s, "\n")
	for i, line := range lines {
		lines[i] = strings.TrimRight(line, " \t")
	}

	return strings.Join(lines, "\n")
}
