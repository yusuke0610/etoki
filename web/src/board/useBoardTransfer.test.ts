import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sceneFileUnreadableFailure, type Failure } from "../api/errorMessage";
import type { AnnotationStatus, SyncState } from "../api/types";
import { log } from "../app/logger";
import type { SceneElement } from "../excalidraw/annotation";
import { readSceneFile, type ImportedScene } from "../excalidraw/transfer";
import type { Exclusion } from "./exclusion";
import { useBoardTransfer } from "./useBoardTransfer";

// `loadFromBlob` は Blob の読み取りと Excalidraw の復元が要り、jsdom では動かない
// （`transfer.test.ts`）。読むところだけ差し替え、詰め替えは実物を通す。実物を
// 通した取り込みは E2E（`web/e2e/transfer.spec.ts`）が見る。
vi.mock("../excalidraw/transfer", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../excalidraw/transfer")>()),
  readSceneFile: vi.fn(),
}));

/**
 * 取り込み（ADR 0045、#146 で `BoardPage` から切り出し）。
 *
 * **守りたいのは、確認なしに描いたものを置き換えないこと。** 読んでいるあいだの
 * 描き足しを確認なしで捨てない（読んでから訊く、ADR 0021）。読めなかったら
 * キャンバスに触らない。
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const imported = (patch: Partial<ImportedScene> = {}): ImportedScene => ({
  elements: [
    { id: "img-1", type: "image", fileId: "file-1" },
    { id: "r1", type: "rectangle" },
  ],
  files: {
    "file-1": {
      id: "file-1",
      mimeType: "image/png",
      dataURL: "data:image/png;base64,AA",
    },
  },
  viewBackgroundColor: "#ffc9c9",
  ...patch,
});

/**
 * 排他。`blocked` なら `f` を呼ばずに false を返す。
 *
 * **走っているあいだは次を通さない**（実物の `useExclusion` と同じ絞り方）。状態を
 * 持たない偽物だと、読み終える前に排他を手放す実装でも、どのテストも落ちない。
 */
function exclusion(blocked = false): Exclusion {
  let busy = false;
  return {
    running: null,
    reasonFor: () => null,
    run: async (_op, f) => {
      if (blocked || busy) return false;
      busy = true;
      try {
        await f();
      } finally {
        busy = false;
      }
      return true;
    },
  };
}

/** 保存済みの注釈 1 件。状態だけを変えて並べる。 */
const status = (id: string, state: SyncState): AnnotationStatus => ({
  id,
  name: id,
  granularity: "",
  interpretationInput: `input-${id}`,
  state,
});

/** 取り込みの確認の頭。未保存でも作成済みでも、まずこれを言う。 */
const REPLACES = "取り込むと、いまキャンバスにある内容は置き換わります。";
/** 未保存のときに足す句。 */
const LOSES_UNSAVED = "未保存の変更は失われます。";
/** 作成済みの絵があるときに足す句（件数の後ろ）。 */
const STARTS_UNCREATED = "取り込んだ絵は同じ囲みでも未作成から始まり、";
const DUPLICATES = "作成し直すと GitHub の draft issue が重複します。";

function setup(
  initial: {
    dirty?: boolean;
    exclusive?: Exclusion;
    annotations?: readonly AnnotationStatus[];
  } = {},
) {
  const canvas = { dirty: initial.dirty ?? false };
  const addFiles = vi.fn();
  const scrollToContent = vi.fn();
  const api = {
    getAppState: () => ({ viewBackgroundColor: "#ffffff" }),
    getSceneElements: () => [],
    getFiles: () => ({}),
    addFiles,
    scrollToContent,
  } as unknown as ExcalidrawImperativeAPI;
  const isDirty = () => canvas.dirty;
  const updateElements =
    vi.fn<(next: SceneElement[], appState?: Record<string, unknown>) => void>();
  const onError = vi.fn<(failure: Failure) => void>();
  const exclusive = initial.exclusive ?? exclusion();

  // 保存済みの注釈の一覧は state として届く（`useAnnotationStates`）。描き直しで
  // 差し替えられるよう、props で渡す。
  const hook = renderHook(
    ({ annotations }: { annotations: readonly AnnotationStatus[] }) =>
      useBoardTransfer({
        api,
        boardName: "ブレスト",
        exclusive,
        isDirty,
        annotations,
        updateElements,
        onError,
      }),
    { initialProps: { annotations: initial.annotations ?? [] } },
  );
  return { hook, canvas, addFiles, scrollToContent, updateElements, onError };
}

const file = new File(["{}"], "scene.excalidraw");
let confirm: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(readSceneFile).mockReset();
});

