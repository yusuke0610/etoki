import { FONT_FAMILY } from "@excalidraw/excalidraw";
import { describe, expect, it } from "vitest";

import { diagramKinds } from "../board/annotations/diagramLabels";
import {
  ETOKI_NAMESPACE,
  isAnnotation,
  markAsAnnotation,
  type SceneElement,
} from "./annotation";
import { BLANK_TEMPLATE, templateElements, templateScene } from "./template";

describe("templateScene", () => {
  // 空白のときはシーンを組み立てず、サーバーの既定に任せる。手元でも空の
  // シーンを作ると、同じものが 2 箇所になる。
  it("空白ならシーンを送らない", () => {
    expect(templateScene(BLANK_TEMPLATE)).toBeUndefined();
  });

  it("ひな形は読めるシーン JSON になる", () => {
    for (const kind of diagramKinds()) {
      const raw = templateScene(kind);
      expect(raw, kind).toBeTypeOf("string");

      const scene = JSON.parse(raw as string) as {
        type: string;
        elements: SceneElement[];
      };
      // サーバーの usecase.emptyScene と同じ形。読めない JSON を保存すると
      // 次に開いたときにボードごと開けなくなるので、入口の形は固定する。
      expect(scene.type, kind).toBe("excalidraw");
      expect(scene.elements.length, kind).toBeGreaterThan(0);
    }
  });
});

