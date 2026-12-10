import type { DiagramKind, Granularity } from "../src/api/types";

/**
 * 本物の LLM に絵解きさせて測るボード（#505）。
 *
 * **同じボードで何度でも測り直せるように、中身をここに固定する。** 作者の実際の
 * ボードは使わない。題材はどれも同じ架空の小さなプロダクト（社内の勉強会の
 * 申し込みサイト）で、種別と粒度を変えた 4 枚にしてある。
 *
 * 1 枚に注釈は 1 つ。同時に走らせられる解釈は既定で 1 つ（ADR 0044）で、
 * 1 つずつ測るほうが待ち時間を読みやすい。
 *
 * 足りないフィールドは取り込みのときにライブラリの復元が埋める
 * （`web/e2e-stack/stack.ts` の `brainstormFile` と同じ）。
 */
export type MeasureBoard = {
  /** ボード名と、結果の行の名前。 */
  name: string;
  /** 注釈の frame の名前。カードと詳細はこの名前で引く。 */
  annotation: string;
  kind: DiagramKind | undefined;
  granularity: Granularity;
  /** 取り込ませる `.excalidraw` の中身。 */
  file: string;
};

type Element = Record<string, unknown>;

/** etoki が置く文字と同じ書体（Nunito、ADR 0095）。 */
const FONT_FAMILY = 6;
const FONT_SIZE = 20;

/** frame の中に置く要素へ共通で付けるもの。 */
function inFrame(frameId: string): Element {
  return { frameId, roughness: 0, strokeColor: "#1e1e1e" };
}

/** 文字を持つ箱（付箋や構成要素）。文字は箱に結ぶ。 */
function box(
  frameId: string,
  id: string,
  x: number,
  y: number,
  text: string,
  options: { width?: number; height?: number; fill?: string } = {},
): Element[] {
  const width = options.width ?? 200;
  const height = options.height ?? 80;
  return [
    {
      ...inFrame(frameId),
      id,
      type: "rectangle",
      x,
      y,
      width,
      height,
      backgroundColor: options.fill ?? "transparent",
      fillStyle: "solid",
      boundElements: [{ type: "text", id: `${id}-text` }],
    },
    {
      ...inFrame(frameId),
      id: `${id}-text`,
      type: "text",
      x: x + 10,
      y: y + height / 2 - FONT_SIZE,
      width: width - 20,
      height: FONT_SIZE * 2,
      text,
      originalText: text,
      fontSize: FONT_SIZE,
      fontFamily: FONT_FAMILY,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: id,
    },
  ];
}

/** 箱に結ばない文字（見出しや書き込み）。 */
function note(frameId: string, id: string, x: number, y: number, text: string): Element {
  return {
    ...inFrame(frameId),
    id,
    type: "text",
    x,
    y,
    width: 24 * text.length,
    height: FONT_SIZE * 1.25,
    text,
    originalText: text,
    fontSize: FONT_SIZE,
    fontFamily: FONT_FAMILY,
  };
}

/**
 * 矢印。`from` と `to` を渡せば両端を箱に結ぶ（人がつないだ矢印、ADR 0096）。
 * `label` は矢印に結んだ文字。
 */
function arrow(
  frameId: string,
  id: string,
  start: [number, number],
  end: [number, number],
  options: { from?: string; to?: string; label?: string } = {},
): Element[] {
  const [x, y] = start;
  const dx = end[0] - x;
  const dy = end[1] - y;
  const elements: Element[] = [
    {
      ...inFrame(frameId),
      id,
      type: "arrow",
      x,
      y,
      width: Math.abs(dx),
      height: Math.abs(dy),
      points: [
        [0, 0],
        [dx, dy],
      ],
      endArrowhead: "arrow",
      startBinding:
        options.from === undefined ? null : { elementId: options.from, focus: 0, gap: 4 },
      endBinding:
        options.to === undefined ? null : { elementId: options.to, focus: 0, gap: 4 },
      boundElements:
        options.label === undefined ? [] : [{ type: "text", id: `${id}-label` }],
    },
  ];
  if (options.label !== undefined) {
    elements.push({
      ...inFrame(frameId),
      id: `${id}-label`,
      type: "text",
      x: x + dx / 2 - 60,
      y: y + dy / 2 - FONT_SIZE,
      width: 120,
      height: FONT_SIZE * 1.25,
      text: options.label,
      originalText: options.label,
      fontSize: FONT_SIZE,
      fontFamily: FONT_FAMILY,
      containerId: id,
    });
  }
  return elements;
}

