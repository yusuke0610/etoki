import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import { ApiError, boardsApi } from "../api/boards";
import { SAVE_MESSAGES, saveUnansweredFailure, type Failure } from "../api/errorMessage";
import type { BoardWithFiles, SaveSceneResponse } from "../api/types";
import type { SceneElement } from "../excalidraw/annotation";
import { sceneSignature } from "../excalidraw/dirty";
import { SAVE_BATCH_CHARS } from "../excalidraw/files";
import type { NotifyOptions } from "../notification/types";
import type { Exclusion } from "./exclusion";
import { SAVE_FAILED, useSceneSave } from "./useSceneSave";
import { deferred } from "../app/testDeferred";

/**
 * シーンの保存（#146 で `BoardPage` から切り出し）。
 *
 * **守りたいのは「何の上に描いたか」と「サーバーが何を持っているか」の持ち回り。**
 * 基準の版（ADR 0020 / 0092）を取り違えると、2 回目の保存が必ず 409 になるか、
 * 読み込んでいない相手の保存を黙って上書きする。持っている画像（ADR 0074）を
 * 取り違えると、毎回送り直すか、送らなかった画像が欠ける。どれも画面の見た目
 * では気づけない。
 */

const image = (id: string, fileId: string) => ({
  id,
  type: "image",
  fileId,
  x: 0,
  y: 0,
  width: 10,
  height: 10,
  isDeleted: false,
});

const file = (id: string) => ({
  id,
  mimeType: "image/png",
  dataURL: `data:image/png;base64,${id}`,
  created: 1,
});

/**
 * 1 枚で 1 回ぶんの目安（`SAVE_BATCH_CHARS`）を超える画像。2 枚あれば必ず 2 回に
 * 分かれる（ADR 0120）。
 */
const bigFile = (id: string) => ({
  ...file(id),
  dataURL: `data:image/png;base64,${"x".repeat(SAVE_BATCH_CHARS)}`,
});

const conflict = new ApiError(409, "scene_conflict", "stale");
const tooLarge = new ApiError(413, "scene_too_large", "too large");
// etoki の手前（載せた先の基盤）が JSON でない 413 で断った（`request` の既定）。
const rejectedBeforeEtoki = new ApiError(413, "request_too_large", "<html>413</html>");
const boom = new ApiError(500, "test_unknown", "boom");
// 期限が切れた（`request` の期限）。通信が切れたとき（`TypeError`）と同じく、書けたか
// どうかは分からない。
const timedOut = new DOMException("no response", "TimeoutError");

const saved = (updatedAt: string, fileIds: string[] = []): SaveSceneResponse => ({
  updatedAt,
  fileIds,
});

/** サーバーが持っているボード。読み直しで見るのはこの 3 つだけ。 */
const stored = (scene: string, updatedAt: string, fileIds: string[] = []) =>
  ({
    scene,
    updatedAt,
    files: Object.fromEntries(fileIds.map((id) => [id, "{}"])),
  }) as unknown as BoardWithFiles;

/** 排他。既定は取れる。`blocked` なら `f` を呼ばずに false を返す。 */
function exclusion(blocked = false): Exclusion {
  return {
    running: null,
    reasonFor: () => null,
    run: async (_op, f) => {
      if (blocked) return false;
      await f();
      return true;
    },
  };
}

type Props = { updatedAt: string };