describe("useBoardTransfer の取り込み", () => {
  it("読んでから訊く。読んでいるあいだに描き足されたら、それも訊く", async () => {
    const { hook, canvas, updateElements } = setup({ dirty: false });
    const reading = deferred<ImportedScene>();
    vi.mocked(readSceneFile).mockReturnValueOnce(reading.promise);
    confirm.mockReturnValue(false);

    let importing!: Promise<void>;
    act(() => {
      importing = hook.result.current.importScene(file);
    });
    // 押した時点は保存済み。読んでいるあいだに描き足した。
    expect(confirm).not.toHaveBeenCalled();
    canvas.dirty = true;
    await act(async () => {
      reading.resolve(imported());
      await importing;
    });

    // 押した時点の値で決めると、描き足したぶんを確認なしで捨てる。
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updateElements).not.toHaveBeenCalled();
  });

  it("未保存で断られたら、置き換えない", async () => {
    const { hook, updateElements, addFiles } = setup({ dirty: true });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());
    confirm.mockReturnValue(false);

    await act(() => hook.result.current.importScene(file));

    // 未保存だけなら、作成済みのことは言わない。言うと、作ったことの無いボードで
    // 重複を心配させる。
    expect(confirm).toHaveBeenCalledWith(`${REPLACES}${LOSES_UNSAVED}`);
    expect(updateElements).not.toHaveBeenCalled();
    expect(addFiles).not.toHaveBeenCalled();
  });

  // 取り込んだ絵は ID を振り直すので、同じボードの書き出しでも未作成から始まる
  // （ADR 0045）。押す前にそれを言わないと、作り直して draft issue が重複する（#508）。
  it("作成済みの絵があれば、未保存でなくても訊き、未作成から始まって重複しうることを言う", async () => {
    const { hook, updateElements, addFiles } = setup({
      dirty: false,
      annotations: [
        status("a1", "uncreated"),
        status("a2", "created"),
        status("a3", "changed"),
      ],
    });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());
    confirm.mockReturnValue(false);

    await act(() => hook.result.current.importScene(file));

    // **数えるのは作成済みと変更あり。** どちらも GitHub にものがあり、取り込むと
    // その印が外れる。未作成を数えると 3 件、変更ありを落とすと 1 件になる。
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      `${REPLACES}このボードには draft issue を作成した絵が 2 件あります。${STARTS_UNCREATED}${DUPLICATES}`,
    );
    expect(updateElements).not.toHaveBeenCalled();
    expect(addFiles).not.toHaveBeenCalled();
  });

  it("作成済みの絵があっても、置き換えてよいと答えたら置き換える", async () => {
    // 断られた側だけを見ていると、作成済みがあれば答えを聞かずに止める実装も通る。
    const { hook, updateElements, addFiles } = setup({
      annotations: [status("a2", "created")],
    });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());

    await act(() => hook.result.current.importScene(file));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updateElements).toHaveBeenCalledTimes(1);
    expect(addFiles).toHaveBeenCalledTimes(1);
  });

  it("未保存で作成済みの絵もあれば、1 つの確認で両方を言う", async () => {
    // 2 つに分けると、片方に答えたあとでもう片方が出て、何に答えたのかが崩れる。
    const { hook } = setup({ dirty: true, annotations: [status("a2", "created")] });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());
    confirm.mockReturnValue(false);

    await act(() => hook.result.current.importScene(file));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      `${REPLACES}${LOSES_UNSAVED}このボードには draft issue を作成した絵が 1 件あります。${STARTS_UNCREATED}${DUPLICATES}`,
    );
  });

  it("読んでいるあいだに作成済みの絵が分かったら、それも訊く", async () => {
    // 開いた直後は注釈の状態がまだ届いていない。押した時点の一覧で決めると、
    // 読むあいだに届いた作成済みを見ずに置き換える。
    const { hook, updateElements } = setup({ dirty: false, annotations: [] });
    const reading = deferred<ImportedScene>();
    vi.mocked(readSceneFile).mockReturnValueOnce(reading.promise);
    confirm.mockReturnValue(false);

    let importing!: Promise<void>;
    act(() => {
      importing = hook.result.current.importScene(file);
    });
    hook.rerender({ annotations: [status("a2", "created")] });
    await act(async () => {
      reading.resolve(imported());
      await importing;
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updateElements).not.toHaveBeenCalled();
  });

  it("注釈の一覧が壊れていても投げず、読めた絵で決める", async () => {
    // 投げると、取り込みが何も言わずに止まる（呼ぶ側は `void` で捨てる）。
    const broken = [null, status("a2", "created")] as unknown as AnnotationStatus[];
    const { hook } = setup({ annotations: broken });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());
    confirm.mockReturnValue(false);

    await act(() => hook.result.current.importScene(file));

    expect(confirm).toHaveBeenCalledWith(
      `${REPLACES}このボードには draft issue を作成した絵が 1 件あります。${STARTS_UNCREATED}${DUPLICATES}`,
    );
  });

  it("未保存でも、置き換えてよいと答えたら置き換える", async () => {
    // 断られた側だけを見ていると、未保存なら答えを聞かずに止める実装も通る。
    const { hook, updateElements, addFiles } = setup({ dirty: true });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());

    await act(() => hook.result.current.importScene(file));

    expect(confirm).toHaveBeenCalledTimes(1);
    expect(updateElements).toHaveBeenCalledTimes(1);
    expect(addFiles).toHaveBeenCalledTimes(1);
  });

  it("未保存でなく作成済みの絵も無ければ訊かずに置き換え、背景色と貼ってあった画像も入れる", async () => {
    // 未作成の絵は数えない。数えると、作ったことの無いボードで毎回 1 手増える。
    const { hook, updateElements, addFiles, scrollToContent } = setup({
      dirty: false,
      annotations: [status("a1", "uncreated")],
    });
    vi.mocked(readSceneFile).mockResolvedValueOnce(imported());

    await act(() => hook.result.current.importScene(file));

    expect(confirm).not.toHaveBeenCalled();
    expect(updateElements).toHaveBeenCalledTimes(1);
    const [elements, appState] = updateElements.mock.calls[0]!;
    expect(elements.map((e) => e.id)).toEqual(["img-1", "r1"]);
    // 画像は要素（`fileId`）と `files` に分かれて載る。片方だけ見ると、要素から
    // `fileId` が落ちても通る（.claude/rules/test-effectiveness.md）。
    expect(elements[0]).toMatchObject({ id: "img-1", fileId: "file-1" });
    expect(appState).toEqual({ viewBackgroundColor: "#ffc9c9" });
    // 入れ忘れると、画像の要素だけが空白で置かれる。
    expect(addFiles).toHaveBeenCalledWith([imported().files["file-1"]]);
    // 画面の外に置かれると、押しても何も起きていないように見える。
    expect(scrollToContent).toHaveBeenCalledTimes(1);
  });

  it("背景色の無いファイルは、背景を変えない", async () => {
    const { hook, updateElements } = setup();
    vi.mocked(readSceneFile).mockResolvedValueOnce(
      imported({ viewBackgroundColor: undefined }),
    );

    await act(() => hook.result.current.importScene(file));

    // 置き換えたうえで、背景には触らない。置き換えたことも見ないと、取り込みを
    // 丸ごと止める実装でも通る。
    expect(updateElements).toHaveBeenCalledTimes(1);
    const [elements, appState] = updateElements.mock.calls[0]!;
    expect(elements.map((e) => e.id)).toEqual(["img-1", "r1"]);
    expect(appState).toBeUndefined();
  });

  it("取り込んだ注釈は、新しい ID に移してから置く", async () => {
    // 同じボードへ戻したファイルでも、以前の作成の記録を引き継がない。
    const { hook, updateElements } = setup();
    vi.mocked(readSceneFile).mockResolvedValueOnce(
      imported({
        elements: [
          {
            id: "annotation-before",
            type: "frame",
            customData: { etoki: { granularity: "epic" } },
          },
          { id: "t1", type: "text", frameId: "annotation-before" },
        ],
        files: {},
      }),
    );

    await act(() => hook.result.current.importScene(file));

    const [elements] = updateElements.mock.calls[0]!;
    const [frame, child] = elements as [SceneElement, { frameId?: string }];
    // 先に ID があることを見る。付け替えで両方失うと、下の一致は undefined 同士で通る。
    expect(frame.id).toEqual(expect.stringMatching(/\S/));
    expect(frame.id).not.toBe("annotation-before");
    expect(child.frameId).toBe(frame.id);
  });

  it("読めなかったら、確認も出さずキャンバスにも触らない", async () => {
    vi.spyOn(log, "error").mockImplementation(() => {});
    const { hook, updateElements, addFiles, onError } = setup({ dirty: true });
    vi.mocked(readSceneFile).mockRejectedValueOnce(new Error("not a scene"));

    await act(() => hook.result.current.importScene(file));

    expect(onError).toHaveBeenCalledWith(sceneFileUnreadableFailure());
    expect(confirm).not.toHaveBeenCalled();
    expect(updateElements).not.toHaveBeenCalled();
    expect(addFiles).not.toHaveBeenCalled();
  });

  it("排他を取れなければ、読みにもいかない", async () => {
    const { hook, updateElements } = setup({ exclusive: exclusion(true) });

    await act(() => hook.result.current.importScene(file));

    expect(readSceneFile).not.toHaveBeenCalled();
    expect(updateElements).not.toHaveBeenCalled();
  });

  it("入力が変わらずに描き直しても、返す束は同じものを返す", () => {
    // 束は BoardPage が依存に置く。作り直されると、それを依存にしたものまで
    // 描くたびに作り直される（web/CLAUDE.md）。
    const annotations = [status("a2", "created")];
    const { hook } = setup({ annotations });
    const first = hook.result.current;

    hook.rerender({ annotations });

    expect(hook.result.current).toBe(first);
  });

  it("読んでいるあいだの二度目の取り込みは、読みにいかない", async () => {
    const { hook } = setup();
    const reading = deferred<ImportedScene>();
    vi.mocked(readSceneFile).mockReturnValueOnce(reading.promise);

    let first!: Promise<void>;
    act(() => {
      first = hook.result.current.importScene(file);
    });
    await act(() => hook.result.current.importScene(file));

    // 排他は読み終えるまで持つ。先に手放すと、同じキャンバスへ 2 つの取り込みが
    // 並ぶ。
    expect(readSceneFile).toHaveBeenCalledTimes(1);

    await act(async () => {
      reading.resolve(imported());
      await first;
    });
  });
});