/** 人が囲んだ frame。etoki のメタデータを載せて注釈にする。 */
function frame(
  id: string,
  name: string,
  width: number,
  height: number,
  kind: DiagramKind | undefined,
  granularity: Granularity,
): Element {
  return {
    id,
    type: "frame",
    x: 0,
    y: 0,
    width,
    height,
    name,
    customData: { etoki: kind === undefined ? { granularity } : { granularity, kind } },
  };
}

/** 矢印の両端に結んだ箱へ、結ばれていること（boundElements）を書き足す。 */
function linkArrows(elements: Element[]): Element[] {
  const byId = new Map(elements.map((el) => [el.id as string, el]));
  for (const el of elements) {
    if (el.type !== "arrow") continue;
    for (const key of ["startBinding", "endBinding"] as const) {
      const binding = el[key] as { elementId: string } | null | undefined;
      if (binding == null) continue;
      const target = byId.get(binding.elementId);
      if (target === undefined) throw new Error(`矢印 ${String(el.id)} の相手が無い`);
      const bound =
        (target.boundElements as { type: string; id: string }[] | undefined) ?? [];
      target.boundElements = [...bound, { type: "arrow", id: el.id }];
    }
  }
  return elements;
}

function file(source: string, elements: Element[]): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source,
    elements: linkArrows(elements),
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  });
}

const STICKY = "#fff3bf";

/** やることの洗い出し（`todo`・epic）。付箋を並べただけで、まとまりは書かない。 */
function todoBoard(): MeasureBoard {
  const f = "frame-todo";
  const notes = [
    "申し込みフォーム",
    "定員に達したら締め切る",
    "キャンセル待ちの順番",
    "主催者へ通知メール",
    "参加者一覧を CSV で出す",
    "ログインは社内 SSO",
    "スマホで見やすく",
    "前日にリマインド",
    "キャンセルの受付",
  ];
  const elements: Element[] = [frame(f, "公開までにやること", 760, 420, "todo", "epic")];
  notes.forEach((text, i) => {
    const col = i % 3;
    const row = Math.floor(i / 3);
    elements.push(
      ...box(f, `todo-${i}`, 30 + col * 240, 40 + row * 120, text, { fill: STICKY }),
    );
  });
  return {
    name: "測定 やること",
    annotation: "公開までにやること",
    kind: "todo",
    granularity: "epic",
    file: file("measure-todo", elements),
  };
}

/** 登場人物とやりとりの順序（`sequence`・issue）。 */
function sequenceBoard(): MeasureBoard {
  const f = "frame-seq";
  const actors = ["参加者", "画面", "API", "メール送信"];
  const elements: Element[] = [frame(f, "申し込みの流れ", 900, 560, "sequence", "issue")];
  const centers = actors.map((_, i) => 110 + i * 220);
  actors.forEach((name, i) => {
    elements.push(
      ...box(f, `seq-actor-${i}`, centers[i]! - 80, 30, name, { width: 160, height: 60 }),
    );
    elements.push({
      ...inFrame(f),
      id: `seq-life-${i}`,
      type: "line",
      x: centers[i]!,
      y: 90,
      width: 0,
      height: 440,
      points: [
        [0, 0],
        [0, 440],
      ],
      strokeStyle: "dashed",
    });
  });
  const messages: [number, number, string][] = [
    [0, 1, "申し込む"],
    [1, 2, "POST /entries"],
    [2, 2, "定員を確かめる"],
    [2, 3, "受付メールを頼む"],
    [3, 0, "受付メール"],
    [2, 1, "受付番号"],
  ];
  messages.forEach(([from, to, label], i) => {
    const y = 140 + i * 65;
    const x1 = centers[from]!;
    if (from === to) {
      // 自分への呼び出しは、右へ出して折り返す。
      elements.push({
        ...inFrame(f),
        id: `seq-msg-${i}`,
        type: "arrow",
        x: x1,
        y,
        width: 40,
        height: 30,
        points: [
          [0, 0],
          [40, 0],
          [40, 30],
          [0, 30],
        ],
        endArrowhead: "arrow",
      });
      elements.push(note(f, `seq-msg-${i}-label`, x1 + 50, y + 2, label));
      return;
    }
    elements.push(...arrow(f, `seq-msg-${i}`, [x1, y], [centers[to]!, y], { label }));
  });
  elements.push(note(f, "seq-note", 560, 500, "満席ならキャンセル待ちに入れる？"));
  return {
    name: "測定 シーケンス",
    annotation: "申し込みの流れ",
    kind: "sequence",
    granularity: "issue",
    file: file("measure-sequence", elements),
  };
}

