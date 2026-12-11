package domain

import (
	"encoding/json"
	"fmt"
)

// Excalidraw の要素タイプのうち etoki が解釈するもの。
const (
	elementTypeFrame = "frame"
	elementTypeText  = "text"
	elementTypeArrow = "arrow"
)

// Scene は Excalidraw のシーン JSON のうち etoki が必要とする部分。
//
// Excalidraw の全スキーマは追わない。注釈の帰属とテキストの抽出に要る
// フィールドだけを読み、残りは無視して素通しする。
type Scene struct {
	Elements []Element `json:"elements"`

	// Files は貼った画像の実体。**保存されたシーンには入っていない**（ADR 0074）。
	//
	// 画像はシーンとは別に持つ（board_files）。入っているかどうかだけを見て、
	// 入口で弾くために読む。中身は解釈しない。
	Files map[string]json.RawMessage `json:"files"`
}

// Element は Excalidraw の要素。
type Element struct {
	ID        string `json:"id"`
	Type      string `json:"type"`
	IsDeleted bool   `json:"isDeleted"`

	// FrameID は所属する frame の ID。frame に入っていなければ nil。
	// Excalidraw 側が帰属を管理して書き込むフィールドであり、etoki は
	// 座標から帰属を推測しない。
	FrameID *string `json:"frameId"`

	// ContainerID はラベルとして紐づく図形の ID。
	// 図形の中に書かれたテキストは frame の直接の子にはならず、
	// コンテナ側に属する。抽出ではこちらも辿る必要がある。
	ContainerID *string `json:"containerId"`

	// Name は frame 要素のラベル。
	Name string `json:"name"`

	// Text はテキスト要素の本文。図形の幅で自動的に折り返したあとの文字。
	Text string `json:"text"`

	// OriginalText は折り返す前の本文。Excalidraw が持ち、無いシーンもある。
	OriginalText string `json:"originalText"`

	// FileID は画像の要素が指す、貼った画像の ID。画像でなければ空。
	// Excalidraw は null を置くこともあるが、空文字と同じ「指していない」に読む。
	FileID string `json:"fileId"`

	// CustomData は etoki が注釈のメタデータを載せる場所。
	CustomData *CustomData `json:"customData"`

	// StartBinding / EndBinding は矢印の両端がつながっている要素。つながって
	// いなければ nil。FrameID と同じく、人が矢印を図形につないだときに
	// Excalidraw が書き込むフィールドで、etoki は座標から結び先を推測しない
	// （ADR 0096）。
	StartBinding *Binding `json:"startBinding"`
	EndBinding   *Binding `json:"endBinding"`

	// StartArrowhead / EndArrowhead は矢じりの形。付いていなければ nil か空。
	StartArrowhead *string `json:"startArrowhead"`
	EndArrowhead   *string `json:"endArrowhead"`
}

// Binding は矢印の端がつながっている先。
type Binding struct {
	ElementID string `json:"elementId"`
}

// CustomData は Excalidraw 要素の customData のうち etoki が使う部分。
type CustomData struct {
	// Etoki は注釈のメタデータ。**生の JSON で受ける。**
	//
	// customData は Excalidraw が要素ごとに持つ共有領域で、他のツールも書ける
	// （web/src/excalidraw/annotation.ts）。etoki 以外がこのキーにオブジェクト
	// 以外を置きうる。ここを *AnnotationMeta で直接受けると json.Unmarshal が
	// **シーン全体で失敗する**ので、要素 1 つで ParseScene が通らなくなり、その
	// ボードの 3 状態判定も解釈も一切動かなくなる。読めるかどうかは要素ごとに
	// 決めたいので、生のまま受けて annotationMeta で読む。
	Etoki json.RawMessage `json:"etoki"`
}

// customData.etoki の中で etoki が使うキー。値はどれも文字列。
//
// TypeScript 側（web/src/excalidraw/annotation.ts の AnnotationMeta）の
// プロパティ名と揃える。annotationMeta がこの名前で 1 つずつ引く。
const (
	metaKeyGranularity = "granularity"
	metaKeyKind        = "kind"
)

