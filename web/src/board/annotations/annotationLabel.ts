import type { AnnotationStatus, Granularity, ItemKind, SyncState } from "../../api/types";
import { DIAGRAM_KIND_LABELS } from "../diagram/diagramLabels";

/**
 * 注釈の 3 状態の見出し。右のパネルのカード、中央の面（解釈の結果）、ボード
 * 一覧のカードの件数（#200）に出す。**1 か所に置く。** 2 か所に書くと文言が割れる。
 */
export const STATE_LABEL: Record<SyncState, string> = {
  uncreated: "未作成",
  created: "作成済み",
  changed: "変更あり",
};

/**
 * 注釈の frame がキャンバスに無いことの知らせ（#279）。カード（`AnnotationPanel`）と
 * 詳細（`AnnotationDetail`）の両方が出す。**1 か所に置く。** 同じ状態が、画面の
 * 場所によって違う文で出ないようにする。
 */
export const OFF_CANVAS_NOTICE =
  "このフレームはキャンバスにありません。保存すると一覧からも消えます。";

/**
 * ボード全体で、GitHub に届いたか分からない書き込みがあることの知らせ
 * （ADR 0056）。削除の確認（`DeleteConfirm`）とボード一覧のカード（#442）が
 * 出す。**1 か所に置く。** 数え方も同じ（`unconfirmedWriteCount`）なので、
 * 同じ数が画面の場所によって違う文で出ないようにする。
 *
 * **「失敗」と書かない。** 届いたかどうかを etoki は知らない。
 */
export function unconfirmedWritesNotice(count: number): string {
  return `GitHub に届いたか分からない書き込みが ${count} 件あります。`;
}

/**
 * 粒度の見出し。
 *
 * パネルとキャンバスに重ねる枠で同じ語を出すためにここに置く。片方だけ
 * 言い換えると、同じ注釈が画面の場所によって違う粒度に見える。
 */
export const GRANULARITY_LABEL: Record<Granularity, string> = {
  "": "指定なし",
  epic: "epic",
  issue: "issue",
};

/**
 * 解釈で作るものの種別の見出し。
 *
 * 粒度（注釈に付けるメタデータ）とは別の型なので表も分ける。語が同じでも、
 * 片方に値を足したときにもう片方へ混ざらないようにするため。
 */
export const ITEM_KIND_LABEL: Record<ItemKind, string> = {
  epic: "epic",
  issue: "issue",
};

/**
 * 種別を選択肢に並べる順。**表そのものの並び。**
 *
 * 手書きの `<option>` にしない。`Record` は網羅を `tsc` が見るが、選択肢の
 * 並びは見ないので、契約に種別を足したときに黙って抜ける（`diagramKinds` と
 * 同じ形）。
 */
export function itemKinds(): ItemKind[] {
  return Object.keys(ITEM_KIND_LABEL) as ItemKind[];
}

/**
 * 注釈の見出し。名前が無ければ、サーバーが返した一覧の位置で採番する。
 *
 * Excalidraw の frame は既定で名前を持たず、キャンバス側もそれを `Frame` と
 * しか描かない（採番しない）。名前を頼りにすると、複数の注釈がすべて同じ
 * 見出しで並ぶ（ADR 0022）。
 *
 * **画面に並べた順では振らない**（#221、ADR 0022 の追記）。並び（`sortByState`）は
 * 保存で状態が変わるたびに動くので、そちらで振ると同じ注釈の番号が変わる。
 *
 * **この番号はキャンバスのラベルとは一致しない。** 一覧の中で項目同士を
 * 指し分けるためだけのもので、どのフレームかを確かめる手段は詳細の「キャンバスで
 * 見る」のほう。
 */
export function annotationLabel(name: string, index: number): string {
  // 「絵1」「絵2」（#248）。名前の代わりに補うだけで、frame の `name` には書かない
  // （`name` は解釈の入力で、書くと一覧の位置の番号を LLM が名前として読む、ADR 0078）。
  return name.trim() === "" ? numberedLabel(index) : name;
}

/**
 * 名前の無い注釈の番号の見出し（「絵1」）。一覧の位置から導く。
 *
 * 詳細は名前をキャンバスの値で出すので、名前を消した直後は保存済みの名前から
 * 作った見出しではなく、これを直接使う（旧名が見出しに残らない）。
 */
export function numberedLabel(index: number): string {
  return `絵${index + 1}`;
}

/**
 * 注釈 ID から見出しを引ける対応。
 *
 * 「選択中のフレーム」欄と「状態」欄で同じ注釈に同じ見出しを出すために作る。
 * 片方だけ名前、もう片方だけ番号になると、同じものが 2 つに見える。
 */
export function annotationLabels(annotations: AnnotationStatus[]): Map<string, string> {
  return new Map(annotations.map((a, i) => [a.id, annotationLabel(a.name, i)]));
}

/**
 * まだ注釈になっていない frame の見出し。
 *
 * 一覧に並んでいないので番号を持たない。ここで別に採番すると、意味の違う
 * 番号が同じ画面に 2 種類出る。
 */
export function frameLabel(name: string): string {
  return name.trim() === "" ? "名前のないフレーム" : name;
}

/**
 * 注釈のカードに出す要約 1 行（#201）。`粒度 epic · 種別 未指定 · GitHub に 2 件`。
 *
 * 粒度と種別はどちらも、選んでいなければ「未指定」と書く。粒度の選択肢の
 * 「指定なし」と語を変えるのは、ここが選ぶ場所ではなく、まだ選んでいないことを
 * 知らせる場所だから。**GitHub の件数は 1 件以上のときだけ添える。** 0 件を
 * 並べると、未作成のカードがどれも同じ長さの行で埋まる。
 */
export function annotationSummary(a: AnnotationStatus): string {
  const granularity = a.granularity === "" ? "未指定" : GRANULARITY_LABEL[a.granularity];
  const kind = a.kind === undefined ? "未指定" : DIAGRAM_KIND_LABELS[a.kind];
  const parts = [`粒度 ${granularity}`, `種別 ${kind}`];
  const created = a.items?.length ?? 0;
  if (created > 0) parts.push(`GitHub に ${created} 件`);
  return parts.join(" · ");
}
