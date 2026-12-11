import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, boardsApi } from "../../api/boards";
import type { CreatedRun, Interpretation, SyncItem } from "../../api/types";
import { useExclusion } from "../exclusion";
import { useCreation } from "./useCreation";

/**
 * 解釈結果から draft issue を作る（#146 で `BoardPage` から切り出し）。
 *
 * **作成は取り消せない**（ADR 0009）。守りたいのは次の 3 つ。
 *
 * - 保存・取り込み・別の作成と並走させない（`exclusion.ts`）。並走すると、
 *   作った内容と記録される `content_hash` が食い違ったり、作ったのに結果が
 *   消えて押し直され、draft issue が重複したりする。
 * - 注釈の状態を取り直すまで「実行中」を保つ。先に終えると、作ったばかりの
 *   item が畳み込みに入る前の隙間で押し直せる（`.claude/rules/async-ui.md`）。
 * - 保存を挟んだら、遅れて届いた結果を出さない。保存前の解釈に対するものを
 *   いまの内容に対して作られたと誤読させない。
 *
 * もう 1 つ、**作成の応答が届いたら、run を記録したボードを伝える**（#514）。
 * 作成先の固定は run の有無で決まる（ADR 0014）ので、伝えないと開き直すまで
 * 「作成先を変更」が押せたまま残り、押した先で 409 になる。
 */

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const interpretation: Interpretation = { summary: "s", contentHash: "h", items: [] };

const item: SyncItem = {
  itemId: "I_1",
  kind: "issue",
  title: "t",
  body: "",
  localId: "l1",
  action: "created",
  confirmed: true,
};

const created: CreatedRun = {
  runId: 7,
  createdAt: "2026-10-07T00:00:00Z",
  items: [item],
};