describe("templateElements", () => {
  // **ひな形が配るのは絵だけ**（ADR 0047）。etoki は frame を自前生成しない、
  // という線をひな形のためにも曲げない。どこを issue 化の対象にするかは、
  // これまでどおり人がフレームツールで囲んで決める。
  it("frame を作らず、注釈も作らない", () => {
    for (const kind of diagramKinds()) {
      const elements = templateElements(kind);

      expect(
        elements.filter((el) => el.type === "frame").map((el) => el.id),
        kind,
      ).toEqual([]);
      expect(
        elements.filter(isAnnotation).map((el) => el.id),
        kind,
      ).toEqual([]);
    }
  });

  // 人が囲んだあとに `Scene.AnnotationTexts`（Go 側）が拾えるかどうかは、
  // 「frame の直接の子」か「frame の子である図形のラベル」であるかで決まる。
  // **入れ子の frame は辿らない**（ADR 0047）ので、囲んだときに 1 段で
  // 収まる形になっていることをここで固定する。文字が抜けても画面には出ず、
  // 気づくのは LLM の出力を見たときになる。
  it("囲めば 1 段で拾える形になっている", () => {
    for (const kind of diagramKinds()) {
      const wrapped = wrappedTemplate(kind);
      const annotations = wrapped.filter(isAnnotation);
      expect(annotations, kind).toHaveLength(1);
      const annotation = annotations[0]!;

      const texts = wrapped.filter((el) => el.type === "text");
      expect(texts.length, kind).toBeGreaterThan(0);

      // 実際に囲んだ後の注釈の直接の子だけを見る。ひな形そのものから取ると、
      // frame を持たない全要素が top になり、入れ子の文字を見落としても通る。
      const top = new Set(
        wrapped.filter((el) => frameIdOf(el) === annotation.id).map((el) => el.id),
      );

      const lost = texts.filter((el) => {
        const container = containerIdOf(el);
        return !top.has(el.id) && !(container !== null && top.has(container));
      });
      expect(
        lost.map((el) => el.id),
        kind,
      ).toEqual([]);

      // 図形のラベルは containerId 経由、ER 図の属性行は frameId 経由で
      // AnnotationHash と解釈の入力に入る。囲んだ後もどちらも直接の子として
      // 残ることを、実際の wrapped scene で固定する。
      const labels = texts.filter((el) => containerIdOf(el) !== null);
      expect(labels.length, kind).toBeGreaterThan(0);
      expect(
        labels.every((el) => {
          const container = containerIdOf(el);
          return top.has(el.id) || (container !== null && top.has(container));
        }),
        kind,
      ).toBe(true);

      if (kind === "er") {
        const attributes = texts.filter((el) =>
          ["名前", "作成日時"].includes(textOf(el)),
        );
        expect(attributes.map(textOf)).toEqual([
          "名前",
          "作成日時",
          "名前",
          "作成日時",
          "名前",
          "作成日時",
        ]);
        expect(attributes.every((el) => top.has(el.id))).toBe(true);
      }
    }
  });

  // ひな形だけ手書き風に戻らないように（ADR 0095）。全種別を見る。
  it("線を揺らさず、文字は清書調の書体で置く", () => {
    for (const kind of diagramKinds()) {
      const elements = templateElements(kind) as (SceneElement &
        Record<string, unknown>)[];
      expect(new Set(elements.map((el) => el.roughness)), kind).toEqual(new Set([0]));
      const texts = elements.filter((el) => el.type === "text");
      expect(texts.length, kind).toBeGreaterThan(0);
      expect(new Set(texts.map((el) => el.fontFamily)), kind).toEqual(
        new Set([FONT_FAMILY.Nunito]),
      );
    }
  });

  // #517: 付箋の字が線の色（黄色）で描かれ、地との比が約 1.7:1 だった。字は
  // 地（入れ物の背景、無ければキャンバスの白）との比が AA（4.5:1）を切らない。
  // 全種別を見る。
  it("字は地との比が AA を切らない", () => {
    for (const kind of diagramKinds()) {
      const elements = templateElements(kind) as (SceneElement &
        Record<string, unknown>)[];
      const byId = new Map(elements.map((el) => [el.id, el]));
      for (const text of elements.filter((el) => el.type === "text")) {
        const container =
          typeof text.containerId === "string" ? byId.get(text.containerId) : undefined;
        const bg = container?.backgroundColor;
        const ground = typeof bg === "string" && bg !== "transparent" ? bg : "#ffffff";
        expect(
          contrast(text.strokeColor as string, ground),
          `${kind}: ${String(text.text)}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  // ブレストフェーズに etoki の構造（epic / issue）を持ち込まない（中核思想 1）。
  // ひな形が与えるのは設計の構造までで、構造化は解釈と開発者フェーズの仕事。
  it("ひな形に etoki の構造語を置かない", () => {
    for (const kind of diagramKinds()) {
      const words = templateElements(kind)
        .flatMap((el) => [(el as unknown as { text?: string }).text ?? "", el.name ?? ""])
        .join(" ")
        .toLowerCase();

      expect(words, kind).not.toContain("epic");
      expect(words, kind).not.toContain("issue");
    }
  });
});

/** `SceneElement` は etoki が使う分だけの形なので、帰属の 2 つは実体から読む。 */
function frameIdOf(el: SceneElement): string | null {
  return (el as unknown as { frameId?: string | null }).frameId ?? null;
}

function containerIdOf(el: SceneElement): string | null {
  return (el as unknown as { containerId?: string | null }).containerId ?? null;
}

function textOf(el: SceneElement): string {
  return (el as unknown as { text?: string }).text ?? "";
}

/**
 * ユーザーが全体を選んで frame で囲み、それを注釈にした直後のシーン。
 *
 * Excalidraw は既存の入れ子 frame とその中身を外側の frame へ移さない。
 * ここでも frame 自体と、すでに frame に属する要素は残す。そのため、ひな形が
 * 入れ子 frame を作ってしまうと、その中の文字が `lost` に現れる。
 */
function wrappedTemplate(kind: ReturnType<typeof diagramKinds>[number]): SceneElement[] {
  const annotationID = `template-${kind}-annotation`;
  const frame: SceneElement = {
    id: annotationID,
    type: "frame",
    name: `${kind} template`,
    customData: { [ETOKI_NAMESPACE]: {} },
  };
  const wrapped = templateElements(kind).map((el) => {
    if (el.type === "frame" || frameIdOf(el) !== null) return el;
    return { ...el, frameId: annotationID } as SceneElement;
  });

  return markAsAnnotation([...wrapped, frame], annotationID, "epic");
}

/** WCAG の相対輝度の比。`#rrggbb` だけを受ける。 */
function contrast(a: string, b: string): number {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (!m) throw new Error(`#rrggbb でない色: ${hex}`);
  const [r, g, b] = m.slice(1).map((h) => {
    const c = parseInt(h, 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
