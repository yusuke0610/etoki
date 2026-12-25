import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, boardsApi } from "../../api/boards";
import type {
  AnnotationImage,
  AnnotationStatus,
  InterpretationResult,
  InterpretationJob,
  SyncItem,
} from "../../api/types";
import { exportAnnotationImage, imageDigest } from "../../excalidraw/image";
import { JOB_POLL_MAX_FAILURES } from "../jobPolling";
import { useInterpretations } from "./useInterpretations";
import { deferred } from "../../app/testDeferred";

// 画像の書き出しは canvas が要るので jsdom では動かない（`web/e2e/CLAUDE.md`）。
// ここで見るのは、書き出した画像がそのまま解釈に渡ることと、保存のあとに
// 書き出した画像と比べること（ADR 0123）。要約（`imageDigest`）は本物を使う。
vi.mock("../../excalidraw/image", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../excalidraw/image")>()),
  exportAnnotationImage: vi.fn(),
}));

/**
 * 注釈の解釈と、引いた解釈の履歴（#146 で `BoardPage` から切り出し）。
 *
 * **守りたいのは 4 つ。** 保存を挟んだら保存前のシーンに対する解釈を出さないこと
 * （`web/src/board/annotations/CLAUDE.md`「引いた解釈と実行の履歴」）、引き直しに失敗しても前の結果を
 * 消さないこと、解釈をサーバーのジョブとして走らせ、画面を離れても止めないこと、
 * 開き直したら走っているジョブを画面に戻すこと（ADR 0085）。
 */

const annotation = (id: string, granularity: AnnotationStatus["granularity"]) =>
  ({
    id,
    name: id,
    granularity,
    interpretationInput: `input-${id}`,
    state: "uncreated",
  }) satisfies AnnotationStatus;

const result = (summary: string): InterpretationResult => ({
  summary,
  contentHash: "h",
  items: [],
  context: { premise: "", otherItems: [], omittedOtherItems: 0 },
});

const job = (
  id: string,
  status: InterpretationJob["status"],
  rest: Partial<InterpretationJob> = {},
): InterpretationJob => ({
  id,
  annotationId: "a1",
  interpretationInput: "input-a1",
  status,
  startedAt: "2026-10-19T09:00:00Z",
  outdated: false,
  ...rest,
});

const done = (id: string, summary: string) =>
  job(id, "succeeded", { result: result(summary) });

const image: AnnotationImage = { mediaType: "image/png", data: "AAAA" };
const api = {
  getAppState: () => ({ isLoading: false }),
} as unknown as ExcalidrawImperativeAPI;
/** `image` を送ったジョブが名乗る要約。計算は本物を使う。 */
const digest = (await imageDigest(image)) ?? "";

/** ジョブを見に行く間隔を詰めて、待たずに済ませる。 */
const poll = 1;

/** 副作用のある API を、何もしない応答で埋める。個別のテストが上書きする。 */
function stubApi() {
  return {
    interpret: vi.spyOn(boardsApi, "interpret"),
    getJob: vi.spyOn(boardsApi, "interpretationJob"),
    discard: vi.spyOn(boardsApi, "discardInterpretationJob").mockResolvedValue(),
    list: vi.spyOn(boardsApi, "interpretationJobs").mockResolvedValue([]),
  };
}

function render(
  annotations: AnnotationStatus[] = [annotation("a1", "")],
  options: { api?: ExcalidrawImperativeAPI | null; enabled?: boolean } = {},
) {
  return renderHook(() =>
    useInterpretations({
      api: options.api ?? null,
      boardId: "b1",
      annotations,
      enabled: options.enabled ?? true,
      pollIntervalMs: poll,
    }),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(exportAnnotationImage).mockReset();
});

