import { describe, expect, it, vi } from "vitest";

import { sceneLoaded, type LoadingScene } from "./sceneLoaded";

/** 載せ終えたことを `finish` で知らせるキャンバス。 */
function loadingScene(isLoading: boolean) {
  let notify: (() => void) | undefined;
  const stop = vi.fn();
  const api = {
    getAppState: () => ({ isLoading }),
    onChange: vi.fn((callback: () => void) => {
      notify = callback;
      return stop;
    }),
  } as unknown as LoadingScene;
  return { api, stop, finish: () => notify?.() };
}

describe("sceneLoaded", () => {
  it("もう載っていれば待たない", async () => {
    const { api } = loadingScene(false);
    await sceneLoaded(api);
    expect(api.onChange).not.toHaveBeenCalled();
  });

  // 待たずに読むと、空のキャンバスを「絵が無い」と読み、戻した結果が全部
  // 「違うかもしれない」になる。
  it("載るまで待ち、載ったら聞くのをやめる", async () => {
    const { api, stop, finish } = loadingScene(true);
    let done = false;
    const waiting = sceneLoaded(api).then(() => {
      done = true;
    });
    await Promise.resolve();
    expect(done).toBe(false);

    finish();
    await waiting;
    expect(stop).toHaveBeenCalledTimes(1);
  });
});
