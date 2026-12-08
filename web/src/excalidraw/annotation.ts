import type { DiagramKind, Granularity } from "../api/types";

/**
 * 注釈のメタデータを載せる customData のキー。
 *
 * Excalidraw の customData は任意の JSON を置ける共有領域なので、
 * 他のツールと衝突しないよう etoki の名前空間で包む。
 */
export const ETOKI_NAMESPACE = "etoki";

/**
 * 注釈のメタデータ。
 *
 * **Go 側（`internal/domain/scene.go` の `AnnotationMeta`）と揃える。片方だけ
 * 足すと壊れる。** フロントだけが読める形で持つと、サーバーからは見えず、
 * 解釈のプロンプトにも `content_hash` にも載らない。
 */
export type AnnotationMeta = {
  granularity: Granularity;
  /**
   * 開発者が選んだ図の種別。
   *
   * **省略可能。** 自分でフレームツールから作った注釈には種別が無い。
   * `Granularity` のように空文字を値に持たないのは、種別の語彙
   * （`DiagramKind`）を 1 つに保つため（`api/openapi.yaml` の `AnnotationStatus`）。
   */
  kind?: DiagramKind;
};

/** 最低限の要素形。ライブラリの型に依存せず純粋にテストするために持つ。 */
export type SceneElement = {
  id: string;
  type: string;
  isDeleted?: boolean;
  name?: string | null;
  customData?: Record<string, unknown>;
  /** シーン座標での位置と大きさ。注釈の枠を重ねる位置の計算に使う（annotationOverlay.ts）。 */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  /** テキスト要素の内容。保存すべき変更の判定に使う（dirty.ts）。 */
  text?: string;
  /** Excalidraw が中身を変えるたびに上げる番号。未保存の判定に使う（dirty.ts）。 */
  version?: number;
  /**
   * version と一緒に振り直す乱数。Excalidraw の履歴はこちらで変化を見る
   * （`changed` を参照）。
   */
  versionNonce?: number;
  /** 画像の実体を files から引く ID。未保存の判定にも使う（dirty.ts）。 */
  fileId?: string | null;
  /** 所属する group。表（table.ts）が 9 枚を 1 つにまとめるのに使う。 */
  groupIds?: readonly string[];
};

/**
 * 注釈かどうかを判定する。
 *
 * frame であることに加えて customData.etoki の存在を条件にしているのは、
 * ブレスト中にユーザーが自分の用途で frame を使っても注釈と誤認しないため。
 * この規則はバックエンド（internal/domain）と一致させる必要がある。
 */
export function isAnnotation(el: SceneElement): boolean {
  return el.type === "frame" && !el.isDeleted && hasMeta(el);
}

/**
 * customData.etoki の中で etoki が使うキー。値はどれも文字列。
 *
 * `satisfies` で `AnnotationMeta` のキーと突き合わせてある。メタデータにキーを
 * 足してここに足し忘れると、そのキーの型を見ないまま注釈と認めてしまうので、
 * `tsc` で落とす。
 */
const META_KEYS = {
  granularity: true,
  kind: true,
} as const satisfies Record<keyof AnnotationMeta, true>;

/**
 * customData.etoki が「メタデータとして読める形」で載っているか。
 *
 * **キーの有無ではなく中身の形を見る。** customData は他のツールも書ける共有
 * 領域なので、etoki 以外が置いた値が来うる。読めるのは、オブジェクトで、etoki が
 * 使うキー（`META_KEYS`）がどれも、無いか null か文字列のときだけ。Go 側
 * （`internal/domain/scene.go` の `annotationMeta`）がそう読むので、外れた形を
 * ここだけが注釈と認めると、画面に出る注釈がサーバーの解釈対象とずれる。
 * **キーの型が違う値（`{ granularity: 5 }`）も「メタデータが無い」と同じ扱い。**
 * etoki が使わないキーは型を問わず見ない。
 *
 * 配列を外すのは、JavaScript では配列も `typeof === "object"` になるため。
 */
function hasMeta(el: SceneElement): boolean {
  const meta = el.customData?.[ETOKI_NAMESPACE];
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return false;
  const fields = meta as Record<string, unknown>;
  return Object.keys(META_KEYS).every((key) => {
    const value = fields[key];
    return value === undefined || value === null || typeof value === "string";
  });
}