function setup(
  initial: {
    fileIds?: string[];
    sceneOverLimit?: boolean;
    exclusive?: Exclusion;
    withApi?: boolean;
    /** 保存の前の確認（#432）。既定は承諾する。 */
    confirm?: () => boolean;
  } = {},
) {
  // キャンバスの中身。保存のあいだに書き換えて、送った内容との違いを作る。
  const canvas = {
    elements: [image("img-1", "f1"), image("img-2", "f2")] as unknown[],
    files: { f1: file("f1"), f2: file("f2") } as Record<string, unknown>,
    background: "#ffffff",
  };
  const api = {
    getSceneElements: () => canvas.elements,
    getAppState: () => ({ viewBackgroundColor: canvas.background }),
    getFiles: () => canvas.files,
  } as unknown as ExcalidrawImperativeAPI;

  const markSaved = vi.fn<(signature: string) => void>();
  const markPartlySaved = vi.fn<() => void>();
  const onSaved = vi
    .fn<(complete: boolean) => Promise<void>>()
    .mockResolvedValue(undefined);
  const onError =
    vi.fn<(failure: Failure, options?: Pick<NotifyOptions, "action" | "key">) => void>();
  const dismiss = vi.fn<(key: string) => void>();
  const exclusive = initial.exclusive ?? exclusion();
  const currentBackground = () => canvas.background;
  const fileIds = initial.fileIds ?? [];
  const confirm = initial.confirm ?? (() => true);

  const hook = renderHook(
    ({ updatedAt }: Props) =>
      useSceneSave({
        api: initial.withApi === false ? null : api,
        boardId: "b1",
        updatedAt,
        fileIds,
        sceneOverLimit: initial.sceneOverLimit ?? false,
        exclusive,
        currentBackground,
        confirm,
        markSaved,
        markPartlySaved,
        onSaved,
        onError,
        dismiss,
      }),
    { initialProps: { updatedAt: "v1" } },
  );
  return { hook, canvas, markSaved, markPartlySaved, onSaved, onError, dismiss };
}

/**
 * `call` 回目（0 始まり）の保存に渡した引数。**呼ばれていなければ投げる。**
 * 空として返すと、「何も送らない」の断言が、保存を丸ごと省く実装でも通る。
 */
