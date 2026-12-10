import type { Granularity } from "../../api/types";
import type { AnnotationBox } from "../../excalidraw/annotationOverlay";
import { GRANULARITY_LABEL } from "./annotationLabel";

type Props = {
  /** 重ねる枠。いまの見え方に合わせて算出済みのもの（annotationOverlay.ts）。 */
  boxes: AnnotationBox[];
  /**
   * 札に出す見出し（`annotationLabels`）。保存済みの一覧に在る注釈だけ引ける。
   * 引けない注釈（絵にしてまだ保存していないもの）は番号を持たない。
   */
  labels: ReadonlyMap<string, string>;
};

/**
 * 注釈にした frame をキャンバス上で見分けられるようにする。
 *
 * 注釈の判定規則は「frame かつ customData.etoki を持つ」であり、ユーザーが
 * ブレスト中に使った frame と混在するのが前提（CLAUDE.md）。混在させておいて
 * 見分ける手段が無いのは、状態を見せるという中核思想 3 に届いていない。
 *
 * **キャンバスには重ねるだけで、要素には触らない。** frame は Excalidraw の
 * フレームツールで作らせると決めてあり（CLAUDE.md）、見た目のために名前や
 * customData 以外を書き換えると、ユーザーの持ちものを etoki が変えることになる。
 *
 * **押せない。** 飛び先は注釈の詳細の「キャンバスで見る」が持っている（ADR 0022 の
 * 追記）。ここに操作を
 * 足すと、キャンバス上のクリックが Excalidraw と取り合いになる。
 */
export function AnnotationOverlay({ boxes, labels }: Props) {
  return (
    // 読み上げには出さない。同じ情報はパネルが一覧として持っており、
    // こちらは位置を見せるためだけの飾り。二重に読み上げると、注釈の数だけ
    // 同じ見出しが並ぶ。
    <div className="annotation-overlay" aria-hidden="true">
      {boxes.map((box) => (
        <div
          key={box.id}
          className="annotation-overlay-frame"
          style={{
            left: `${box.left}px`,
            top: `${box.top}px`,
            width: `${box.width}px`,
            height: `${box.height}px`,
          }}
        >
          <span className="annotation-overlay-badge">
            {/*
              一覧と同じ見出しにする（#517、ADR 0022 の追記）。名前が無ければ一覧の
              「絵N」。**番号はキャンバスの並びではなく、一覧の中の位置**で、注釈ごとに
              1 つに決まる。カードの「絵1」がキャンバスのどれかを、選ばずに見て
              分かるようにするため。保存するまで一覧に無い注釈は番号なしの「絵」。
            */}
            {badgeText(labels.get(box.id) ?? "絵", box.granularity)}
          </span>
        </div>
      ))}
    </div>
  );
}

function badgeText(label: string, granularity: Granularity): string {
  return granularity === "" ? label : `${label} ${GRANULARITY_LABEL[granularity]}`;
}
