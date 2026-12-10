import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, boardsApi } from "../../api/boards";
import { useUnconfirmedResolution } from "./useUnconfirmedResolution";

/**
 * 届いたか分からない書き込みを、確かめた結果で解く（ADR 0126）。
 *
 * **守りたいのは 2 つ。** 記録できたら、取り直しが終わってから手元からも外す
 * こと（取り直しが失敗しても押すと 404 になる行を残さない）。同じ行の二重押しで
 * 2 回送らないこと。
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

afterEach(() => {
  vi.restoreAllMocks();
});

describe("useUnconfirmedResolution", () => {
  it("在った作成は URL を添えて送り、取り直しが終わるまで記録中のまま", async () => {
    const sent = deferred<void>();
    const api = vi.spyOn(boardsApi, "resolveUnconfirmed").mockReturnValue(sent.promise);
    const refreshed = deferred<null>();
    const refresh = vi.fn(() => refreshed.promise);
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh));

    let running!: Promise<void>;
    act(() => {
      running = result.current.resolve(
        "a1",
        7,
        "present",
        "https://github.com/users/o/projects/1?itemId=42",
      );
    });
    expect(api).toHaveBeenCalledWith("b1", "a1", 7, {
      resolution: "present",
      itemUrl: "https://github.com/users/o/projects/1?itemId=42",
    });
    expect(result.current.states[7]).toEqual({ status: "pending" });

    await act(async () => {
      sent.resolve();
      await Promise.resolve();
    });
    // 切れると: 取り直しの前に外し、在ったものが「GitHub にある」にも出ない隙間が
    // できる。
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(result.current.states[7]).toEqual({ status: "pending" });

    await act(async () => {
      refreshed.resolve(null);
      await running;
    });
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("無かったものは URL のキーを送らない", async () => {
    const api = vi.spyOn(boardsApi, "resolveUnconfirmed").mockResolvedValue();
    const refresh = vi.fn(() => Promise.resolve(null));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh));

    await act(() => result.current.resolve("a1", 7, "absent"));

    // 契約に無い値（undefined のキー）を混ぜない。
    expect(api.mock.calls[0]?.[3]).toStrictEqual({ resolution: "absent" });
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("取り直しが失敗しても、記録できた行は手元から外す", async () => {
    vi.spyOn(boardsApi, "resolveUnconfirmed").mockResolvedValue();
    const refresh = vi.fn(() => Promise.reject(new Error("boom")));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh));

    await act(async () => {
      await result.current.resolve("a1", 7, "absent").catch(() => {});
    });

    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("断られたら、その行に失敗を残して取り直さない。もう一度押せる", async () => {
    const api = vi
      .spyOn(boardsApi, "resolveUnconfirmed")
      .mockRejectedValueOnce(new ApiError(422, "item_not_in_project", "nope"))
      .mockResolvedValueOnce();
    const refresh = vi.fn(() => Promise.resolve(null));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh));

    await act(() => result.current.resolve("a1", 7, "present", "u"));

    const state = result.current.states[7];
    expect(state?.status).toBe("error");
    expect(state?.status === "error" && state.failure.message).toContain(
      "記録できませんでした",
    );
    expect(refresh).not.toHaveBeenCalled();

    // 切れると: 失敗で入口を閉じたままにし、URL を直しても押せない。
    await act(() => result.current.resolve("a1", 7, "present", "u2"));
    expect(api).toHaveBeenCalledTimes(2);
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("走っているあいだの同じ行の二重押しは送らない。別の行は送る", async () => {
    const sent = deferred<void>();
    const api = vi.spyOn(boardsApi, "resolveUnconfirmed").mockReturnValue(sent.promise);
    const refresh = vi.fn(() => Promise.resolve(null));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh));

    let first!: Promise<void>;
    let other!: Promise<void>;
    act(() => {
      first = result.current.resolve("a1", 7, "absent");
      void result.current.resolve("a1", 7, "absent");
      other = result.current.resolve("a1", 8, "absent");
    });

    expect(api.mock.calls.map((c) => c[2])).toEqual([7, 8]);

    await act(async () => {
      sent.resolve();
      await first;
      await other;
    });
  });
});
