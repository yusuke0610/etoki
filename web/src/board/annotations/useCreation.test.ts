import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, boardsApi } from "../../api/boards";
import type {
  AnnotationStatus,
  CreatedRun,
  CreationProgress,
  Interpretation,
  SyncItem,
} from "../../api/types";
import { useExclusion } from "../exclusion";
import { PROGRESS_INTERVAL_MS } from "./creationProgress";
import { useCreation } from "./useCreation";
import { deferred } from "../../app/testDeferred";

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

function status(id: string, lastSyncedAt: string | undefined): AnnotationStatus {
  return {
    id,
    name: id,
    granularity: "",
    interpretationInput: `input-${id}`,
    state: lastSyncedAt === undefined ? "uncreated" : "created",
    ...(lastSyncedAt === undefined ? {} : { lastSyncedAt }),
  };
}

function setup() {
  const recordCreated = vi.fn();
  const discardRuns = vi.fn();
  const refreshAnnotations = vi
    .fn<() => Promise<AnnotationStatus[] | null>>()
    .mockResolvedValue(null);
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
    // 項目だけでなく応答ごと渡す。下書きはその runId を次の作成の前提にする
    // （ADR 0122）。
    expect(recordCreated).toHaveBeenCalledWith("a1", 3, created);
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
    const refreshing = deferred<AnnotationStatus[] | null>();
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
      refreshing.resolve(null);
      await creating;
    });
    expect(hook.result.current.creation.states.a1).toEqual({
      status: "done",
      run: created,
    });
  });

  describe("待っているあいだの件数（ADR 0150）", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** 応答を止めた作成を始める。 */
    function startHeld() {
      vi.useFakeTimers();
      const response = deferred<CreatedRun>();
      vi.spyOn(boardsApi, "createItems").mockReturnValue(response.promise);
      const { hook, onRunRecorded } = setup();
      act(() => {
        void hook.result.current.creation.create("a1", 3, interpretation);
      });
      const tick = () =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS);
        });
      return { hook, response, tick, onRunRecorded };
    }

    it("書き終えた件数を見に行き、書いていないあいだの 0 では上書きしない", async () => {
      const progress = vi
        .spyOn(boardsApi, "creationProgress")
        .mockResolvedValueOnce({ running: false, done: 0, total: 0 })
        .mockResolvedValueOnce({ running: true, done: 2, total: 5 })
        .mockResolvedValueOnce({ running: true, done: 3, total: 5 })
        .mockResolvedValue({ running: false, done: 0, total: 0 });
      const { hook, tick } = startHeld();
      // すぐ終わる作成では問い合わせない。
      expect(progress).not.toHaveBeenCalled();

      await tick();
      expect(progress).toHaveBeenCalledWith("b1", "a1");
      expect(hook.result.current.creation.states.a1).toEqual({ status: "running" });
      await tick();
      expect(hook.result.current.creation.states.a1).toEqual({
        status: "running",
        progress: { running: true, done: 2, total: 5 },
      });
      await tick();
      const last = {
        status: "running",
        progress: { running: true, done: 3, total: 5 },
      };
      expect(hook.result.current.creation.states.a1).toEqual(last);
      await tick();
      expect(progress).toHaveBeenCalledTimes(4);
      expect(hook.result.current.creation.states.a1).toEqual(last);
    });

    it("見に行けなくても、作成は失敗にせず、続けて見に行く", async () => {
      vi.spyOn(boardsApi, "creationProgress")
        .mockRejectedValueOnce(new TypeError("Failed to fetch"))
        .mockResolvedValue({ running: true, done: 1, total: 5 });
      const { hook, tick } = startHeld();

      await tick();
      expect(hook.result.current.creation.states.a1).toEqual({ status: "running" });
      await tick();
      expect(hook.result.current.creation.states.a1).toMatchObject({
        progress: { done: 1 },
      });
    });

    // 切れると: ボードを移ったあとも、作成の応答が返るまで 1 秒おきに問い合わせる。
    it("画面を離れたら見に行くのをやめ、作成の応答は受け取る", async () => {
      const progress = vi
        .spyOn(boardsApi, "creationProgress")
        .mockResolvedValue({ running: true, done: 1, total: 5 });
      const { hook, response, tick, onRunRecorded } = startHeld();
      await tick();
      expect(progress).toHaveBeenCalledTimes(1);

      hook.unmount();
      await tick();
      await tick();
      expect(progress).toHaveBeenCalledTimes(1);

      await act(async () => {
        response.resolve(created);
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(onRunRecorded).toHaveBeenCalledWith("b1");
    });

    it("作成が終わったら見に行くのをやめ、遅れて届いた件数で結果を消さない", async () => {
      const late = deferred<CreationProgress>();
      const progress = vi
        .spyOn(boardsApi, "creationProgress")
        .mockReturnValue(late.promise);
      const { hook, response, tick } = startHeld();
      await tick();

      await act(async () => {
        response.resolve(created);
        await vi.advanceTimersByTimeAsync(0);
      });
      const done = { status: "done", run: created };
      expect(hook.result.current.creation.states.a1).toEqual(done);

      await act(async () => {
        late.resolve({ running: true, done: 1, total: 5 });
        await vi.advanceTimersByTimeAsync(PROGRESS_INTERVAL_MS * 3);
      });
      expect(hook.result.current.creation.states.a1).toEqual(done);
      expect(progress).toHaveBeenCalledTimes(1);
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

  // **作られているかもしれない失敗では、作られていないと言わず、状態を取り直す**
  // （ADR 0122）。応答が届かなかった作成はサーバーが記録していることがあり、
  // 取り直せばカードが作成済みになる。取り直してから失敗にする（成功と同じ）。
  //
  // 切れると: 「etoki に接続できませんでした」とだけ出て、作れていないと思って
  // 絵解き直さずに押し直す。取り直しが抜けると、作れていてもカードが未作成のまま。
  it("応答が届かなかったら、作られているかもしれないと言い、状態を取り直してから失敗にする", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new TypeError("Failed to fetch"),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const refreshing = deferred<AnnotationStatus[] | null>();
    const { hook, recordCreated, discardRuns, refreshAnnotations, onRunRecorded } =
      setup();
    refreshAnnotations.mockReturnValue(refreshing.promise);

    let creating!: Promise<void>;
    act(() => {
      creating = hook.result.current.creation.create("a1", 3, interpretation);
    });
    await act(async () => {
      await vi.waitFor(() => expect(refreshAnnotations).toHaveBeenCalledTimes(1));
    });
    expect(hook.result.current.creation.states.a1).toEqual({ status: "running" });
    expect(hook.result.current.exclusive.running).toBe("creating");

    await act(async () => {
      refreshing.resolve(null);
      await creating;
    });
    const state = hook.result.current.creation.states.a1;
    expect(state?.status).toBe("error");
    const message = state?.status === "error" ? state.failure.message : "";
    expect(message).toContain("作成の応答が届きませんでした。");
    expect(message).toContain("GitHub に作られているかもしれません。");
    expect(message).toContain(
      "GitHub にあるものを確かめてから、絵解きからやり直してください。",
    );
    expect(discardRuns).toHaveBeenCalledWith("a1");
    expect(recordCreated).not.toHaveBeenCalled();
    // 記録したかは分からない。固定を立てると、まだ選び直せるボードで
    // 「作成先を変更」が消える。
    expect(onRunRecorded).not.toHaveBeenCalled();
    expect(hook.result.current.exclusive.running).toBeNull();
  });

  // etoki の手前（プロキシ）の時間切れも、応答が届かなかったのと同じ（ADR 0122）。
  // サーバーは作って記録したあとかもしれない。手前の本文は契約の外なので、code は
  // `internal` のまま届く（`boards.ts`）。
  //
  // 切れると: 「内部エラー」とだけ出て、作れたかもしれないことを言わず、カードも
  // 未作成のまま残る。
  it.each([502, 503, 504])(
    "etoki の手前が %i を返したら、作られているかもしれないと言い、状態を取り直す",
    async (status) => {
      vi.spyOn(boardsApi, "createItems").mockRejectedValue(
        new ApiError(status, "internal", "<html>Gateway Timeout</html>"),
      );
      const { hook, recordCreated, discardRuns, refreshAnnotations, onRunRecorded } =
        setup();

      await act(() => hook.result.current.creation.create("a1", 3, interpretation));

      const state = hook.result.current.creation.states.a1;
      expect(state?.status).toBe("error");
      const failure = state?.status === "error" ? state.failure : undefined;
      // 案内の後半（作成済みなら確かめて絵解き直す）は応答が届かなかったときと
      // 共有している。この分岐だけ削られても気づけるよう、ステータスごとに見る。
      expect(failure?.message).toContain("作成の応答が届きませんでした。");
      expect(failure?.message).toContain("GitHub に作られているかもしれません。");
      expect(failure?.message).toContain(
        "作成済みになっていたら、GitHub にあるものを確かめてから、絵解きからやり直してください。",
      );
      // 手前が返した本文は、手掛かりとして畳んだ側にだけ置く。
      expect(failure?.detail).toBe("<html>Gateway Timeout</html>");
      expect(refreshAnnotations).toHaveBeenCalledTimes(1);
      expect(discardRuns).toHaveBeenCalledWith("a1");
      expect(recordCreated).not.toHaveBeenCalled();
      expect(onRunRecorded).not.toHaveBeenCalled();
    },
  );

  // 応答が届かなくても、取り直した一覧にこの注釈の run があれば記録は確かにある
  // （ADR 0014）。
  //
  // 切れると: カードは作成済みになるのに、開き直すまで「作成先を変更」が押せたまま
  // 残り、押した先で 409 になる。
  it("作られたか分からなくても、取り直した一覧に run があれば、run があるボードを伝える", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(504, "internal", "<html>Gateway Timeout</html>"),
    );
    const { hook, refreshAnnotations, onRunRecorded } = setup();
    refreshAnnotations.mockResolvedValue([
      status("a1", "2026-10-07T00:00:00Z"),
      status("a2", undefined),
    ]);

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(onRunRecorded).toHaveBeenCalledTimes(1);
    expect(onRunRecorded).toHaveBeenCalledWith("b1");
  });

  // 一覧で run があるのが別の注釈なら、この作成が記録されたかは分からないまま。
  it("取り直した一覧でこの注釈に run が無ければ、固定を伝えない", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(504, "internal", "<html>Gateway Timeout</html>"),
    );
    const { hook, refreshAnnotations, onRunRecorded } = setup();
    refreshAnnotations.mockResolvedValue([
      status("a1", undefined),
      status("a2", "2026-10-07T00:00:00Z"),
    ]);

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    expect(onRunRecorded).not.toHaveBeenCalled();
  });

  // etoki 自身の 5xx は契約の code を載せ、作っていないと答えている。手前の時間切れと
  // 取り違えて取り直さない。
  it("etoki 自身が返した 500 の internal は、作られているかもしれないとは言わない", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(500, "internal", "etoki: internal error"),
    );
    const { hook, refreshAnnotations } = setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    // 失敗の状態と、etoki の内部エラーという案内が残ること自体も見る。否定だけ
    // では、状態を更新せずに終わる実装も通す。
    const state = hook.result.current.creation.states.a1;
    expect(state?.status).toBe("error");
    const message = state?.status === "error" ? state.failure.message : "";
    expect(message).toContain("etoki の内部でエラーが起きました。");
    expect(message).not.toContain("作られているかもしれません");
    expect(refreshAnnotations).not.toHaveBeenCalled();
  });

  // 解釈のあとに作成が記録されていた（ADR 0122）。記録は確かにあるので、状態を
  // 取り直し、作成先の固定も伝える。
  it("解釈のあとに作成が記録されていたら、状態を取り直し、run があるボードを伝える", async () => {
    vi.spyOn(boardsApi, "createItems").mockRejectedValue(
      new ApiError(409, "creation_conflict", "etoki: another creation was recorded"),
    );
    const { hook, recordCreated, discardRuns, refreshAnnotations, onRunRecorded } =
      setup();

    await act(() => hook.result.current.creation.create("a1", 3, interpretation));

    const state = hook.result.current.creation.states.a1;
    expect(state?.status).toBe("error");
    const message = state?.status === "error" ? state.failure.message : "";
    expect(message).toContain("別のタブか端末、または応答の届かなかった作成");
    expect(message).toContain(
      "GitHub にあるものを確かめてから、絵解きからやり直してください。",
    );
    expect(refreshAnnotations).toHaveBeenCalledTimes(1);
    expect(discardRuns).toHaveBeenCalledWith("a1");
    expect(onRunRecorded).toHaveBeenCalledWith("b1");
    expect(recordCreated).not.toHaveBeenCalled();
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
        new ApiError(409, code, "stopped", undefined, editedItems, unavailableItems),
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
      new ApiError(
        409,
        "conflict",
        "x",
        undefined,
        [],
        [{ itemId: "I_2", reason: "deleted" }],
      ),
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
    expect(recordCreated).toHaveBeenCalledWith("a1", 3, created);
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