describe("useInterpretations", () => {
  it("解釈すると結果が積まれて選ばれ、実行したときの粒度を控える", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(done("j1", "一つ目"));
    const { result: hook } = render([annotation("a1", "epic")], { api });

    await act(() => hook.current.interpret("a1"));

    expect(s.interpret).toHaveBeenCalledWith("b1", "a1", image);
    const state = hook.current.states.a1;
    expect(state?.running).toBe(false);
    expect(state?.runs).toHaveLength(1);
    expect(state?.runs[0]?.granularity).toBe("epic");
    expect(state?.runs[0]?.result).toEqual(result("一つ目"));
    expect(state?.selectedId).toBe(state?.runs[0]?.id);
  });

  it("走っているあいだは見に行き続け、終わったら止める", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob
      .mockResolvedValueOnce(job("j1", "running"))
      .mockResolvedValueOnce(job("j1", "running"))
      .mockResolvedValue(done("j1", "終わった"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    expect(s.getJob).toHaveBeenCalledTimes(3);
    expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("終わった");
  });

  it("見に行く呼び出しが一時的に失敗しても、待つのをやめずに結果を積む", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new ApiError(502, "internal", "bad gateway"))
      .mockResolvedValue(done("j1", "取り直せた"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    expect(hook.current.states.a1?.failure).toBeUndefined();
    expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("取り直せた");
  });

  it("一時的な失敗が上限まで続いたら、失敗として出す", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockRejectedValue(new TypeError("Failed to fetch"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    expect(s.getJob).toHaveBeenCalledTimes(JOB_POLL_MAX_FAILURES);
    expect(hook.current.states.a1?.failure?.message).toMatch(/^絵解きできませんでした/);
    expect(hook.current.states.a1?.running).toBe(false);
  });

  it("ジョブが消えていたら（404）、見に行き直さずに失敗として出す", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockRejectedValue(new ApiError(404, "not_found", "not found"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    expect(s.getJob).toHaveBeenCalledTimes(1);
    expect(hook.current.states.a1?.failure?.message).toMatch(/^絵解きできませんでした/);
  });

  // 捨てると、開き直したときに払った結果が消える（ADR 0148）。
  it("結果を受け取っても、サーバーのジョブは捨てない。時刻はサーバーのものを出す", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(done("j1", "一つ目"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    expect(hook.current.states.a1?.runs[0]?.at).toBe("2026-10-19T09:00:00Z");
    expect(s.discard).not.toHaveBeenCalled();
  });

  it("ジョブが失敗したら、リクエストの失敗と同じ文言で出す。受け取り済みとして捨てる", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(
      job("j1", "failed", { error: { code: "llm_unavailable", error: "401" } }),
    );
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    const failure = hook.current.states.a1?.failure;
    expect(failure?.message).toMatch(/^絵解きできませんでした: /);
    expect(failure?.detail).toBe("401");
    expect(hook.current.states.a1?.running).toBe(false);
    expect(s.discard).toHaveBeenCalledWith("b1", "j1");
  });

  it("始めるリクエストが失敗しても、前の結果は消さない", async () => {
    const s = stubApi();
    s.interpret
      .mockResolvedValueOnce(job("j1", "running"))
      .mockRejectedValueOnce(new ApiError(500, "test_unknown", "boom"));
    s.getJob.mockResolvedValue(done("j1", "一つ目"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));
    await act(() => hook.current.interpret("a1"));

    expect(s.interpret).toHaveBeenCalledTimes(2);
    const state = hook.current.states.a1;
    expect(state?.failure).toEqual({
      message: "絵解きできませんでした: boom",
      detail: "",
    });
    expect(state?.runs.map((r) => r.result.summary)).toEqual(["一つ目"]);
  });

  it("同じ注釈を引き直したら、先に投げた応答は捨てる", async () => {
    const first = deferred<InterpretationJob>();
    const second = deferred<InterpretationJob>();
    const s = stubApi();
    s.interpret.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    s.getJob.mockImplementation((_b, id) =>
      Promise.resolve(done(id, id === "j-first" ? "先" : "後")),
    );
    const { result: hook } = render();

    let a!: Promise<void>;
    let b!: Promise<void>;
    // 先の要求が送られてから押し直す。送る前に押し直すと、先の要求は送られない。
    act(() => {
      a = hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.interpret).toHaveBeenCalledTimes(1));
    act(() => {
      b = hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.interpret).toHaveBeenCalledTimes(2));
    await act(async () => {
      second.resolve(job("j-second", "running"));
      first.resolve(job("j-first", "running"));
      await Promise.all([a, b]);
    });

    expect(hook.current.states.a1?.runs.map((r) => r.result.summary)).toEqual(["後"]);
    // 古い要求のジョブは捨てない。押し直しでサーバーが同じジョブを返すことがあり、
    // 捨てると新しい要求が見ているジョブまで止まる。
    expect(s.discard).not.toHaveBeenCalledWith("b1", "j-first");
  });

  it("入力を確かめられない保存を挟んだら、遅れて届いた応答を入れず、全部消え、サーバーのジョブも止める", async () => {
    const pending = deferred<InterpretationJob>();
    const s = stubApi();
    s.interpret
      .mockResolvedValueOnce(job("j1", "running"))
      .mockReturnValueOnce(pending.promise);
    s.getJob.mockResolvedValue(done("j1", "保存前に引いたもの"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));
    let running!: Promise<void>;
    act(() => {
      running = hook.current.interpret("a1");
    });
    // 始める要求が送られてから保存が挟まる。
    await waitFor(() => expect(s.interpret).toHaveBeenCalledTimes(2));
    act(() => {
      hook.current.keepUnchanged(null, null);
    });
    expect(hook.current.states).toEqual({});

    await act(async () => {
      pending.resolve(job("j2", "running"));
      await running;
    });
    expect(hook.current.states).toEqual({});
    // 始めている最中に保存が挟まったジョブは、返ってきた時点で止める。
    expect(s.discard).toHaveBeenCalledWith("b1", "j2");
  });

  it("入力を確かめられない保存では、走っているジョブをサーバーでも止める", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.getJob).toHaveBeenCalled());
    act(() => {
      hook.current.keepUnchanged(null, null);
    });

    expect(s.discard).toHaveBeenCalledWith("b1", "j1");
    expect(hook.current.states).toEqual({});
  });

  // 押した人が止められる（#330）。失敗の帯は出さず、前の結果も残す。
  it("取り消すと、サーバーのジョブを止め、見に行くのをやめ、失敗にはしない", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    await act(() => hook.current.cancel("a1"));

    expect(s.discard).toHaveBeenCalledWith("b1", "j1");
    const state = hook.current.states.a1;
    expect(state?.running).toBe(false);
    expect(state?.jobId).toBeUndefined();
    expect(state?.failure).toBeUndefined();

    // 見に行くのもやめる。止めたジョブを見に行き続けると、404 を失敗として出す。
    const calls = s.getJob.mock.calls.length;
    await new Promise((r) => setTimeout(r, 20));
    expect(s.getJob.mock.calls.length).toBeLessThanOrEqual(calls + 1);
    expect(hook.current.states.a1?.failure).toBeUndefined();
  });

  // ジョブが分かる前に取り消せると、押し直したときに同じジョブが返る仕組みと
  // 競合する。始める途中は何もしない。
  it("ジョブが分かる前は、取り消しは何もしない", async () => {
    const s = stubApi();
    const started = deferred<InterpretationJob>();
    s.interpret.mockReturnValue(started.promise);
    s.getJob.mockResolvedValue(done("j1", "一つ目"));
    const { result: hook } = render();

    let pending!: Promise<void>;
    act(() => {
      pending = hook.current.interpret("a1");
    });
    await act(() => hook.current.cancel("a1"));
    expect(s.discard).not.toHaveBeenCalled();
    expect(hook.current.states.a1?.running).toBe(true);

    started.resolve(job("j1", "running"));
    await act(() => pending);
    expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("一つ目");
  });

  it("取り消したあとに押し直せば、新しく絵解く", async () => {
    const s = stubApi();
    s.interpret
      .mockResolvedValueOnce(job("j1", "running"))
      .mockResolvedValueOnce(job("j2", "running"));
    s.getJob.mockImplementation((_b, id) =>
      Promise.resolve(id === "j1" ? job("j1", "running") : done("j2", "やり直した")),
    );
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    await act(() => hook.current.cancel("a1"));

    await act(() => hook.current.interpret("a1"));
    expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("やり直した");
    expect(hook.current.states.a1?.failure).toBeUndefined();
  });

  it("開き直して戻した、走っているジョブも取り消せる", async () => {
    const s = stubApi();
    s.list.mockResolvedValue([job("j1", "running")]);
    s.getJob.mockResolvedValue(job("j1", "running"));
    const { result: hook } = render(undefined, { api });

    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    await act(() => hook.current.cancel("a1"));

    expect(s.discard).toHaveBeenCalledWith("b1", "j1");
    expect(hook.current.states.a1?.running).toBe(false);
  });

  // 取り消しを送っても、サーバーが受けたとは限らない（#330 のレビュー）。受けて
  // いないのに画面だけ止めると、ジョブは走り続けて枠を握り、開き直すと戻ってくる。
  it("取り消しが失敗したら、絵解き中のまま見に行き続け、取り消せなかったと出す", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    s.discard.mockRejectedValueOnce(new ApiError(500, "internal", "boom"));
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    await act(() => hook.current.cancel("a1"));

    const state = hook.current.states.a1;
    expect(state?.running).toBe(true);
    expect(state?.jobId).toBe("j1");
    expect(state?.cancelling).toBe(false);
    expect(state?.failure?.message).toMatch(/^絵解きを取り消せませんでした/);

    // 見に行き続ける。押し直せば、もう一度取り消せる。
    const calls = s.getJob.mock.calls.length;
    await waitFor(() => expect(s.getJob.mock.calls.length).toBeGreaterThan(calls));
    await act(() => hook.current.cancel("a1"));
    expect(hook.current.states.a1?.running).toBe(false);
  });

  // 消えていた（受け取り済みや期限切れ）なら、サーバーにはもう無い。取り消せている。
  it("取り消しが 404 なら、取り消せたものとして扱う", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    s.discard.mockRejectedValueOnce(new ApiError(404, "not_found", "gone"));
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    await act(() => hook.current.cancel("a1"));

    expect(hook.current.states.a1?.running).toBe(false);
    expect(hook.current.states.a1?.failure).toBeUndefined();
  });

  it("取り消しの返事を待つあいだは、取り消し中にする", async () => {
    const s = stubApi();
    const discarded = deferred<void>();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    s.discard.mockReturnValueOnce(discarded.promise);
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    let pending!: Promise<void>;
    act(() => {
      pending = hook.current.cancel("a1");
    });
    expect(hook.current.states.a1?.cancelling).toBe(true);
    expect(hook.current.states.a1?.running).toBe(true);

    discarded.resolve();
    await act(() => pending);
    expect(hook.current.states.a1?.running).toBe(false);
    expect(hook.current.states.a1?.cancelling).toBe(false);
  });

  // サーバーは取り消しを受けた時点でジョブを消すので、返事より先に、見に行った
  // ほうが 404 を受けうる（#333 のレビュー）。それを失敗として出すと、取り消した
  // ものが「絵解きできませんでした」になる。
  it("取り消しの返事を待つあいだに見に行って 404 が返っても、失敗にしない", async () => {
    const s = stubApi();
    const discarded = deferred<void>();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    s.discard.mockReturnValueOnce(discarded.promise);
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    let pending!: Promise<void>;
    act(() => {
      pending = hook.current.cancel("a1");
    });
    s.getJob.mockRejectedValue(new ApiError(404, "not_found", "gone"));
    const calls = s.getJob.mock.calls.length;
    await waitFor(() => expect(s.getJob.mock.calls.length).toBeGreaterThan(calls));
    // 返事が来るまでは、取り消し中のまま待つ。
    expect(hook.current.states.a1?.failure).toBeUndefined();
    expect(hook.current.states.a1?.cancelling).toBe(true);

    discarded.resolve();
    await act(() => pending);
    const state = hook.current.states.a1;
    expect(state?.running).toBe(false);
    expect(state?.failure).toBeUndefined();
  });

  // 取り消すは「要らない」の意味なので、返事を待つあいだに終わった結果も積まない。
  it("取り消しの返事を待つあいだに終わっても、取り消せたら結果を積まない", async () => {
    const s = stubApi();
    const discarded = deferred<void>();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    s.discard.mockReturnValueOnce(discarded.promise);
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    let pending!: Promise<void>;
    act(() => {
      pending = hook.current.cancel("a1");
    });
    s.getJob.mockResolvedValue(done("j1", "間に合った"));
    const calls = s.getJob.mock.calls.length;
    await waitFor(() => expect(s.getJob.mock.calls.length).toBeGreaterThan(calls));
    expect(hook.current.states.a1?.runs).toEqual([]);

    discarded.resolve();
    await act(() => pending);
    expect(hook.current.states.a1?.running).toBe(false);
    expect(hook.current.states.a1?.runs).toEqual([]);
  });

  // 取り消せなかったなら、ジョブは止まっていない。届いた結果はそのまま受け取る。
  it("取り消しが失敗したら、返事を待つあいだに終わった結果を積む", async () => {
    const s = stubApi();
    let failDiscard!: (e: unknown) => void;
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    s.discard.mockReturnValueOnce(
      new Promise<void>((_, reject) => {
        failDiscard = reject;
      }),
    );
    const { result: hook } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));
    let pending!: Promise<void>;
    act(() => {
      pending = hook.current.cancel("a1");
    });
    s.getJob.mockResolvedValue(done("j1", "止まらなかった"));
    const calls = s.getJob.mock.calls.length;
    await waitFor(() => expect(s.getJob.mock.calls.length).toBeGreaterThan(calls));

    failDiscard(new ApiError(500, "internal", "boom"));
    await act(() => pending);
    await waitFor(() =>
      expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("止まらなかった"),
    );
    expect(hook.current.states.a1?.running).toBe(false);
  });

  it("画面を離れても、ジョブは止めない。見に行くのをやめるだけ", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(job("j1", "running"));
    const { result: hook, unmount } = render();

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.getJob).toHaveBeenCalled());
    unmount();
    const calls = s.getJob.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(s.getJob.mock.calls.length).toBeLessThanOrEqual(calls + 1);
    expect(s.discard).not.toHaveBeenCalled();
  });

  it("開き直したら、走っているジョブを画面に戻し、終わったら結果を積む", async () => {
    const s = stubApi();
    const finish = deferred<InterpretationJob>();
    s.list.mockResolvedValue([job("j1", "running")]);
    s.getJob.mockReturnValue(finish.promise);
    const { result: hook } = render([annotation("a1", "issue")], { api });

    await waitFor(() => expect(hook.current.states.a1?.running).toBe(true));
    finish.resolve(done("j1", "戻ってきた"));
    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(1));

    expect(hook.current.states.a1?.running).toBe(false);
    expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("戻ってきた");
    expect(hook.current.states.a1?.runs[0]?.granularity).toBe("issue");
    expect(s.interpret).not.toHaveBeenCalled();
  });

  it("使えない構成では、開いてもジョブを引かない", async () => {
    const s = stubApi();
    render([annotation("a1", "")], { enabled: false });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(s.list).not.toHaveBeenCalled();
  });

  it("ジョブの一覧が引けなくても、解釈は始められる", async () => {
    const s = stubApi();
    s.list.mockRejectedValue(new ApiError(503, "llm_not_configured", "x"));
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(done("j1", "一つ目"));
    const { result: hook } = render();

    await act(() => hook.current.interpret("a1"));

    expect(hook.current.states.a1?.runs).toHaveLength(1);
  });

  it("作ったものを、その解釈に結びつける。解釈の無い注釈には何もしない", async () => {
    const s = stubApi();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockResolvedValue(done("j1", "一つ目"));
    const { result: hook } = render();
    await act(() => hook.current.interpret("a1"));
    const runId = hook.current.states.a1?.runs[0]?.id ?? -1;
    const items: SyncItem[] = [
      {
        itemId: "I_1",
        kind: "issue",
        title: "t",
        body: "",
        localId: "l1",
        action: "created",
        confirmed: true,
      },
    ];

    const created = { runId: 7, createdAt: "2026-01-01T00:00:00Z", items };

    act(() => hook.current.recordCreated("a1", runId, created));
    act(() => hook.current.recordCreated("a2", 1, created));

    expect(hook.current.states.a1?.runs[0]?.created).toEqual([created]);
    expect(hook.current.states).not.toHaveProperty("a2");
    // 作成した結果は開き直しても戻さないので、サーバーのジョブも捨てる（ADR 0148）。
    expect(s.discard.mock.calls).toEqual([["b1", "j1"]]);
  });

  it("見る解釈の選び直しは画面の中だけで、API を呼ばない", async () => {
    const s = stubApi();
    s.interpret
      .mockResolvedValueOnce(job("j1", "running"))
      .mockResolvedValueOnce(job("j2", "running"));
    s.getJob.mockImplementation((_b, id) =>
      Promise.resolve(done(id, id === "j1" ? "一つ目" : "二つ目")),
    );
    const { result: hook } = render();
    await act(() => hook.current.interpret("a1"));
    await act(() => hook.current.interpret("a1"));
    const older = hook.current.states.a1?.runs.find((r) => r.result.summary === "一つ目");
    const calls = s.getJob.mock.calls.length;

    act(() => hook.current.select("a1", older?.id ?? -1));

    expect(hook.current.states.a1?.selectedId).toBe(older?.id);
    expect(s.interpret).toHaveBeenCalledTimes(2);
    expect(s.getJob.mock.calls.length).toBe(calls);
  });
});