/** 構成要素と境界（`architecture`・epic）。矢印の両端を箱に結ぶ。 */
function architectureBoard(): MeasureBoard {
  const f = "frame-arch";
  const elements: Element[] = [
    frame(f, "システムの構成", 900, 520, "architecture", "epic"),
    // 境界は frame ではなく矩形で描く（入れ子の frame は辿らない、web/CLAUDE.md）。
    {
      ...inFrame(f),
      id: "arch-boundary",
      type: "rectangle",
      x: 260,
      y: 30,
      width: 600,
      height: 460,
      strokeStyle: "dashed",
      backgroundColor: "transparent",
    },
    note(f, "arch-boundary-name", 280, 50, "社内ネットワーク"),
    ...box(f, "arch-browser", 30, 200, "ブラウザ", { width: 160 }),
    ...box(f, "arch-web", 320, 120, "Web サーバー"),
    ...box(f, "arch-db", 620, 120, "DB（参加者・枠）", { width: 200 }),
    ...box(f, "arch-mail", 620, 340, "メール送信", { width: 200 }),
    ...box(f, "arch-sso", 320, 340, "社内 SSO"),
    ...arrow(f, "arch-a1", [190, 240], [320, 160], {
      from: "arch-browser",
      to: "arch-web",
      label: "HTTPS",
    }),
    ...arrow(f, "arch-a2", [520, 160], [620, 160], { from: "arch-web", to: "arch-db" }),
    ...arrow(f, "arch-a3", [520, 180], [620, 360], {
      from: "arch-web",
      to: "arch-mail",
      label: "通知",
    }),
    ...arrow(f, "arch-a4", [420, 200], [420, 340], {
      from: "arch-web",
      to: "arch-sso",
      label: "ログイン",
    }),
    note(f, "arch-note", 40, 420, "バックアップは毎晩？"),
  ];
  return {
    name: "測定 構成",
    annotation: "システムの構成",
    kind: "architecture",
    granularity: "epic",
    file: file("measure-architecture", elements),
  };
}

/**
 * 種別なしの手描き（粒度も指定なし）。困りごとを散らして書き、一部だけ丸で囲む。
 * 囲みは人がまとめた跡で、etoki はそれを読み解かない（中核思想 2）。
 */
function freeBoard(): MeasureBoard {
  const f = "frame-free";
  const scattered: [number, number, string][] = [
    [40, 50, "毎回 Excel で集計している"],
    [420, 70, "締め切りのあとも申し込みが来る"],
    [80, 200, "誰が来るか前日まで分からない"],
    [460, 230, "会議室の予約と連動したい"],
    [60, 360, "アンケートも同じ画面で？"],
    [440, 380, "連絡が Slack とメールに分かれている"],
  ];
  const elements: Element[] = [frame(f, "困っていること", 860, 480, undefined, "")];
  scattered.forEach(([x, y, text], i) => elements.push(note(f, `free-${i}`, x, y, text)));
  elements.push({
    ...inFrame(f),
    id: "free-circle",
    type: "ellipse",
    x: 30,
    y: 170,
    width: 420,
    height: 100,
    backgroundColor: "transparent",
  });
  elements.push(note(f, "free-mark", 30, 290, "↑ これがいちばん困る"));
  return {
    name: "測定 手描き",
    annotation: "困っていること",
    kind: undefined,
    granularity: "",
    file: file("measure-free", elements),
  };
}

export const MEASURE_BOARDS: MeasureBoard[] = [
  todoBoard(),
  sequenceBoard(),
  architectureBoard(),
  freeBoard(),
];