// AnnotationMeta は注釈に付与するメタデータ。
//
// 規則は TypeScript 側（web/src/excalidraw/annotation.ts の AnnotationMeta）と
// 揃える。**片方だけ足すと壊れる。** フロントだけが読める形で持つと、種別が
// サーバーから見えず、解釈のプロンプトに載らない。
//
// **json のタグを持たない。** customData.etoki からは annotationMeta が
// キーごとに読む（metaKeyGranularity / metaKeyKind）。この構造体へ直に
// json.Unmarshal しないこと。理由は annotationMeta。
type AnnotationMeta struct {
	Granularity Granularity

	// Kind は開発者が選んだ図の種別。
	//
	// **省略可能。** 自分でフレームツールから作った注釈には種別が無い。
	// ゼロ値の DiagramKindUnspecified が「指定なし」で、Granularity と同じ
	// 扱いにしてある。
	//
	// **etoki のコードがここから図の読み方を導かない**（中核思想 2）。
	// 種別は開発者が明示的に選んだメタデータなので LLM に渡してよいが、
	// 「シーケンス図だからこの矢印は呼び出しだ」と読み始めた時点で、座標から
	// 構造を推測しているのと変わらなくなる。
	Kind DiagramKind
}

// Annotation は issue 化の対象として囲まれた範囲。
type Annotation struct {
	// ID は frame 要素の ID。マッピングの annotation_element_id になる。
	ID string
	// Name は frame のラベル。空でもよい。
	Name string
	// Granularity は開発者が指定した粒度。
	Granularity Granularity
	// Kind は開発者が選んだ図の種別。選んでいなければ DiagramKindUnspecified。
	Kind DiagramKind
}

// CheckMeta は注釈のメタデータが etoki の知っている値かを確かめる。
//
// **知らない値を「指定なし」に丸めない**（ADR 0047「粒度と同じ」）。丸めると、
// 開発者が指定したつもりの粒度や種別が黙って外れる。保存・解釈・作成の 3 つの
// 入口が同じ規則で見るよう、判定はここ 1 つに置く（#276）。
func (a Annotation) CheckMeta() error {
	if !a.Granularity.Valid() {
		return fmt.Errorf("unknown granularity %q on annotation %s", a.Granularity, a.ID)
	}
	if !a.Kind.Valid() {
		return fmt.Errorf("unknown diagram kind %q on annotation %s", a.Kind, a.ID)
	}
	return nil
}

// ParseScene はシーン JSON を読む。
func ParseScene(raw []byte) (Scene, error) {
	var s Scene
	if err := json.Unmarshal(raw, &s); err != nil {
		return Scene{}, fmt.Errorf("parse scene: %w", err)
	}
	return s, nil
}

// HasFiles はシーンが画像の実体を抱えているかを返す。
//
// 空の `files`（`{}` と null）は抱えていないと読む。Excalidraw の直列化は
// 画像が 1 枚も無くても `files` を書く。
func (s Scene) HasFiles() bool {
	return len(s.Files) > 0
}

// FileIDs はシーンが参照している画像の ID を、要素の並び順で重複なく返す。
//
// **参照しているのは、削除されていない要素の fileId。** 要素の種類は見ない。
// Excalidraw が保存する画像を選ぶとき（`serializeAsJSON` の
// filterOutDeletedFiles）と同じ規則にしてある。ここから外れた画像は保存で
// 消える（ADR 0074）。
//
// 規則は TypeScript 側（web/src/excalidraw/files.ts の referencedFileIds）と
// 揃える。**ずれると、フロントが送らなかった画像をサーバーが参照ありとして
// 待つか、送った画像を参照なしとして弾く。** 判定対象は
// testdata/file-reference-rule.json に置いて両方から読ませている。
func (s Scene) FileIDs() []string {
	seen := make(map[string]struct{})
	var ids []string
	for _, e := range s.Elements {
		if e.IsDeleted || e.FileID == "" {
			continue
		}
		if _, dup := seen[e.FileID]; dup {
			continue
		}
		seen[e.FileID] = struct{}{}
		ids = append(ids, e.FileID)
	}
	return ids
}

// isAnnotation は要素が etoki の注釈かどうかを返す。
//
// frame 要素であることに加えて customData.etoki の存在を条件にしているのは、
// ブレスト中にユーザーが自分の用途で frame を使っても注釈と誤認しないため。
func (e Element) isAnnotation() bool {
	return e.annotationMeta() != nil
}