function sentArgs(call: number) {
  const args = vi.mocked(boardsApi.saveScene).mock.calls[call];
  if (args === undefined) throw new Error(`保存は ${call + 1} 回目まで呼ばれていない`);
  return args;
}
/** 送った基準の版。 */
const sentBase = (call: number) => sentArgs(call)[3];
/** 送った画像。 */
const sentFiles = (call: number) => Object.keys(sentArgs(call)[2]).sort();

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useSceneSave", () => {
  describe("基準の版（ADR 0020 / 0092）", () => {
    it("返った版を、次の保存の基準にする", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockResolvedValueOnce(saved("v2"))
        .mockResolvedValueOnce(saved("v3"));
      const { hook } = setup();

      await act(() => hook.result.current.save());
      await act(() => hook.result.current.save());

      // 捨てると 2 回目の保存が必ず衝突する。
      expect(sentBase(0)).toBe("v1");
      expect(sentBase(1)).toBe("v2");
    });

    it("渡された版が変わったら（ボードを読み直した）、それを基準にする", async () => {
      vi.spyOn(boardsApi, "saveScene").mockResolvedValue(saved("v10"));
      const { hook } = setup();

      hook.rerender({ updatedAt: "v9" });
      await act(() => hook.result.current.save());

      expect(sentBase(0)).toBe("v9");
    });
  });

  describe("持っている画像（ADR 0074）", () => {
    it("サーバーがまだ持っていない画像だけを送り、返った ID を次の把握にする", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockResolvedValueOnce(saved("v2", ["f1", "f2"]))
        .mockResolvedValueOnce(saved("v3", ["f1", "f2"]));
      const { hook } = setup({ fileIds: ["f1"] });

      await act(() => hook.result.current.save());
      await act(() => hook.result.current.save());

      // 開いた時点で持っていた f1 は送らない。2 回目は何も送らない。
      expect(sentFiles(0)).toEqual(["f2"]);
      expect(sentFiles(1)).toEqual([]);
    });

    it("衝突や失敗では把握を動かさず、次の保存でも同じ画像を送る", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(boom)
        .mockRejectedValueOnce(conflict)
        .mockResolvedValueOnce(saved("v2", ["f1", "f2"]));
      const { hook } = setup({ fileIds: ["f1"] });

      await act(() => hook.result.current.save());
      await act(() => hook.result.current.save());
      await act(() => hook.result.current.save());

      // 書けていないので、サーバーの持ち物も変わっていない。
      expect(sentFiles(0)).toEqual(["f2"]);
      expect(sentFiles(1)).toEqual(["f2"]);
      expect(sentFiles(2)).toEqual(["f2"]);
    });
  });

  // 1 回の要求を、載せた先の基盤の上限の内側に収めやすくするため、添える画像を
  // 何回かのリクエストに分ける（ADR 0120）。**押した保存は 1 回のまま。**
  describe("画像を分けて送る（ADR 0120）", () => {
    it("1 回に収まらない画像は、同じシーンに添えて次の回で送り、全部通ったら保存済みにする", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockResolvedValueOnce(saved("v2", ["f1"]))
        .mockResolvedValueOnce(saved("v3", ["f1", "f2"]))
        .mockResolvedValueOnce(saved("v4", ["f1", "f2"]));
      const { hook, canvas, markSaved, markPartlySaved, onSaved, dismiss } = setup();
      canvas.files = { f1: bigFile("f1"), f2: bigFile("f2") };
      const sent = sceneSignature(canvas.elements as SceneElement[], canvas.background);

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(true);
      expect(boardsApi.saveScene).toHaveBeenCalledTimes(2);
      // 画像は 1 回ずつ。シーンは押した時点のものを毎回送る。
      expect(sentFiles(0)).toEqual(["f1"]);
      expect(sentFiles(1)).toEqual(["f2"]);
      expect(sentArgs(1)[1]).toBe(sentArgs(0)[1]);
      // 回ごとに返った版を次の回の基準にする。据え置くと 2 回目が必ず衝突する。
      expect(sentBase(0)).toBe("v1");
      expect(sentBase(1)).toBe("v2");
      // 保存済みにするのも、捨てるのも、押した保存 1 回につき 1 回。
      expect(markSaved).toHaveBeenCalledTimes(1);
      expect(markSaved).toHaveBeenCalledWith(sent);
      // 全部の回が通ったので、基準を捨てない。
      expect(markPartlySaved).not.toHaveBeenCalled();
      // 全部の回が通ったことを伝える。変えていない絵の解釈を残せる（ADR 0123）。
      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onSaved).toHaveBeenCalledWith(true);
      expect(dismiss).toHaveBeenCalledWith(SAVE_FAILED);

      // 最後の回の応答が次の保存の把握になる。何も送り直さない。
      await act(() => hook.result.current.save());
      expect(sentFiles(2)).toEqual([]);
      expect(sentBase(2)).toBe("v3");
    });

    // 途中で止まっても、書けた回はサーバーに残っている。把握を戻すと、持っている
    // 画像を送り直すか、進んだ版を古い基準で上書きしようとして 409 になる。
    it.each([
      { name: "失敗", error: boom },
      { name: "衝突", error: conflict },
    ])(
      "途中の回で止まったら（$name）、書けた回までを把握に入れ、未保存のまま残す",
      async ({ error }) => {
        vi.spyOn(boardsApi, "saveScene")
          .mockResolvedValueOnce(saved("v2", ["f1"]))
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce(saved("v3", ["f1", "f2"]));
        const { hook, canvas, markSaved, markPartlySaved, onSaved } = setup();
        canvas.files = { f1: bigFile("f1"), f2: bigFile("f2") };

        let written!: boolean;
        await act(async () => {
          written = await hook.result.current.save();
        });

        expect(written).toBe(false);
        // 送れていない画像があるので、保存済みにしない。閉じると f2 が失われる。
        expect(markSaved).not.toHaveBeenCalled();
        // 前の保存済みの基準も捨てる。残すと、描き足しを消して戻しただけで
        // 保存済みに読める（#539）。
        expect(markPartlySaved).toHaveBeenCalledTimes(1);
        // 書けた回でサーバーのシーンはもう変わっている。途中で止まったことを伝える。
        // 保存済みシーンがキャンバスと食い違うので、引いた解釈は残せない（ADR 0123）。
        expect(onSaved).toHaveBeenCalledTimes(1);
        expect(onSaved).toHaveBeenCalledWith(false);

        // 次の保存は、残った画像だけを書けた回の版の上に送る。
        await act(() => hook.result.current.save());
        expect(sentFiles(2)).toEqual(["f2"]);
        expect(sentBase(2)).toBe("v2");
        expect(markSaved).toHaveBeenCalledTimes(1);
        expect(markPartlySaved).toHaveBeenCalledTimes(1);
      },
    );

    // 1 回も書けていなければ、保存済みシーンは変わっていない。捨てると、保存して
    // いないのに引いた解釈が消える。
    it("最初の回で止まったら、何も捨てない", async () => {
      vi.spyOn(boardsApi, "saveScene").mockRejectedValueOnce(boom);
      const { hook, canvas, markPartlySaved, onSaved } = setup();
      canvas.files = { f1: bigFile("f1"), f2: bigFile("f2") };

      await act(() => hook.result.current.save());

      expect(boardsApi.saveScene).toHaveBeenCalledTimes(1);
      expect(onSaved).not.toHaveBeenCalled();
      // 保存済みの基準もそのまま。前の状態に戻せば、ちゃんと保存済みに読める。
      expect(markPartlySaved).not.toHaveBeenCalled();
    });
  });

  describe("衝突（409）", () => {
    it("失敗ではなく状態として持ち、未保存の印は下ろさない", async () => {
      vi.spyOn(boardsApi, "saveScene").mockRejectedValueOnce(conflict);
      const { hook, markSaved, onSaved, onError } = setup();

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(false);
      expect(hook.result.current.conflicted).toBe(true);
      // 捨てて読み直すと、消えるのは相手ではなくこちらの作業になる。
      expect(markSaved).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
      // 帯が言うので、通知には出さない。
      expect(onError).not.toHaveBeenCalled();
    });

    it("ボードを読み直して版が変わったら、衝突の知らせは消える", async () => {
      vi.spyOn(boardsApi, "saveScene").mockRejectedValueOnce(conflict);
      const { hook } = setup();
      await act(() => hook.result.current.save());
      expect(hook.result.current.conflicted).toBe(true);

      hook.rerender({ updatedAt: "v2" });

      expect(hook.result.current.conflicted).toBe(false);
    });
  });

  describe("失敗", () => {
    it.each([
      {
        name: "上限超え（413）は何度押しても同じなので、再試行を付けない",
        error: tooLarge,
        retry: false,
        message: undefined,
      },
      // 基盤の上限も、押し直して変わるものではない。文は保存の場面の上書き
      // （`SAVE_MESSAGES`）で、表の「量を減らして」では何を減らすのか読めない。
      {
        name: "etoki の手前が断った 413 も再試行を付けず、手前が断ったと言う",
        error: rejectedBeforeEtoki,
        retry: false,
        message: `保存できませんでした: ${SAVE_MESSAGES.request_too_large}`,
      },
      {
        name: "それ以外は、その場から押し直せる",
        error: boom,
        retry: true,
        message: undefined,
      },
    ])("$name", async ({ error, retry, message }) => {
      vi.spyOn(boardsApi, "saveScene").mockRejectedValueOnce(error);
      const { hook, onError, markSaved } = setup();

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(false);
      expect(markSaved).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);
      const [failure, options] = onError.mock.calls[0]!;
      expect(failure.message).toMatch(/^保存できませんでした/);
      if (message !== undefined) expect(failure.message).toBe(message);
      // 失敗が続いても同じ 1 件を差し替えるだけにする。
      expect(options?.key).toBe(SAVE_FAILED);
      expect(options?.action?.label).toBe(retry ? "再試行" : undefined);
    });

    it("再試行は、その場で保存し直す", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(boom)
        .mockResolvedValueOnce(saved("v2"));
      const { hook, onError, onSaved } = setup();
      await act(() => hook.result.current.save());

      await act(async () => {
        onError.mock.calls[0]![1]!.action!.run();
        await Promise.resolve();
      });

      expect(boardsApi.saveScene).toHaveBeenCalledTimes(2);
      await vi.waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    });

    it("再試行は押した時点の保存を呼ぶ（ボードを読み直したあとでも）", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(boom)
        .mockRejectedValueOnce(conflict);
      const { hook, onError } = setup();
      await act(() => hook.result.current.save());

      // 失敗の通知が出ているあいだにボードを読み直した。
      hook.rerender({ updatedAt: "v2" });
      await act(async () => {
        onError.mock.calls[0]![1]!.action!.run();
        await Promise.resolve();
      });

      // 失敗した時点の保存を閉じ込めていると、衝突を前の版（v1）に対するものと
      // して持つので、いまの版では衝突の帯が出ない。
      await vi.waitFor(() => expect(hook.result.current.conflicted).toBe(true));
    });
  });

  // 応答が返らなくても、サーバーは書き終えていることがある（ADR 0146）。基準の版は
  // 手元に届いていないので、そのまま送り直すと自分の保存と衝突し、「別のタブか端末で
  // 先に保存されました」と嘘を言うことになる。
  describe("応答を失った保存（ADR 0146）", () => {
    it.each([
      { name: "期限切れ", error: timedOut },
      { name: "通信の失敗", error: new TypeError("Failed to fetch") },
      // etoki は保存に 502〜504 を返さない。返すのは手前の基盤で、その裏で
      // 書けていることがある。
      { name: "手前が返した 504", error: new ApiError(504, "internal", "<html>") },
    ])(
      "$name は、保存できなかったとは言わず、再試行を出して未保存のまま残す",
      async ({ error }) => {
        vi.spyOn(boardsApi, "saveScene").mockRejectedValueOnce(error);
        const get = vi.spyOn(boardsApi, "get");
        const { hook, onError, markSaved, markPartlySaved, onSaved } = setup();

        let written!: boolean;
        await act(async () => {
          written = await hook.result.current.save();
        });

        expect(written).toBe(false);
        const [failure, options] = onError.mock.calls[0]!;
        expect(failure.message).toBe(saveUnansweredFailure(error).message);
        expect(options?.key).toBe(SAVE_FAILED);
        expect(options?.action?.label).toBe("再試行");
        expect(markSaved).not.toHaveBeenCalled();
        // 書けていれば、前の保存済みの基準はもう当てにならない。残すと、前の状態に
        // 戻しただけで保存済みに読める（ADR 0120 と同じ）。
        expect(markPartlySaved).toHaveBeenCalledTimes(1);
        // 書けたと分かるまでは、引いた解釈を捨てない。
        expect(onSaved).not.toHaveBeenCalled();
        // 確かめに行くのは、次に押されてから。
        expect(get).not.toHaveBeenCalled();
      },
    );

    it("書けていたら、その版と画像の上に送り直す", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v3", ["f1", "f2"]));
      const { hook, canvas, markSaved, onSaved } = setup();
      await act(() => hook.result.current.save());
      const get = vi
        .spyOn(boardsApi, "get")
        .mockResolvedValue(stored(sentArgs(0)[1], "v2", ["f1", "f2"]));

      // 待つあいだに描き足した。送り直すのは、押した時点のいまのシーン。
      canvas.elements = [...canvas.elements, image("img-3", "f1")];
      const sent = sceneSignature(canvas.elements as SceneElement[], canvas.background);
      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(true);
      expect(get).toHaveBeenCalledTimes(1);
      expect(sentBase(1)).toBe("v2");
      // サーバーがもう持っている画像は送り直さない。
      expect(sentFiles(1)).toEqual([]);
      expect(sentArgs(1)[1]).toContain("img-3");
      expect(markSaved).toHaveBeenCalledWith(sent);
      expect(onSaved).toHaveBeenCalledTimes(1);

      // 解決したので、次の保存では確かめに行かない。
      vi.mocked(boardsApi.saveScene).mockResolvedValueOnce(saved("v4", ["f1", "f2"]));
      await act(() => hook.result.current.save());
      expect(get).toHaveBeenCalledTimes(1);
      expect(sentBase(2)).toBe("v3");
    });

    // 書けた保存で参照が外れた画像は、サーバーから消えている。前の把握のまま
    // 送ると、元に戻した画像の実体が欠ける。
    it("書けていた保存で消えた画像は、また参照していれば送り直す", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v3", ["f1", "f2"]));
      const { hook, canvas } = setup({ fileIds: ["f1", "f2"] });
      const both = canvas.elements;
      canvas.elements = [image("img-1", "f1")];
      await act(() => hook.result.current.save());
      vi.spyOn(boardsApi, "get").mockResolvedValue(stored(sentArgs(0)[1], "v2", ["f1"]));

      canvas.elements = both;
      await act(() => hook.result.current.save());

      expect(sentFiles(1)).toEqual(["f2"]);
    });

    it("書けていなければ、前の版の上に送り直す", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v2", ["f1", "f2"]));
      // **版は文字列では比べられない。** 同じ版でも、保存の応答と読み直しでは
      // 時間帯の書き方が違う（サーバーの現地時刻と UTC）。中身で決める。
      vi.spyOn(boardsApi, "get").mockResolvedValue(stored("前のシーン", "v1-utc"));
      const { hook, onSaved } = setup();
      await act(() => hook.result.current.save());

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(true);
      expect(sentBase(1)).toBe("v1");
      expect(sentFiles(1)).toEqual(["f1", "f2"]);
      expect(onSaved).toHaveBeenCalledTimes(1);
    });

    // 読み直した版を中身を見ずに基準にすると、読み込んでいない相手の保存を黙って
    // 上書きする（ADR 0092）。照合はサーバーに任せる。
    it("別のシーンになっていたら、読んだ版は基準にせず、衝突として見せる", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockRejectedValueOnce(conflict);
      vi.spyOn(boardsApi, "get").mockResolvedValue(stored("相手のシーン", "v9"));
      const { hook, onSaved } = setup();
      await act(() => hook.result.current.save());
      await act(() => hook.result.current.save());

      expect(sentBase(1)).toBe("v1");
      expect(hook.result.current.conflicted).toBe(true);
      expect(onSaved).not.toHaveBeenCalled();
    });

    it("確かめる読み直しにも失敗したら送らず、次の保存でもう一度確かめる", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v3"));
      const { hook, onError } = setup();
      await act(() => hook.result.current.save());
      const get = vi
        .spyOn(boardsApi, "get")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(stored(sentArgs(0)[1], "v2"));

      await act(() => hook.result.current.save());
      expect(boardsApi.saveScene).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(2);

      await act(() => hook.result.current.save());
      expect(get).toHaveBeenCalledTimes(2);
      expect(sentBase(1)).toBe("v2");
    });

    // 書けていたと分かった時点で、サーバーの保存済みシーンはもう変わっている。
    it("書けていたあとの送り直しが失敗しても、引いた解釈を捨てる", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockRejectedValueOnce(boom);
      const { hook, onSaved } = setup();
      await act(() => hook.result.current.save());
      vi.spyOn(boardsApi, "get").mockResolvedValue(stored(sentArgs(0)[1], "v2"));

      await act(() => hook.result.current.save());

      expect(onSaved).toHaveBeenCalledTimes(1);
      expect(onSaved).toHaveBeenCalledWith(false);
    });

    // 描き足さずに保存し直すと、書けていなくてもサーバーのシーンは送ったものと
    // 同じ。版が進んでいなければ、書けたことにしない。同じ版でも、読み直しは UTC で
    // 書かれるので文字列は違う。
    it("書けていなくてシーンがもともと同じなら、送り直しに失敗しても解釈を捨てない", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockRejectedValueOnce(boom);
      const { hook, onSaved } = setup();
      hook.rerender({ updatedAt: "2026-12-24T23:00:00.123456789+09:00" });
      await act(() => hook.result.current.save());
      vi.spyOn(boardsApi, "get").mockResolvedValue(
        stored(sentArgs(0)[1], "2026-12-24T14:00:00.123456789Z"),
      );

      await act(() => hook.result.current.save());

      expect(boardsApi.saveScene).toHaveBeenCalledTimes(2);
      expect(onSaved).not.toHaveBeenCalled();
    });

    // 外した画像も、サーバーはまだ持っていて返してくる。数えないと、待つ時間が
    // 足りずに確かめられないまま、何度押しても進まない。
    it("確かめる読み直しの見込みに、もう参照していない画像も入れる", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v3", ["f1"]));
      const { hook, canvas } = setup();
      await act(() => hook.result.current.save());
      const get = vi
        .spyOn(boardsApi, "get")
        .mockResolvedValue(stored(sentArgs(0)[1], "v2", ["f1", "f2"]));

      canvas.elements = [image("img-1", "f1")];
      await act(() => hook.result.current.save());

      expect(Object.keys(get.mock.calls[0]![1]!.files).sort()).toEqual(["f1", "f2"]);
    });

    it("ボードを読み直したら、前の版で失った保存は確かめない", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v10"));
      const get = vi.spyOn(boardsApi, "get");
      const { hook } = setup();
      await act(() => hook.result.current.save());

      hook.rerender({ updatedAt: "v9" });
      await act(() => hook.result.current.save());

      expect(get).not.toHaveBeenCalled();
      expect(sentBase(1)).toBe("v9");
    });

    // 送っていないなら、書けていないと言い切れる。
    it("送る前に手元で落ちたら、応答を失ったとは言わない", async () => {
      const saveScene = vi.spyOn(boardsApi, "saveScene");
      const { hook, canvas, onError, markPartlySaved } = setup();
      Object.defineProperty(canvas, "files", {
        get: () => {
          throw new TypeError("broken");
        },
      });

      await act(() => hook.result.current.save());

      expect(saveScene).not.toHaveBeenCalled();
      expect(onError.mock.calls[0]![0].message).toMatch(/^保存できませんでした/);
      expect(markPartlySaved).not.toHaveBeenCalled();
    });

    // 送るのは押した時点のシーン。確かめるあいだの描き足しは未保存のまま残す。
    it("確かめるあいだに描き足したものは送らない", async () => {
      vi.spyOn(boardsApi, "saveScene")
        .mockRejectedValueOnce(timedOut)
        .mockResolvedValueOnce(saved("v2"));
      const reading = deferred<BoardWithFiles>();
      vi.spyOn(boardsApi, "get").mockReturnValueOnce(reading.promise);
      const { hook, canvas, markSaved } = setup();
      await act(() => hook.result.current.save());
      const pressed = sceneSignature(
        canvas.elements as SceneElement[],
        canvas.background,
      );

      let saving!: Promise<boolean>;
      act(() => {
        saving = hook.result.current.save();
      });
      canvas.elements = [...canvas.elements, image("img-3", "f3")];
      canvas.files = { ...canvas.files, f3: file("f3") };
      await act(async () => {
        reading.resolve(stored("前のシーン", "v1"));
        await saving;
      });

      expect(sentArgs(1)[1]).not.toContain("img-3");
      expect(sentFiles(1)).toEqual(["f1", "f2"]);
      expect(markSaved).toHaveBeenCalledWith(pressed);
    });
  });

  describe("書けたとき", () => {
    it("前の失敗の通知を下げ、上限超えの印を倒し、true を返す", async () => {
      vi.spyOn(boardsApi, "saveScene").mockResolvedValueOnce(saved("v2"));
      const { hook, dismiss, onSaved } = setup({ sceneOverLimit: true });
      expect(hook.result.current.overLimit).toBe(true);

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(true);
      expect(dismiss).toHaveBeenCalledWith(SAVE_FAILED);
      // 保存が成功した = いまのシーンはサーバーの上限を満たしている（ADR 0048）。
      expect(hook.result.current.overLimit).toBe(false);
      expect(onSaved).toHaveBeenCalledTimes(1);
    });

    it("基準にするのは送った内容の署名で、待つあいだの描き足しは含めない", async () => {
      const responding = deferred<SaveSceneResponse>();
      vi.spyOn(boardsApi, "saveScene").mockReturnValueOnce(responding.promise);
      const { hook, canvas, markSaved } = setup();
      const sent = sceneSignature(canvas.elements as SceneElement[], canvas.background);

      let saving!: Promise<boolean>;
      act(() => {
        saving = hook.result.current.save();
      });
      // 応答を待つあいだに描き足した。これは未保存のまま残らなければならない。
      canvas.elements = [...canvas.elements, image("img-3", "f1")];
      await act(async () => {
        responding.resolve(saved("v2"));
        await saving;
      });

      expect(markSaved).toHaveBeenCalledWith(sent);
      expect(markSaved).not.toHaveBeenCalledWith(
        sceneSignature(canvas.elements as SceneElement[], canvas.background),
      );
    });
  });

  describe("送らないとき", () => {
    it("排他を取れなければ送らず、false を返す", async () => {
      const saveScene = vi.spyOn(boardsApi, "saveScene");
      const { hook } = setup({ exclusive: exclusion(true) });

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(false);
      expect(saveScene).not.toHaveBeenCalled();
    });

    it("キャンバスがまだ組み上がっていなければ送らず、false を返す", async () => {
      const saveScene = vi.spyOn(boardsApi, "saveScene");
      const { hook } = setup({ withApi: false });

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(written).toBe(false);
      expect(saveScene).not.toHaveBeenCalled();
    });

    // 保存は引いた解釈を捨てるので、手直しした下書きも消える（#432）。断られたら
    // 送らない。書けていないので、続きを始める呼び出し側（「絵解き」）も止まる。
    it("確認で断られたら送らず、false を返す", async () => {
      const saveScene = vi.spyOn(boardsApi, "saveScene");
      const confirm = vi.fn(() => false);
      const { hook, onSaved } = setup({ confirm });

      let written!: boolean;
      await act(async () => {
        written = await hook.result.current.save();
      });

      expect(confirm).toHaveBeenCalledTimes(1);
      expect(written).toBe(false);
      expect(saveScene).not.toHaveBeenCalled();
      expect(onSaved).not.toHaveBeenCalled();
    });

    // 排他に弾かれて保存しないなら、失うものも無い。訊いてから何もしないと、
    // 承諾した人には保存したように読める。
    it("排他を取れなければ訊かない", async () => {
      const confirm = vi.fn(() => true);
      const { hook } = setup({ exclusive: exclusion(true), confirm });

      await act(() => hook.result.current.save());

      expect(confirm).not.toHaveBeenCalled();
    });

    // 通知の「再試行」も同じ入口を通る。失敗のあとに手直ししてから押すと、確認
    // なしで手直しが消えていた（#485 の full review）。
    it("通知の再試行も確認を通り、断れば送らない", async () => {
      const saveScene = vi.spyOn(boardsApi, "saveScene").mockRejectedValueOnce(boom);
      const confirm = vi
        .fn<() => boolean>()
        .mockReturnValueOnce(true)
        .mockReturnValueOnce(false);
      const { hook, onError, onSaved } = setup({ confirm });
      await act(() => hook.result.current.save());

      await act(async () => {
        onError.mock.calls[0]![1]!.action!.run();
        await Promise.resolve();
      });

      expect(confirm).toHaveBeenCalledTimes(2);
      expect(saveScene).toHaveBeenCalledTimes(1);
      expect(onSaved).not.toHaveBeenCalled();
    });
  });
});
