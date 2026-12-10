import type {
  AnnotationStatus,
  BoardDetail,
  BoardListEntry,
  BoardSummary,
  DetachedAnnotation,
} from "../../src/api/types";

/**
 * 詳細から一覧の 1 件を作る。
 *
 * 一覧は作成先も返す（ADR 0019）。詰め替えを spec ごとに手で書くと、契約に
 * 項目が増えたときに直す場所が散る。
 */
export function summarize(b: BoardDetail): BoardSummary {
  return {
    id: b.id,
    name: b.name,
    createdAt: b.createdAt,
    updatedAt: b.updatedAt,
    repositoryOwner: b.repositoryOwner,
    repositoryName: b.repositoryName,
    projectId: b.projectId,
    projectNumber: b.projectNumber,
    projectTitle: b.projectTitle,
    projectUrl: b.projectUrl,
  };
}

/**
 * 一覧の 1 件。注釈の 3 状態の件数を `mock.annotations` から数えて足す（#200）。
 *
 * **控えずに、返すたびに数える。** サーバーも一覧を返すたびに保存済みシーンから
 * 数える。控えにすると、テストの途中で注釈の状態を書き換えたときに、一覧だけが
 * 古い件数を返す。
 *
 * **数え方はサーバーと同じにする**（#442）。途中で失敗した注釈はキャンバスに
 * 残っている注釈（`annotations`）の `lastRunOutcome` だけから数え、届いたか
 * 分からない書き込みはキャンバスから消えた注釈（`detached`）のぶんも数える
 * （`internal/usecase/board_list.go`）。
 */
export function listEntry(
  b: BoardSummary,
  annotations: AnnotationStatus[],
  detached: DetachedAnnotation[] = [],
): BoardListEntry {
  const count = (state: AnnotationStatus["state"]) =>
    annotations.filter((a) => a.state === state).length;
  const unconfirmed = [...annotations, ...detached].reduce(
    (n, a) => n + (a.unconfirmedItems?.length ?? 0),
    0,
  );
  return {
    ...b,
    annotationCounts: {
      uncreated: count("uncreated"),
      created: count("created"),
      changed: count("changed"),
      incomplete: annotations.filter((a) => a.lastRunOutcome === "incomplete").length,
    },
    unconfirmedWriteCount: unconfirmed,
  };
}

/** Excalidraw が復元できる最小のシーン。 */
export function emptyScene(): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "etoki-e2e",
    elements: [],
    appState: {},
    files: {},
  });
}

/**
 * シーンから注釈の状態を組み立てる。
 *
 * **サーバーと同じ順で同じ規則を使う。** 判定は「`type === "frame"` かつ
 * `customData.etoki` をメタデータとして読める形で持つ」で、これはルートの
 * `CLAUDE.md` が正本（Go 側は `internal/domain/scene.go`）。読める形とは、
 * オブジェクトで、`granularity` と `kind` がどれも、無いか null か文字列であること。
 * 緩めると、注釈になっていない frame まで注釈として並ぶモックになり、判定の誤りを
 * 隠す。**フロントの `isAnnotation` を import しない。** このモックはサーバーの
 * 代わりなので、フロントの判定がずれたときに一緒にずれると気づけない。
 *
 * 3 状態は必ず `uncreated`。作ったばかりのボードには run が無い。
 */
export function annotationsOfScene(scene: string): AnnotationStatus[] {
  const parsed = JSON.parse(scene) as {
    elements?: {
      id: string;
      type: string;
      name?: string | null;
      isDeleted?: boolean;
      frameId?: string | null;
      text?: string;
      customData?: { etoki?: unknown };
    }[];
  };

  return (parsed.elements ?? [])
    .filter((el) => {
      if (el.type !== "frame" || el.isDeleted) return false;
      const meta = el.customData?.etoki;
      if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return false;
      const fields = meta as Record<string, unknown>;
      return ["granularity", "kind"].every((key) => {
        const value = fields[key];
        return value === undefined || value === null || typeof value === "string";
      });
    })
    .map((el) => {
      const meta = el.customData?.etoki as { granularity?: string; kind?: string };
      return {
        id: el.id,
        name: el.name ?? "",
        granularity: (meta.granularity ?? "") as AnnotationStatus["granularity"],
        // 種別はひな形から始めたときだけ載る。無ければキーごと省く。
        ...(meta.kind ? { kind: meta.kind as AnnotationStatus["kind"] } : {}),
        // サーバーは解釈の入力の要約を返す（ADR 0123）。値に意味は無く、等しいかだけが
        // 見られる。モックは中身（名前・粒度・種別と、中の文字）をそのまま並べる。
        interpretationInput: JSON.stringify([
          el.name ?? "",
          meta.granularity ?? "",
          meta.kind ?? "",
          // 集めるのは文字の要素だけ（`domain.Scene.AnnotationTexts` と同じ絞り方）。
          // 図形まで並べると、文字の無い図形を足しただけの保存を文字側の変更と読む。
          (parsed.elements ?? [])
            .filter(
              (child) =>
                child.frameId === el.id && !child.isDeleted && child.type === "text",
            )
            .map((child) => child.text ?? ""),
        ]),
        state: "uncreated" as const,
      };
    });
}