/** 要素から粒度を読む。注釈でなければ undefined。 */
export function granularityOf(el: SceneElement): Granularity | undefined {
  const meta = metaOf(el);
  if (!meta) return undefined;
  return meta.granularity ?? "";
}

/**
 * 要素から図の種別を読む。注釈でないか、種別を選んでいなければ undefined。
 *
 * **「注釈ではない」と「種別を選んでいない」を分けない。** どちらも
 * 「この囲みが何の図かは分からない」で、呼び出し側の打ち手は同じ。分けると、
 * 使う側が 2 つの undefined を区別する理由を探し始める。
 */
export function kindOf(el: SceneElement): DiagramKind | undefined {
  return metaOf(el)?.kind;
}

/** 要素からメタデータを読む。注釈でなければ undefined。 */
/**
 * 中身を変えた要素として返す。
 *
 * **version を上げ、versionNonce を振り直す。** Excalidraw の履歴は要素が
 * 変わったかを versionNonce で見るので、そのまま差し替えると「元に戻す」に
 * 積まれない（#144）。積まれないまま次の操作と一緒に記録され、戻すとこの
 * 変更ではなく直前に描いたものが消える。ライブラリ自身の `bumpVersion` と
 * 同じ組み合わせにしてある。未保存の判定（dirty.ts）は version を見ている。
 *
 * `bumpVersion` を import しないのは、このモジュールを Excalidraw の実体に
 * 依存させないため（純関数として vitest から読む）。
 */
function changed(el: SceneElement, next: Partial<SceneElement>): SceneElement {
  return {
    ...el,
    ...next,
    version: (el.version ?? 0) + 1,
    versionNonce: Math.floor(Math.random() * 2 ** 31),
  };
}

function metaOf(el: SceneElement): AnnotationMeta | undefined {
  if (!isAnnotation(el)) return undefined;
  return el.customData?.[ETOKI_NAMESPACE] as AnnotationMeta;
}

/**
 * frame を注釈にする。すでに注釈なら粒度だけを差し替える。
 *
 * **粒度以外のメタデータは残す。** テンプレートから始めた注釈は種別を
 * 持っているので、丸ごと置き換えると粒度を選び直しただけで種別が消える。
 * 消えたことは画面に出ず、次の解釈で「何の図か」が伝わらなくなるところまで
 * 誰も気づかない。
 *
 * 残すのは**メタデータとして読める形で載っているときだけ**。他のツールが
 * 置いた値の上に粒度を足すと、etoki のメタデータでないものを etoki のものに
 * してしまう（`isAnnotation` の判定と同じ線）。
 *
 * 要素は書き換えずに新しい配列を返す。Excalidraw は要素の同一性で再描画を
 * 判断するため、その場で書き換えると更新が反映されないことがある。
 */
export function markAsAnnotation(
  elements: readonly SceneElement[],
  frameId: string,
  granularity: Granularity,
): SceneElement[] {
  return elements.map((el) => {
    if (el.id !== frameId || el.type !== "frame") return el;
    const meta = metaOf(el);
    return changed(el, {
      customData: { ...el.customData, [ETOKI_NAMESPACE]: { ...meta, granularity } },
    });
  });
}

/**
 * 注釈の図の種別を差し替える。注釈でなければ何もしない。
 *
 * **粒度と別の口にする。** どちらも同じメタデータに載るが、選ぶ場面が違う
 * （粒度は「どう分解させるか」、種別は「何の図として読ませるか」）。1 つの
 * 関数に 2 つの引数を並べると、片方だけ変えたい呼び出しがもう片方の現在値を
 * 読み直して渡すことになり、読み違えたときに黙って上書きする。
 *
 * **注釈でない frame を注釈にはしない。** 種別だけを持つ注釈という状態を
 * 作らないため。注釈にするのは `markAsAnnotation` の仕事。
 */
export function setAnnotationKind(
  elements: readonly SceneElement[],
  frameId: string,
  kind: DiagramKind | undefined,
): SceneElement[] {
  return elements.map((el) => {
    if (el.id !== frameId) return el;
    const meta = metaOf(el);
    if (!meta) return el;

    // **「指定なし」はキーごと落とす。** 空文字を置くと DiagramKind に無い値が
    // シーンに載り、契約（`AnnotationStatus.kind` は省略可能）と形が食い違う。
    const next: AnnotationMeta = { ...meta, kind };
    if (kind === undefined) delete next.kind;

    return changed(el, { customData: { ...el.customData, [ETOKI_NAMESPACE]: next } });
  });
}