// annotationMeta は要素から注釈のメタデータを読む。注釈でなければ nil。
//
// **「メタデータとして読めるか」までを見る。** 読めるのは、customData.etoki が
// オブジェクトで、etoki が使うキー（granularity / kind）がどれも、無いか null か
// 文字列のときだけ。null・オブジェクト以外・キーの型が違う値（{"granularity":5}）は
// **どれも「メタデータが無い」と同じ扱いにする。** キーの有無だけを見ると、
// 他のツールが置いた値まで注釈として拾う。
//
// 型が違う値を、注釈として拾ったうえで保存の CheckMeta に弾かせる形は採らない。
// 弾く先がボード全体の保存になり、他のツールが書いた値 1 つでボードを保存できなく
// なる。指定なしに丸める形も採らない。知らない値を丸めないのと同じ理由（CheckMeta）。
//
// **キーは大文字小文字まで一致させる。** だから構造体ではなく map で受け、キーごとに
// 読む。構造体へ json.Unmarshal すると encoding/json はキーの大文字小文字を
// 無視して照合するので、TypeScript が使わないキーとして無視する "Kind" を、Go だけが
// kind として読む（#516）。etoki が使わないキーは型を問わず無視する。
//
// 規則は TypeScript 側（web/src/excalidraw/annotation.ts の isAnnotation）と
// 一致させる。判定対象は testdata/annotation-rule.json に置いて両方から読ませている。
func (e Element) annotationMeta() *AnnotationMeta {
	if e.Type != elementTypeFrame || e.IsDeleted || e.CustomData == nil {
		return nil
	}

	// null は成功して nil の map になる。オブジェクト以外は失敗する。
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(e.CustomData.Etoki, &fields); err != nil || fields == nil {
		return nil
	}

	granularity, ok := metaString(fields, metaKeyGranularity)
	if !ok {
		return nil
	}
	kind, ok := metaString(fields, metaKeyKind)
	if !ok {
		return nil
	}
	return &AnnotationMeta{Granularity: Granularity(granularity), Kind: DiagramKind(kind)}
}

// metaString は customData.etoki のキー 1 つを文字列として読む。キーが無いか
// null なら空文字（指定なし）。文字列でなければ ok が false。
func metaString(fields map[string]json.RawMessage, key string) (value string, ok bool) {
	raw, found := fields[key]
	if !found {
		return "", true
	}
	var s *string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", false
	}
	if s == nil {
		return "", true
	}
	return *s, true
}

// Annotations はシーンに含まれる注釈を要素の並び順で返す。
func (s Scene) Annotations() []Annotation {
	var annotations []Annotation
	for _, e := range s.Elements {
		if !e.isAnnotation() {
			continue
		}
		// isAnnotation が非 nil を確かめた後なので、ここでは必ず読める。
		// 判定と読み出しで 2 度読むが、読む対象はフィールド 1 つの構造体で、
		// 通す回数もシーンの frame の数どまり。**名前を残すほうを採った。**
		// Element.isAnnotation は TypeScript の isAnnotation と対になるものとして
		// CLAUDE.md / web/CLAUDE.md / rv の観点表から名指しされている。
		meta := e.annotationMeta()
		annotations = append(annotations, Annotation{
			ID:          e.ID,
			Name:        e.Name,
			Granularity: meta.Granularity,
			Kind:        meta.Kind,
		})
	}
	return annotations
}

// AnnotationTexts は注釈に属するテキスト要素を返す。解釈の入力になる。
//
// 先頭に frame の名前を置き（名前があれば）、続けて子のテキストを並べる
// （childTexts）。名前は解釈の材料なので入れるが、**ハッシュには入れない**
// （AnnotationHash、ADR 0079）。
func (s Scene) AnnotationTexts(annotationID string) []TextElement {
	children := s.childTexts(annotationID)
	name := s.frameName(annotationID)
	if name == "" {
		return children
	}
	return append([]TextElement{{ID: annotationID, Text: name}}, children...)
}

// frameName は注釈の frame の名前を返す。名前が無ければ空文字。
func (s Scene) frameName(annotationID string) string {
	for _, e := range s.Elements {
		if !e.IsDeleted && e.ID == annotationID && e.Type == elementTypeFrame {
			return e.Name
		}
	}
	return ""
}