// 保存のあと、入力が変わっていない注釈の解釈は残す（ADR 0123、#510）。文字側は
// 取り直した一覧の `interpretationInput`、画像は保存の直後に書き出した画像で比べる。
describe("保存のあとに残す", () => {
  const other: AnnotationImage = { mediaType: "image/png", data: "BBBB" };

  /** 保存のあとの一覧。`changed` に挙げた注釈は文字側の入力が変わっている。 */
  const listedAfterSave = (ids: string[], changed: string[] = []) =>
    ids.map((id) => ({
      ...annotation(id, ""),
      interpretationInput: changed.includes(id) ? `changed-${id}` : `input-${id}`,
    }));

  /** 2 つの注釈を解釈し終えた状態から始める。どちらも同じ画像を送っている。 */
  async function interpretedTwo() {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    s.interpret.mockImplementation((_board, annotationId) =>
      Promise.resolve(
        job(`j-${annotationId}`, "running", {
          annotationId,
          interpretationInput: `input-${annotationId}`,
          imageDigest: digest,
        }),
      ),
    );
    s.getJob.mockImplementation((_board, jobId) =>
      Promise.resolve(done(jobId, `${jobId} の結果`)),
    );
    const rendered = render([annotation("a1", ""), annotation("a2", "")], { api });
    await act(() => rendered.result.current.interpret("a1"));
    await act(() => rendered.result.current.interpret("a2"));
    s.discard.mockClear();
    return { s, hook: rendered.result };
  }

  it("入力が変わっていなければ、結果を残す", async () => {
    const { hook } = await interpretedTwo();
    const before = hook.current.states;

    const images = await hook.current.captureImages();
    let intact!: ReadonlySet<string>;
    act(() => {
      intact = hook.current.keepUnchanged(listedAfterSave(["a1", "a2"]), images);
    });

    expect(hook.current.states).toEqual(before);
    expect([...intact].sort()).toEqual(["a1", "a2"]);
  });

  it("文字側の入力が変わった注釈の結果だけを捨てる", async () => {
    const { hook } = await interpretedTwo();

    const images = await hook.current.captureImages();
    let intact!: ReadonlySet<string>;
    act(() => {
      intact = hook.current.keepUnchanged(listedAfterSave(["a1", "a2"], ["a2"]), images);
    });

    expect(hook.current.states.a1?.runs.map((r) => r.result.summary)).toEqual([
      "j-a1 の結果",
    ]);
    expect(hook.current.states.a2).toBeUndefined();
    expect([...intact]).toEqual(["a1"]);
  });

  it("画像が変わった注釈の結果だけを捨てる", async () => {
    const { hook } = await interpretedTwo();
    vi.mocked(exportAnnotationImage).mockImplementation((_api, id) =>
      Promise.resolve(id === "a2" ? other : image),
    );

    const images = await hook.current.captureImages();
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1", "a2"]), images);
    });

    expect(hook.current.states.a1?.runs).toHaveLength(1);
    expect(hook.current.states.a2).toBeUndefined();
  });

  it("画像を書き出せなかった注釈は、同じと読まずに捨てる", async () => {
    const { hook } = await interpretedTwo();
    vi.mocked(exportAnnotationImage).mockImplementation((_api, id) =>
      id === "a2" ? Promise.reject(new Error("canvas")) : Promise.resolve(image),
    );

    const images = await hook.current.captureImages();
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1", "a2"]), images);
    });

    expect(hook.current.states.a1?.runs).toHaveLength(1);
    expect(hook.current.states.a2).toBeUndefined();
  });

  it("保存で消えた注釈の結果は捨てる", async () => {
    const { hook } = await interpretedTwo();

    const images = await hook.current.captureImages();
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1"]), images);
    });

    expect(hook.current.states.a1?.runs).toHaveLength(1);
    expect(hook.current.states.a2).toBeUndefined();
  });

  // 書き出しは呼んだその場でキャンバスを読む。比べる画像を書き出したのは保存した
  // シーンなので、保存のあとに描き足しても比べる相手は変わらない。
  //
  // **書き出しは待たずに全部始める。** 1 つ目を待ってから 2 つ目を書き出すと、
  // 待つあいだの描き足しを 2 つ目が写す。切れると: 1 つ目が終わる前に 2 つ目が
  // 呼ばれない。
  it("書き出す画像は、呼んだ時点の画像を比べる", async () => {
    const { hook } = await interpretedTwo();
    const first = deferred<AnnotationImage>();
    vi.mocked(exportAnnotationImage)
      .mockClear()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce(image);

    const capturing = hook.current.captureImages();
    // 1 つ目の書き出しがまだ終わっていないうちに、2 つ目も呼ばれている。
    expect(exportAnnotationImage).toHaveBeenCalledTimes(2);

    first.resolve(image);
    await expect(capturing).resolves.toEqual(
      new Map([
        ["a1", await imageDigest(image)],
        ["a2", await imageDigest(image)],
      ]),
    );
  });

  it("同じ入力を読んで走っているジョブは止めず、結果を受け取る", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    const finish = deferred<InterpretationJob>();
    s.interpret.mockResolvedValue(job("j1", "running", { imageDigest: digest }));
    s.getJob.mockReturnValue(finish.promise);
    const { result: hook } = render([annotation("a1", "")], { api });

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));

    const images = await hook.current.captureImages();
    let intact!: ReadonlySet<string>;
    act(() => {
      intact = hook.current.keepUnchanged(listedAfterSave(["a1"]), images);
    });
    expect(s.discard).not.toHaveBeenCalled();
    expect(hook.current.states.a1?.running).toBe(true);
    expect([...intact]).toEqual(["a1"]);

    finish.resolve(done("j1", "保存のあとに届いた"));
    await waitFor(() =>
      expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("保存のあとに届いた"),
    );
  });

  it("変わる前の入力を読んで走っているジョブは止め、届いた結果も積まない", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    const finish = deferred<InterpretationJob>();
    s.interpret.mockResolvedValue(job("j1", "running"));
    s.getJob.mockReturnValue(finish.promise);
    const { result: hook } = render([annotation("a1", "")], { api });

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));

    const images = await hook.current.captureImages();
    let intact!: ReadonlySet<string>;
    act(() => {
      intact = hook.current.keepUnchanged(listedAfterSave(["a1"], ["a1"]), images);
    });
    expect(s.discard).toHaveBeenCalledWith("b1", "j1");
    expect(hook.current.states.a1).toBeUndefined();
    expect(intact.size).toBe(0);

    await act(async () => {
      finish.resolve(done("j1", "変わる前の絵の結果"));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(hook.current.states.a1).toBeUndefined();
  });

  // 読んだ画像はジョブが名乗るので、開き直して戻したジョブも比べられる（ADR 0148）。
  // 切れると: 変えていない絵の、払って走っている絵解きを保存が止める。
  it("開き直して戻したジョブも、画像が同じなら止めない", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    s.list.mockResolvedValue([job("j1", "running", { imageDigest: digest })]);
    s.getJob.mockReturnValue(new Promise(() => undefined));
    const { result: hook } = render([annotation("a1", "")], { api });
    await waitFor(() => expect(hook.current.states.a1?.running).toBe(true));

    const images = await hook.current.captureImages();
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1"]), images);
    });

    expect(s.discard).not.toHaveBeenCalled();
    expect(hook.current.states.a1?.running).toBe(true);
  });

  // 保存が済んでから比べ終えるまでのあいだにも、解釈は始められる（保存の前に
  // 押した「絵解く」が、保存のあとの一覧を受け取って始める、`useEkidoki`）。その
  // 解釈は保存のあとのシーンを読んでいるので、比べ終えたときに捨てない（#545）。
  //
  // 切れると: 押した絵解きの結果が届かず、何も出ないまま消える。
  it("保存が済んでから比べ終えるまでに始めた解釈は、捨てずに結果を受け取る", async () => {
    const { s, hook } = await interpretedTwo();
    act(() => {
      hook.current.noteSaved();
    });
    const images = hook.current.captureImages();

    const starting = deferred<InterpretationJob>();
    s.interpret.mockReturnValue(starting.promise);
    let running!: Promise<void>;
    act(() => {
      running = hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.interpret).toHaveBeenCalledTimes(3));

    // a1 は文字側が変わった。印の前からの結果は捨て、印のあとに始めたものは残す。
    const captured = await images;
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1", "a2"], ["a1"]), captured);
    });
    expect(hook.current.states.a1?.running).toBe(true);
    expect(hook.current.states.a1?.runs).toHaveLength(0);
    expect(hook.current.states.a2?.runs).toHaveLength(1);

    await act(async () => {
      starting.resolve(job("j-new", "running", { interpretationInput: "changed-a1" }));
      await running;
    });
    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(1));
    expect(hook.current.states.a1?.runs[0]?.result.summary).toBe("j-new の結果");
  });

  // 印の前に始めたジョブの結果が印のあとに届き、そのあとで同じ注釈の解釈を
  // 始めることがある。その結果は保存の前の入力を読んでいるので、比べる（#545）。
  //
  // 切れると（届いた時点で境界を引くと）: 変わる前の絵の結果が、比べられずに残る。
  it("印の前に始め、印のあとに届いた結果は、印のあとに解釈を始めても比べる", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    const finish = deferred<InterpretationJob>();
    s.interpret.mockResolvedValueOnce(job("j1", "running"));
    s.getJob.mockReturnValueOnce(finish.promise);
    const { result: hook } = render([annotation("a1", "")], { api });

    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(hook.current.states.a1?.jobId).toBe("j1"));

    act(() => {
      hook.current.noteSaved();
    });
    const images = hook.current.captureImages();
    await act(async () => {
      finish.resolve(done("j1", "変わる前の絵の結果"));
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(hook.current.states.a1?.runs).toHaveLength(1);

    const starting = deferred<InterpretationJob>();
    s.interpret.mockReturnValueOnce(starting.promise);
    act(() => {
      void hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.interpret).toHaveBeenCalledTimes(2));

    const captured = await images;
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1"], ["a1"]), captured);
    });
    // 文字側が変わったので、印の前に始めた結果は捨てる。印のあとに始めたものは残す。
    expect(hook.current.states.a1?.runs).toHaveLength(0);
    expect(hook.current.states.a1?.running).toBe(true);
  });

  it("始めている途中に保存を挟んだら、何を読むか分からないので止める", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    const starting = deferred<InterpretationJob>();
    s.interpret.mockReturnValue(starting.promise);
    const { result: hook } = render([annotation("a1", "")], { api });

    let running!: Promise<void>;
    act(() => {
      running = hook.current.interpret("a1");
    });
    await waitFor(() => expect(s.interpret).toHaveBeenCalled());

    const images = await hook.current.captureImages();
    act(() => {
      hook.current.keepUnchanged(listedAfterSave(["a1"]), images);
    });
    expect(hook.current.states.a1).toBeUndefined();

    await act(async () => {
      starting.resolve(job("j1", "running"));
      await running;
    });
    expect(hook.current.states.a1).toBeUndefined();
    expect(s.discard).toHaveBeenCalledWith("b1", "j1");
  });
});