function setup() {
  const recordCreated = vi.fn();
  const discardRuns = vi.fn();
  const refreshAnnotations = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const onRunRecorded = vi.fn<(boardId: string) => void>();
  const hook = renderHook(() => {
    const exclusive = useExclusion();
    const creation = useCreation({
      boardId: "b1",
      exclusive,
      recordCreated,
      discardRuns,
      refreshAnnotations,
      onRunRecorded,
    });
    return { exclusive, creation };
  });
  return { hook, recordCreated, discardRuns, refreshAnnotations, onRunRecorded };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useCreation", () => {
  it("作れたら、解釈に結びつけ、履歴を捨て、注釈の状態を取り直してから終える", async () => {
    const createItems = vi.spyOn(boardsApi, "createItems").mockResolvedValue(created);
    const { hook, recordCreated, discardRuns, refreshAnnotations } = setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(createItems).toHaveBeenCalledWith("b1", "a1", interpretation);
    expect(recordCreated).toHaveBeenCalledWith("a1", 3, [item]);
    expect(discardRuns).toHaveBeenCalledWith("a1");
    expect(refreshAnnotations).toHaveBeenCalledTimes(1);
    expect(hook.result.current.creation.states.a1).toEqual({
      status: "done",
      run: created,
    });
    expect(hook.result.current.exclusive.running).toBeNull();
  });

  it("注釈の状態を取り直すあいだは実行中のままにする", async () => {
    vi.spyOn(boardsApi, "createItems").mockResolvedValue(created);
    const refreshing = deferred<void>();
    const { hook, refreshAnnotations } = setup();
    refreshAnnotations.mockReturnValue(refreshing.promise);

    let creating!: Promise<void>;
    act(() => {
      creating = hook.result.current.creation.create("a1", 3, interpretation);
    });
    // 作成の応答は届き、取り直しを待っている。
    await act(async () => {
      await vi.waitFor(() => expect(refreshAnnotations).toHaveBeenCalled());
    });
    expect(hook.result.current.creation.states.a1).toEqual({ status: "running" });
    expect(hook.result.current.exclusive.running).toBe("creating");

    await act(async () => {
      refreshing.resolve();
      await creating;
    });
    expect(hook.result.current.creation.states.a1).toEqual({
      status: "done",
      run: created,
    });
  });

  it("失敗したら失敗を出し、解釈への結びつけも履歴の破棄も取り直しもしない", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(502, "test_unknown", "boom"),
    );
    const { hook, recordCreated, discardRuns, refreshAnnotations, onRunRecorded } =
      setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(hook.result.current.creation.states.a1).toEqual({
      status: "error",
      failure: { message: "作成できませんでした: boom", detail: "" },
    });
    expect(recordCreated).not.toHaveBeenCalled();
    expect(discardRuns).not.toHaveBeenCalled();
    expect(refreshAnnotations).not.toHaveBeenCalled();
    // **失敗の応答では run は残っていない**（作成の口が 201 以外で返すのは、
    // run を記録しなかったときだけ）。固定を立てると、まだ選び直せるボードで
    // 「作成先を変更」が消える。
    expect(onRunRecorded).not.toHaveBeenCalled();
  });

  // GitHub の側が変わって止まった 409 は、直された項目と draft issue でなくなった
  // 項目を 1 回に一緒に運ぶ（ADR 0125、#434）。**どちらの code でも両方を渡す。**
  // code で片方だけ読むと、もう片方の項目は押し直すまで画面に出ない。
  it.each(["edited_on_github", "draft_unavailable"])(
    "%s で止まったら、直された項目と draft issue でなくなった項目を両方渡す",
    async (code) => {
      const editedItems = [{ itemId: "I_1", title: "t", body: "b", version: "v1" }];
      const unavailableItems = [{ itemId: "I_2", reason: "converted" as const }];
      vi.spyOn(boardsApi, "createItems").mockRejectedValue(
        new ApiError(409, code, "stopped", editedItems, unavailableItems),
      );
      const { hook } = setup();

      await act(() => hook.result.current.creation.create("a1", 3, interpretation));

      const state = hook.result.current.creation.states.a1;
      if (state?.status !== "error") throw new Error("失敗になっていない");
      expect(state.editedOnGitHub).toEqual(editedItems);
      expect(state.unavailable).toEqual(unavailableItems);
    },
  );

  // ほかの失敗の本文に載っていても読まない（契約ではその 2 つの code にしか載らない）。
  it("ほかの code の失敗では、止まった項目を渡さない", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(409, "conflict", "x", [], [{ itemId: "I_2", reason: "deleted" }]),
    );
    const { hook } = setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    const state = hook.result.current.creation.states.a1;
    if (state?.status !== "error") throw new Error("失敗になっていない");
    expect(state.unavailable).toBeUndefined();
    expect(state.editedOnGitHub).toBeUndefined();
  });

  // 切れると: 最初の作成のあと、開き直すまで「作成先を変更」が押せたまま残り、
  // 選び直した先で 409 になる（#514）。
  it("作成の応答が届いたら、run を記録したボードを伝える", async () => {
    vi.spyOn(boardsApi, "createItems").mockResolvedValue(created);
    const { hook, onRunRecorded } = setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(onRunRecorded).toHaveBeenCalledTimes(1);
    expect(onRunRecorded).toHaveBeenCalledWith("b1");
  });

  // 途中で失敗しても、作れたぶんは run に記録されている（ADR 0009）。サーバーは
  // その時点で固定する（ADR 0014）ので、画面も固定に倒す。
  it("途中で失敗した応答でも、run を記録したボードを伝える", async () => {
    vi.spyOn(boardsApi, "createItems").mockResolvedValue({
      ...created,
      incomplete: true,
      error: "github: rate limited",
    });
    const { hook, onRunRecorded } = setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(onRunRecorded).toHaveBeenCalledWith("b1");
  });

  // **結果を捨てても、run が残ったことは捨てない。** 世代が見ているのは「どの
  // 解釈に対する結果か」で、固定はボードについての事実。世代の照合の後ろに
  // 置くと、保存を挟んだ作成のあとだけ固定が立たない。
  it("保存を挟んで結果を出さなくても、run を記録したボードは伝える", async () => {
    const pending = deferred<CreatedRun>();
    vi.spyOn(boardsApi, "createItems").mockReturnValue(pending.promise);
    const { hook, onRunRecorded } = setup();

    let creating!: Promise<void>;
    act(() => {
      creating = hook.result.current.creation.create("a1", 3, interpretation);
    });
    act(() => hook.result.current.creation.keepOnly(new Set()));

    await act(async () => {
      pending.resolve(created);
      await creating;
    });
    expect(hook.result.current.creation.states).toEqual({});
    expect(onRunRecorded).toHaveBeenCalledWith("b1");
  });

  it("保存を挟んだら、遅れて届いた結果を出さず、解釈にも結びつけない", async () => {
    const pending = deferred<CreatedRun>();
    vi.spyOn(boardsApi, "createItems").mockReturnValue(pending.promise);
    const { hook, recordCreated, discardRuns } = setup();

    let creating!: Promise<void>;
    act(() => {
      creating = hook.result.current.creation.create("a1", 3, interpretation);
    });
    act(() => hook.result.current.creation.keepOnly(new Set()));
    expect(hook.result.current.creation.states).toEqual({});

    await act(async () => {
      pending.resolve(created);
      await creating;
    });
    expect(hook.result.current.creation.states).toEqual({});
    expect(recordCreated).not.toHaveBeenCalled();
    expect(discardRuns).not.toHaveBeenCalled();
  });

  // 保存のあと、入力が変わっていない注釈の作成の結果は残す（ADR 0123）。結果は
  // 解釈から作ったもので、その解釈が残るなら結果も読める。
  it("保存のあと、残すと言われた注釈の結果だけを残す", async () => {
    vi.spyOn(boardsApi, "createItems").mockResolvedValue(created);
    const { hook } = setup();
    await act(() => hook.result.current.creation.create("a1", 3, interpretation));
    await act(() => hook.result.current.creation.create("a2", 4, interpretation));

    act(() => hook.result.current.creation.keepOnly(new Set(["a1"])));

    expect(hook.result.current.creation.states).toEqual({
      a1: { status: "done", run: created },
    });
  });

  // 失敗の知らせは残さない（`web/src/board/annotations/CLAUDE.md`）。保存の前の
  // 作成の失敗で、残すと保存のあとも作成に失敗したままに見える。
  it("保存のあと、残すと言われた注釈でも、作成の失敗は残さない", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(502, "test_unknown", "boom"),
    );
    const { hook } = setup();
    await act(() => hook.result.current.creation.create("a1", 3, interpretation));
    expect(hook.result.current.creation.states.a1?.status).toBe("error");

    act(() => hook.result.current.creation.keepOnly(new Set(["a1"])));

    expect(hook.result.current.creation.states).toEqual({});
  });

  it("残す注釈で走っている作成の結果は、遅れて届いても受け取る", async () => {
    const pending = deferred<CreatedRun>();
    vi.spyOn(boardsApi, "createItems").mockReturnValue(pending.promise);
    const { hook, recordCreated } = setup();

    let creating!: Promise<void>;
    act(() => {
      creating = hook.result.current.creation.create("a1", 3, interpretation);
    });
    act(() => hook.result.current.creation.keepOnly(new Set(["a1"])));

    await act(async () => {
      pending.resolve(created);
      await creating;
    });
    expect(hook.result.current.creation.states.a1).toEqual({
      status: "done",
      run: created,
    });
    expect(recordCreated).toHaveBeenCalledWith("a1", 3, [item]);
  });

  it.each(["saving", "importing"] as const)("%s の最中は API を呼ばない", async (op) => {
    const createItems = vi.spyOn(boardsApi, "createItems").mockResolvedValue(created);
    const { hook } = setup();
    const other = deferred<void>();

    let running!: Promise<boolean>;
    act(() => {
      running = hook.result.current.exclusive.run(op, () => other.promise);
    });
    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(createItems).not.toHaveBeenCalled();
    expect(hook.result.current.creation.states).toEqual({});

    await act(async () => {
      other.resolve();
      await running;
    });
  });

  it("作成中にもう 1 件押しても、API は 1 回しか呼ばない", async () => {
    const pending = deferred<CreatedRun>();
    const createItems = vi
      .spyOn(boardsApi, "createItems")
      .mockReturnValue(pending.promise);
    const { hook } = setup();

    let first!: Promise<void>;
    act(() => {
      first = hook.result.current.creation.create("a1", 3, interpretation);
      void hook.result.current.creation.create("a2", 1, interpretation);
    });
    expect(createItems).toHaveBeenCalledTimes(1);
    expect(hook.result.current.creation.states).not.toHaveProperty("a2");

    await act(async () => {
      pending.resolve(created);
      await first;
    });
  });
});