// childTexts は注釈の中に描かれたテキスト要素を返す。frame の名前は含まない。
//
// 集める経路は 2 つある。
//
//   - frame の直接の子（frameId が一致するテキスト要素）
//   - frame の子である図形に紐づくラベル（containerId が子の ID と一致）
//
// 後者を辿らないと、図形の中に書かれた文字がまるごとハッシュから抜ける。
//
// **入れ子の frame は辿らない**（ADR 0047）。内側の frame に入れた要素は
// frameId が内側を指すので、ここには出てこない。1 段だけを見る形は
// TestAnnotationTexts_DoesNotFollowNestedFrames が固定している。境界を描く
// テンプレートが frame ではなく矩形を使うのは、この線を越えないため。
func (s Scene) childTexts(annotationID string) []TextElement {
	childIDs := make(map[string]struct{})

	for _, e := range s.Elements {
		if e.IsDeleted {
			continue
		}
		if e.FrameID != nil && *e.FrameID == annotationID {
			childIDs[e.ID] = struct{}{}
		}
	}

	seen := make(map[string]struct{})
	var texts []TextElement

	for _, e := range s.Elements {
		if e.IsDeleted || e.Type != elementTypeText {
			continue
		}
		if _, dup := seen[e.ID]; dup {
			continue
		}
		if !insideAnnotation(e, childIDs) {
			continue
		}

		seen[e.ID] = struct{}{}
		texts = append(texts, TextElement{ID: e.ID, Text: e.Text, Original: e.OriginalText})
	}

	return texts
}

// insideAnnotation は要素が注釈の中にあるか。frame の直接の子（childIDs）か、
// 直接の子に containerId で紐づくテキスト（図形のラベル）なら中。childTexts と
// 矢印の結び先（boundArrows）で同じ規則を使う。片方だけ変えると、ハッシュに
// 入る文字と、結び先として渡す要素がずれる。
func insideAnnotation(e Element, childIDs map[string]struct{}) bool {
	if _, ok := childIDs[e.ID]; ok {
		return true
	}
	if e.Type != elementTypeText || e.ContainerID == nil {
		return false
	}
	_, ok := childIDs[*e.ContainerID]
	return ok
}

// ConnectionEnd は矢印の片方の端。
type ConnectionEnd struct {
	// Bound は何かにつながっているか。
	Bound bool
	// Inside はつながっている先が囲みの中にあるか。外の要素の名前は渡さない。
	// 解釈の入力は囲みの中身だけで、外の材料は背景として別に渡す（ADR 0093）。
	Inside bool
	// Name はつながっている先の文字（図形のラベルか、テキスト要素そのもの）。
	// 折り返す前の文字にする。囲みの外や、文字の無い図形なら空。
	Name string
}

// Connection は囲みの中の矢印 1 本が、何と何をつないでいるか。
type Connection struct {
	From, To ConnectionEnd
	// Label は矢印に書かれた文字（折り返す前）。無ければ空。
	Label string
	// FromHead / ToHead は始点側・終点側に矢じりがあるか。
	FromHead, ToHead bool
}

// AnnotationConnections は注釈の中の矢印が、何と何をつないでいるかを要素の
// 並び順で返す。解釈の入力になる（ADR 0096）。
//
// **読むのは人がつないだ事実だけ。** 結び先は Excalidraw が書き込んだ
// startBinding / endBinding で、座標や近さから「この矢印はあの図形に向いている」
// と決めない（中核思想 2）。矢印が何を意味するか（呼び出し、親子、多重度）も
// 決めない。それを読むのは LLM。
//
// **どちらの端もつながっていない矢印は返さない。** 結び先の事実が無く、ラベルは
// すでにテキストとして渡っている。**並べ替えない。** 上下の位置で並べると、
// 座標から順序を決めることになる。
//
// 入れ子の frame は辿らない（childTexts と同じ）。
func (s Scene) AnnotationConnections(annotationID string) []Connection {
	arrows, labels := s.boundArrows(annotationID)

	end := func(b boundEnd) ConnectionEnd {
		if !b.bound || !b.inside {
			return ConnectionEnd{Bound: b.bound}
		}
		name := labels[b.target.ID]
		if b.target.Type == elementTypeText {
			name = b.target.unwrapped()
		}
		return ConnectionEnd{Bound: true, Inside: true, Name: name}
	}

	var conns []Connection
	for _, a := range arrows {
		conns = append(conns, Connection{
			From: end(a.start), To: end(a.end), Label: labels[a.arrow.ID],
			FromHead: hasArrowhead(a.arrow.StartArrowhead), ToHead: hasArrowhead(a.arrow.EndArrowhead),
		})
	}
	return conns
}