// 開き直したとき、サーバーに残っている結果を戻す（ADR 0148、#611）。
describe("開き直して戻す", () => {
  const at = (n: number) => `2026-12-24T09:0${n}:00Z`;

  /** サーバーに `jobs` が残っているボードを開く。取得は一覧と同じジョブを返す。 */
  function reopen(
    jobs: InterpretationJob[],
    annotations = [annotation("a1", "epic"), annotation("a2", "")],
  ) {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    s.list.mockResolvedValue(jobs.map((j) => ({ ...j, result: undefined })));
    s.getJob.mockImplementation((_board, id) => {
      const found = jobs.find((j) => j.id === id);
      return found
        ? Promise.resolve(found)
        : Promise.reject(new ApiError(404, "not_found", "not found"));
    });
    return { s, ...render(annotations, { api }) };
  }

  const kept = (id: string, n: number, rest: Partial<InterpretationJob> = {}) =>
    job(id, "succeeded", {
      result: result(`${id} の結果`),
      startedAt: at(n),
      imageDigest: digest,
      ...rest,
    });

  it("1 つの絵の結果を全部、新しい順に戻す。時刻はサーバーのもので、ジョブは捨てない", async () => {
    const jobs = [1, 2, 3, 4, 5].map((n) => kept(`j${n}`, n));
    const { s, result: hook } = reopen([
      ...jobs,
      kept("k1", 6, { annotationId: "a2", interpretationInput: "input-a2" }),
    ]);

    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(5));
    await waitFor(() => expect(hook.current.states.a2?.runs).toHaveLength(1));

    const state = hook.current.states.a1;
    expect(state?.runs.map((r) => r.jobId)).toEqual(["j5", "j4", "j3", "j2", "j1"]);
    expect(state?.runs.map((r) => r.at)).toEqual([5, 4, 3, 2, 1].map(at));
    expect(state?.runs.map((r) => r.granularity)).toEqual(Array(5).fill("epic"));
    expect(state?.runs.every((r) => !r.mayDiffer)).toBe(true);
    expect(state?.selectedId).toBe(state?.runs[0]?.id);
    expect(new Set(state?.runs.map((r) => r.id)).size).toBe(5);
    expect(state?.running).toBe(false);
    expect(s.discard).not.toHaveBeenCalled();
  });

  // 使えない結果を戻すと、作成が必ず 409 になるか、変わる前の絵の解釈を読ませる。
  it("いまの絵に使えない結果は戻さず、サーバーからも捨てない", async () => {
    const { s, result: hook } = reopen([
      kept("j1", 1, { outdated: true }),
      kept("j2", 2),
    ]);

    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(1));
    expect(hook.current.states.a1?.runs[0]?.jobId).toBe("j2");
    expect(s.getJob).not.toHaveBeenCalledWith("b1", "j1");
    expect(s.discard).not.toHaveBeenCalled();
  });

  it("一覧のあとで使えなくなったと分かった結果も戻さない", async () => {
    const { s, result: hook } = reopen([kept("j1", 1), kept("j2", 2)]);
    s.getJob.mockImplementation((_board, id) =>
      Promise.resolve(kept(id, 1, { outdated: id === "j1" })),
    );

    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(1));
    expect(hook.current.states.a1?.runs[0]?.jobId).toBe("j2");
  });

  it("画像だけが一致しない結果は、違うかもしれないと印を付けて戻す", async () => {
    const { result: hook } = reopen([
      kept("j1", 1, { imageDigest: "ほかの画像" }),
      kept("j2", 2, { imageDigest: undefined }),
      kept("j3", 3),
    ]);

    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(3));
    expect(hook.current.states.a1?.runs.map((r) => [r.jobId, r.mayDiffer])).toEqual([
      ["j3", undefined],
      ["j2", true],
      ["j1", true],
    ]);
  });

  it("いまの画像を書き出せなければ、違うかもしれないと印を付けて戻す", async () => {
    const opened = reopen([kept("j1", 1)]);
    vi.mocked(exportAnnotationImage).mockRejectedValue(new Error("canvas"));

    await waitFor(() => expect(opened.result.current.states.a1?.runs).toHaveLength(1));
    expect(opened.result.current.states.a1?.runs[0]?.mayDiffer).toBe(true);
  });

  // 戻した結果も、保存のあとは手元で絵解いた結果と同じに扱う。
  it("変えていない絵の戻した結果は保存を越えて残り、変えた絵のものはジョブごと捨てる", async () => {
    const { s, result: hook } = reopen([
      kept("j1", 1),
      kept("k1", 2, { annotationId: "a2", interpretationInput: "input-a2" }),
    ]);
    await waitFor(() => expect(Object.keys(hook.current.states)).toHaveLength(2));

    act(() => hook.current.noteSaved());
    const images = await hook.current.captureImages();
    act(() => {
      hook.current.keepUnchanged(
        [
          annotation("a1", ""),
          { ...annotation("a2", ""), interpretationInput: "changed" },
        ],
        images,
      );
    });

    expect(hook.current.states.a1?.runs.map((r) => r.jobId)).toEqual(["j1"]);
    expect(hook.current.states.a2).toBeUndefined();
    expect(s.discard.mock.calls).toEqual([["b1", "k1"]]);
  });

  // 受け取っているあいだに保存が挟まると、保存の前の答えは古い。比べている最中に
  // 戻すと、比べる画像がまだ無いので、変えていない絵の結果まで捨てられる。
  it("受け取るあいだに保存が挟まったら、比べ終えてから読み直して戻す", async () => {
    const { s, result: hook } = reopen([kept("j1", 1)]);
    const first = deferred<InterpretationJob>();
    s.getJob.mockReturnValueOnce(first.promise);
    await waitFor(() => expect(s.getJob).toHaveBeenCalledTimes(1));

    act(() => hook.current.noteSaved());
    await act(async () => {
      first.resolve(kept("j1", 1));
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(hook.current.states.a1).toBeUndefined();

    act(() => {
      hook.current.keepUnchanged([annotation("a1", "")], new Map());
    });
    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(1));
    expect(s.discard).not.toHaveBeenCalled();
  });

  it("引くのを待つあいだに始めた絵解きは、止めずに結果を受け取る", async () => {
    const { s, result: hook } = reopen([kept("j1", 1)]);
    const listed = deferred<InterpretationJob[]>();
    s.list.mockReset().mockReturnValue(listed.promise);
    const { result: again } = render([annotation("a1", "")], { api });
    s.interpret.mockResolvedValue(job("j2", "running", { imageDigest: digest }));
    const finish = deferred<InterpretationJob>();
    s.getJob.mockImplementation((_board, id) =>
      id === "j2" ? finish.promise : Promise.resolve(kept(id, 1)),
    );
    let pressed!: Promise<void>;
    act(() => {
      pressed = again.current.interpret("a1");
    });
    await waitFor(() => expect(again.current.states.a1?.jobId).toBe("j2"));

    listed.resolve([kept("j1", 1), job("j2", "running")]);
    await waitFor(() => expect(again.current.states.a1?.runs).toHaveLength(1));
    expect(again.current.states.a1?.running).toBe(true);
    finish.resolve(kept("j2", 2));
    await act(() => pressed);

    expect(again.current.states.a1?.runs.map((r) => r.jobId)).toEqual(["j2", "j1"]);
    expect(hook.current).toBeDefined();
  });

  // 黙って消すと、待っていた絵解きが結果も失敗も無く終わったように見える。
  it("戻した走っている絵解きが、終わったときには使えなくなっていたら、そう言う", async () => {
    const finish = deferred<InterpretationJob>();
    const { s, result: hook } = reopen([job("j1", "running")]);
    s.getJob.mockReturnValue(finish.promise);
    await waitFor(() => expect(hook.current.states.a1?.running).toBe(true));

    finish.resolve(kept("j1", 1, { outdated: true }));
    await waitFor(() => expect(hook.current.states.a1?.running).toBe(false));

    expect(hook.current.states.a1?.runs).toEqual([]);
    expect(hook.current.states.a1?.failure?.message).toMatch(/結果は使えません/);
  });

  it("失敗したジョブは、最後のものなら理由を出し、あとに結果があれば黙って捨てる", async () => {
    const failed = (id: string, annotationId: string) =>
      job(id, "failed", {
        annotationId,
        error: { code: "llm_unavailable", error: "401" },
      });
    const { s, result: hook } = reopen([
      failed("j1", "a1"),
      kept("j2", 2),
      kept("k1", 3, { annotationId: "a2", interpretationInput: "input-a2" }),
      failed("k2", "a2"),
    ]);

    await waitFor(() => expect(s.discard).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(hook.current.states.a1?.runs).toHaveLength(1));
    await waitFor(() => expect(hook.current.states.a2?.runs).toHaveLength(1));
    expect(hook.current.states.a1?.failure).toBeUndefined();
    expect(hook.current.states.a2?.failure?.message).toMatch(/^絵解きできませんでした/);
    expect(s.discard.mock.calls.map(([, id]) => id).sort()).toEqual(["j1", "k2"]);
  });

  // 結果が在ると分かっているのに黙ると、もう一度払って絵解き直す。
  it("受け取れなかった結果があれば、受け取れたものを戻したうえでそう言う。消えていたものは言わない", async () => {
    const { s, result: hook } = reopen([
      kept("j1", 1),
      kept("j2", 2),
      kept("k1", 3, { annotationId: "a2", interpretationInput: "input-a2" }),
    ]);
    s.getJob.mockImplementation((_board, id) => {
      if (id === "j1") return Promise.reject(new ApiError(403, "forbidden_project", "x"));
      if (id === "k1") return Promise.reject(new ApiError(404, "not_found", "x"));
      return Promise.resolve(kept(id, 2));
    });

    await waitFor(() => expect(hook.current.states.a1?.failure).toBeDefined());
    expect(hook.current.states.a1?.failure?.message).toMatch(
      /^絵解いた結果を読み込めませんでした/,
    );
    expect(hook.current.states.a1?.runs.map((r) => r.jobId)).toEqual(["j2"]);
    expect(hook.current.states.a2).toBeUndefined();
  });

  it("キャンバスの用意ができるまで引かず、できたら 1 回だけ引く", async () => {
    vi.mocked(exportAnnotationImage).mockResolvedValue(image);
    const s = stubApi();
    const rendered = renderHook(
      (props: { api: ExcalidrawImperativeAPI | null }) =>
        useInterpretations({
          api: props.api,
          boardId: "b1",
          annotations: [],
          enabled: true,
          pollIntervalMs: poll,
        }),
      { initialProps: { api: null as ExcalidrawImperativeAPI | null } },
    );
    expect(s.list).not.toHaveBeenCalled();

    rendered.rerender({ api });
    rendered.rerender({ api });
    await waitFor(() => expect(s.list).toHaveBeenCalledTimes(1));
  });
});