/**
 * 注釈の frame の名前を書き換える（#249）。注釈でなければ何もしない。
 *
 * **名前は frame の `name` そのものに書く。** キャンバスのラベルにも同じ名前が
 * 出るので、一覧とキャンバスの名前が揃う（ADR 0022 の「どのフレームか」）。
 * `name` は解釈の入力だが `content_hash` には入らないので、作成済みの注釈の名前を
 * 変えても状態は変わらない（#303）。表示用の名前を `customData` に別に持つ案は
 * 採らない。Go 側の `AnnotationMeta` と共有のテストデータまで動く（ADR 0079）。
 *
 * 前後の空白は落とし、空なら名前を外す（Excalidraw の既定の null）。**名前が
 * 変わらなければ要素をそのまま返す。** 書くと、何も変えていないのに未保存になり、
 * 「元に戻す」にも積まれる。
 */
export function setAnnotationName(
  elements: readonly SceneElement[],
  frameId: string,
  name: string,
): SceneElement[] {
  const trimmed = name.trim();
  const next = trimmed === "" ? null : trimmed;
  return elements.map((el) => {
    if (el.id !== frameId || !isAnnotation(el)) return el;
    if ((el.name ?? null) === next) return el;
    return changed(el, { name: next });
  });
}

/** 注釈の指定を外す。frame 自体は残す。 */
export function unmarkAnnotation(
  elements: readonly SceneElement[],
  frameId: string,
): SceneElement[] {
  return elements.map((el) => {
    if (el.id !== frameId) return el;
    const rest = { ...el.customData };
    delete rest[ETOKI_NAMESPACE];
    return changed(el, { customData: rest });
  });
}

/** 選択中の frame 1 つ。名前はパネルが見出しを出すために持つ。 */
export type SelectableFrame = {
  id: string;
  /** frame のラベル。Excalidraw の既定は null なので空文字に寄せてある。 */
  name: string;
};

/**
 * 選択中の要素のうち、注釈にできる frame を返す。
 *
 * 注釈は frame にしか付けられないので、UI 側で「何を選べばよいか」を
 * 案内できるようにここで絞り込む。ID だけでなく名前も返すのは、複数を選んだ
 * ときにパネルの項目が区別できなければ案内にならないため（ADR 0022）。
 */
export function selectableFrames(
  elements: readonly SceneElement[],
  selectedIds: Readonly<Record<string, boolean>>,
): SelectableFrame[] {
  return elements
    .filter((el) => el.type === "frame" && !el.isDeleted && selectedIds[el.id])
    .map((el) => ({ id: el.id, name: el.name ?? "" }));
}

/** シーンにいま在る frame の ID。パネルが「押しても飛べない」項目を出すために使う。 */
export function frameIds(elements: readonly SceneElement[]): string[] {
  return elements.filter((el) => el.type === "frame" && !el.isDeleted).map((el) => el.id);
}

/**
 * シーンにいま在る注釈の名前を、frame の ID で引けるようにする。名前が無ければ
 * 空文字。
 *
 * 注釈の詳細の名前欄がキャンバスに書いた値を出すために使う（粒度と種別と同じ、
 * `annotationMetas`）。**`AnnotationMeta` には入れない。** あちらは Go 側と同じ形を
 * 持つ `customData.etoki` の写しで、名前は frame の `name` にある。
 */
export function annotationNames(
  elements: readonly SceneElement[],
): Record<string, string> {
  const names: Record<string, string> = {};
  for (const el of elements) {
    if (!isAnnotation(el)) continue;
    names[el.id] = el.name ?? "";
  }
  return names;
}

/**
 * シーンにいま在る注釈の粒度と種別を、frame の ID で引けるようにする。
 *
 * 注釈の詳細の選択欄がキャンバスに書いた値を出すために使う。注釈の状態は保存済み
 * シーンが基準なので、選び直した値は次の保存まで状態の側には出てこない。
 */
export function annotationMetas(
  elements: readonly SceneElement[],
): Record<string, AnnotationMeta> {
  const metas: Record<string, AnnotationMeta> = {};
  for (const el of elements) {
    const granularity = granularityOf(el);
    if (granularity === undefined) continue;
    metas[el.id] = { granularity, kind: kindOf(el) };
  }
  return metas;
}