// arrowLinks は注釈の中の矢印のつながりを、ハッシュに入れる形で返す（#418）。
//
// どの矢印を入れるか（少なくとも一方の端がつながったもの）と、結び先が囲みの
// 中か外かは AnnotationConnections と同じ規則（boundArrows）で決める。違うのは
// 結び先を名前ではなく要素 ID で書くことだけ。
func (s Scene) arrowLinks(annotationID string) []ArrowLink {
	arrows, _ := s.boundArrows(annotationID)

	end := func(b boundEnd) LinkEnd {
		if !b.bound || !b.inside {
			return LinkEnd{Bound: b.bound}
		}
		return LinkEnd{Bound: true, Inside: true, ElementID: b.target.ID}
	}

	links := make([]ArrowLink, 0, len(arrows))
	for _, a := range arrows {
		links = append(links, ArrowLink{
			ID: a.arrow.ID, Start: end(a.start), End: end(a.end),
			StartHead: hasArrowhead(a.arrow.StartArrowhead), EndHead: hasArrowhead(a.arrow.EndArrowhead),
		})
	}
	return links
}

// boundArrow は囲みの中の矢印のうち、少なくとも一方の端がつながっているもの。
type boundArrow struct {
	arrow      Element
	start, end boundEnd
}

// boundEnd は矢印の片方の端がつながっている先。
type boundEnd struct {
	bound, inside bool
	// target はつながっている要素。bound のときだけ意味がある。
	target Element
}

// boundArrows は注釈の中の矢印のうち、少なくとも一方の端がつながっているものを
// 要素の並び順で返す。あわせて、図形の ID からそのラベル（折り返す前の文字）を
// 引く表も返す。
//
// **解釈（AnnotationConnections）とハッシュ（arrowLinks）は、この 1 つの読み方を
// 通す。** 別々に書くと、解釈には渡るのにハッシュには入らない矢印（またはその
// 逆）ができる。
func (s Scene) boundArrows(annotationID string) ([]boundArrow, map[string]string) {
	children := make(map[string]struct{})
	byID := make(map[string]Element)
	labels := make(map[string]string)
	for _, e := range s.Elements {
		if e.IsDeleted {
			continue
		}
		byID[e.ID] = e
		if e.FrameID != nil && *e.FrameID == annotationID {
			children[e.ID] = struct{}{}
		}
		if e.Type == elementTypeText && e.ContainerID != nil {
			if _, dup := labels[*e.ContainerID]; !dup {
				labels[*e.ContainerID] = e.unwrapped()
			}
		}
	}

	resolve := func(b *Binding) boundEnd {
		if b == nil {
			return boundEnd{}
		}
		target, ok := byID[b.ElementID]
		if !ok {
			return boundEnd{}
		}
		return boundEnd{bound: true, inside: insideAnnotation(target, children), target: target}
	}

	var arrows []boundArrow
	for _, e := range s.Elements {
		// 削除した矢印は children に入っていないので、ここで落ちる。
		if _, ok := children[e.ID]; !ok || e.Type != elementTypeArrow {
			continue
		}
		start, end := resolve(e.StartBinding), resolve(e.EndBinding)
		if !start.bound && !end.bound {
			continue
		}
		arrows = append(arrows, boundArrow{arrow: e, start: start, end: end})
	}
	return arrows, labels
}

// unwrapped は折り返す前の本文。originalText を持たない古いシーンでは text。
func (e Element) unwrapped() string {
	return TextElement{Text: e.Text, Original: e.OriginalText}.Unwrapped()
}

func hasArrowhead(h *string) bool {
	return h != nil && *h != ""
}

// AnnotationHash は注釈のハッシュを算出する。
//
// 入力は子のテキスト、人がつないだ矢印のつながり（arrowLinks、#418）と
// メタデータ（粒度と図の種別）。**frame 自身の名前は
// 入れない**（ADR 0079、#303）。名前は人が読む見出しで、付け替えただけで
// 「変更あり」になると、状態を戻す道が絵解き直し（LLM と作成）しか無い。
// 名前は解釈の入力（AnnotationTexts）には残るので、次に絵解けば新しい名前で
// 読まれる。
func (s Scene) AnnotationHash(a Annotation) ContentHash {
	return ComputeContentHash(s.childTexts(a.ID), s.arrowLinks(a.ID), a.Granularity, a.Kind)
}
