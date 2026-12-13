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

// 引いてある実行の履歴を捨てる口。記録を解いたら古くなる。
const discard = vi.fn();

afterEach(() => {
  vi.restoreAllMocks();
  discard.mockClear();
});

describe("useUnconfirmedResolution", () => {
  it("在った作成は URL を添えて送り、取り直しが終わるまで記録中のまま", async () => {
    const sent = deferred<void>();
    const api = vi.spyOn(boardsApi, "resolveUnconfirmed").mockReturnValue(sent.promise);
    const refreshed = deferred<null>();
    const refresh = vi.fn(() => refreshed.promise);
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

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
    // 確定した件数が変わるので、引いてある履歴は捨てる。
    expect(discard).toHaveBeenCalledWith("a1");

    await act(async () => {
      refreshed.resolve(null);
      await running;
    });
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("無かったものは URL のキーを送らない", async () => {
    const api = vi.spyOn(boardsApi, "resolveUnconfirmed").mockResolvedValue();
    const refresh = vi.fn(() => Promise.resolve(null));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

    await act(() => result.current.resolve("a1", 7, "absent"));

    // 契約に無い値（undefined のキー）を混ぜない。
    expect(api.mock.calls[0]?.[3]).toStrictEqual({ resolution: "absent" });
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("取り直しが失敗しても、記録できた行は手元から外す", async () => {
    vi.spyOn(boardsApi, "resolveUnconfirmed").mockResolvedValue();
    const refresh = vi.fn(() => Promise.reject(new Error("boom")));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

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
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

    await act(() => result.current.resolve("a1", 7, "present", "u"));

    const state = result.current.states[7];
    expect(state?.status).toBe("error");
    const message = state?.status === "error" ? state.failure.message : "";
    // 何が起きたか・どうすればよいか・記録がどうなったかを全部言う。
    expect(message).toContain("記録できませんでした");
    expect(message).toContain("作成先の Project にその item が見つかりません");
    expect(message).toContain("draft issue の URL か確かめてください");
    expect(message).toContain("記録は変えていません");
    expect(refresh).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();

    // 切れると: 失敗で入口を閉じたままにし、URL を直しても押せない。
    await act(() => result.current.resolve("a1", 7, "present", "u2"));
    expect(api).toHaveBeenCalledTimes(2);
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  // 記録は届いていたかもしれない（応答を失った）か、もう解けている（404）。
  // 手元の一覧のままでは押し直しても 404 が続くので取り直す。
  it.each([
    ["応答を失った", new TypeError("Failed to fetch")],
    ["404 が返った", new ApiError(404, "not_found", "gone")],
  ])("%sら、失敗を残して一覧を取り直す", async (_, error) => {
    vi.spyOn(boardsApi, "resolveUnconfirmed").mockRejectedValueOnce(error);
    const refresh = vi.fn(() => Promise.resolve(null));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

    await act(() => result.current.resolve("a1", 7, "absent"));

    expect(result.current.states[7]?.status).toBe("error");
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledWith("a1");
  });

  it("取り直しも失敗したら、失敗を残したまま押し直せる", async () => {
    const api = vi
      .spyOn(boardsApi, "resolveUnconfirmed")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce();
    const refresh = vi
      .fn(() => Promise.resolve(null))
      .mockRejectedValueOnce(new Error("boom"));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

    await act(() => result.current.resolve("a1", 7, "absent"));
    expect(result.current.states[7]?.status).toBe("error");

    await act(() => result.current.resolve("a1", 7, "absent"));
    expect(api).toHaveBeenCalledTimes(2);
    expect(result.current.states[7]).toEqual({ status: "done" });
  });

  it("走っているあいだの同じ行の二重押しは送らない。別の行は送る", async () => {
    const sent = deferred<void>();
    const api = vi.spyOn(boardsApi, "resolveUnconfirmed").mockReturnValue(sent.promise);
    const refresh = vi.fn(() => Promise.resolve(null));
    const { result } = renderHook(() => useUnconfirmedResolution("b1", refresh, discard));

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
