import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError, boardsApi, waitLimitMs } from "./boards";

/**
 * 失敗の応答を `ApiError` に読む（`request`）。
 *
 * **守りたいのは、契約の外から来た失敗の読み方**（ADR 0034 / 0120）。etoki の
 * 手前（載せた先の基盤やプロキシ）が返す応答は JSON とは限らず、`code` を持たない。
 * 413 を「内部エラー」と読むと、何を減らせばよいかが画面から読めない。
 */

/** 次の fetch を、渡した応答で返す。 */
function respond(status: number, body: string, contentType: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(body === "" ? null : body, {
          status,
          statusText: "Status Text",
          headers: { "Content-Type": contentType },
        }),
    ),
  );
}

/** 保存を叩いて、投げた `ApiError` を返す。**投げなければ落とす。** */
async function failureOf(): Promise<ApiError> {
  try {
    await boardsApi.saveScene("b1", "{}", {}, "v1");
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error("失敗しなかった");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("契約の外から来た失敗", () => {
  // 基盤の 413 は HTML で返る。**413 は「本文が大きすぎる」の 1 つの意味しか
  // 持たない**ので、ステータスで読む（ADR 0120）。
  it("JSON でない 413 は request_too_large と読み、本文を手掛かりに残す", async () => {
    respond(413, "<html><title>413 Request Entity Too Large</title></html>", "text/html");

    const e = await failureOf();

    expect(e.status).toBe(413);
    expect(e.code).toBe("request_too_large");
    expect(e.message).toBe("<html><title>413 Request Entity Too Large</title></html>");
  });

  // JSON でも契約の形とは限らない。`error` が文字列でなければ本文をそのまま残す。
  it("code の無い JSON の 413 も request_too_large と読む", async () => {
    const body = JSON.stringify({ error: { code: 413, message: "too large" } });
    respond(413, body, "application/json");

    const e = await failureOf();

    expect(e.code).toBe("request_too_large");
    expect(e.message).toBe(body);
  });

  it("本文の無い 413 も request_too_large と読み、ステータスの文を残す", async () => {
    respond(413, "", "text/plain");

    const e = await failureOf();

    expect(e.code).toBe("request_too_large");
    expect(e.message).toBe("Status Text");
  });

  // ステータスで読むのは 413 だけ。502 や 409 は原因が同居しうるので
  // （ADR 0034）、契約の外から来たものは internal に寄せる。
  it("JSON でない 413 以外は internal と読む", async () => {
    respond(502, "<html>Bad Gateway</html>", "text/html");

    const e = await failureOf();

    expect(e.status).toBe(502);
    expect(e.code).toBe("internal");
  });
});

describe("契約どおりの失敗", () => {
  // etoki 自身の 413 は code を持つ。ステータスで上書きすると、貼った画像を
  // 減らすという打ち手が言えなくなる。
  it("code を持つ 413 は、その code と本文のまま読む", async () => {
    respond(
      413,
      JSON.stringify({
        code: "scene_too_large",
        error: "etoki: board scene is too large",
      }),
      "application/json",
    );

    const e = await failureOf();

    expect(e.code).toBe("scene_too_large");
    expect(e.message).toBe("etoki: board scene is too large");
  });

  // 上流が待つ長さを名乗った失敗（#443、ADR 0130）。画面はこれで「N 秒ほど
  // 待ってから」と言う。
  it("retryAfterSeconds があれば待ち時間として読む", async () => {
    respond(
      502,
      JSON.stringify({
        code: "github_unavailable",
        error: "rate limited",
        retryAfterSeconds: 30,
      }),
      "application/json",
    );

    const e = await failureOf();

    expect(e.retryAfterSeconds).toBe(30);
  });

  // ここで見るのは数かどうかだけ。言える値か（1 以上の整数か）は文にする側が
  // 見る（errorMessage.test.ts）。
  it.each(["30", null, { seconds: 30 }])(
    "retryAfterSeconds が %j なら待ち時間として読まない",
    async (v) => {
      respond(
        502,
        JSON.stringify({ code: "github_unavailable", error: "x", retryAfterSeconds: v }),
        "application/json",
      );

      const e = await failureOf();

      expect(e.retryAfterSeconds).toBeUndefined();
    },
  );
});

describe("GitHub で直されていた 409（ADR 0125）", () => {
  const item = { itemId: "PVTI_b", title: "題", body: "直した本文", version: "v1" };

  it("直された項目のいまの内容を読む", async () => {
    respond(
      409,
      JSON.stringify({ code: "edited_on_github", error: "edited", editedItems: [item] }),
      "application/json",
    );
    const e = await failureOf();
    expect(e.code).toBe("edited_on_github");
    expect(e.editedItems).toEqual([item]);
  });

  // 1 件でも形が違えば全部捨てる。一部だけ拾うと、差分を見せる項目と止まった
  // 項目が食い違う。
  it("形の違う項目が混ざっていれば読まない", async () => {
    respond(
      409,
      JSON.stringify({
        code: "edited_on_github",
        error: "edited",
        editedItems: [item, { itemId: "PVTI_c", title: "題", body: 1, version: "v2" }],
      }),
      "application/json",
    );
    expect((await failureOf()).editedItems).toEqual([]);
  });

  it("載っていなければ空", async () => {
    respond(
      409,
      JSON.stringify({ code: "scene_conflict", error: "c" }),
      "application/json",
    );
    expect((await failureOf()).editedItems).toEqual([]);
    expect((await failureOf()).unavailableItems).toEqual([]);
  });
});

describe("draft issue でなくなっていた 409（#434）", () => {
  const converted = { itemId: "PVTI_a", reason: "converted" };
  const deleted = { itemId: "PVTI_b", reason: "deleted" };

  it("項目ごとの理由を読み、同じ本文の直された項目も読む", async () => {
    const edited = { itemId: "PVTI_c", title: "題", body: "直した本文", version: "v1" };
    respond(
      409,
      JSON.stringify({
        code: "draft_unavailable",
        error: "unavailable",
        unavailableItems: [converted, deleted],
        editedItems: [edited],
      }),
      "application/json",
    );
    const e = await failureOf();
    expect(e.code).toBe("draft_unavailable");
    expect(e.unavailableItems).toEqual([converted, deleted]);
    expect(e.editedItems).toEqual([edited]);
  });

  // 理由ごとに出口の案内を変えるので、知らない理由を推測で埋めない。
  it("知らない理由や形の違う項目が混ざっていれば読まない", async () => {
    for (const bad of [
      { itemId: "PVTI_c", reason: "archived" },
      { itemId: 1, reason: "deleted" },
    ]) {
      respond(
        409,
        JSON.stringify({
          code: "draft_unavailable",
          error: "unavailable",
          unavailableItems: [converted, bad],
        }),
        "application/json",
      );
      expect((await failureOf()).unavailableItems).toEqual([]);
    }
  });
});

// 期限が無いと、応答が返らない保存は「保存中…」のまま抜けられない（ADR 0146）。
describe("応答を待つ上限", () => {
  /** 応答しない fetch。中断されたら、渡された理由で落ちる（ブラウザと同じ）。 */
  function hang() {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_path: string, init?: RequestInit) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      ),
    );
  }

  /** 投げるまでの時間を測るため、落ちたかどうかを外から見えるようにする。 */
  function watch(promise: Promise<unknown>) {
    const seen: { error?: unknown } = {};
    promise.catch((e: unknown) => {
      seen.error = e;
    });
    return seen;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("保存は、上限を過ぎたら TimeoutError を投げる", async () => {
    vi.useFakeTimers();
    hang();
    const seen = watch(boardsApi.saveScene("b1", "{}", {}, "v1"));

    await vi.advanceTimersByTimeAsync(29_000);
    expect(seen.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seen.error).toMatchObject({ name: "TimeoutError" });
  });

  // 一律にすると、大きな画像を載せた保存が遅い回線では何度押しても通らない。
  it("送る量が多いほど長く待つ", async () => {
    vi.useFakeTimers();
    hang();
    const image = "x".repeat(4_000_000);
    const seen = watch(boardsApi.saveScene("b1", "{}", { f1: image }, "v1"));

    await vi.advanceTimersByTimeAsync(90_000);
    expect(seen.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(seen.error).toMatchObject({ name: "TimeoutError" });
  });

  // 文字数で数えると、日本語の多いシーンは 3 分の 1 の時間で諦める。
  it("量は文字数ではなくバイト数で数える", async () => {
    vi.useFakeTimers();
    hang();
    const seen = watch(boardsApi.saveScene("b1", "あ".repeat(2_000_000), {}, "v1"));

    await vi.advanceTimersByTimeAsync(120_000);
    expect(seen.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(seen.error).toMatchObject({ name: "TimeoutError" });
  });

  // サーバーは最大のシーンを 2 分で読み切れなければ切る（`etoki.go`）。画面が先に
  // 諦めると、受け取れる保存が通らない。
  it("最大のシーンは、サーバーが読むのを諦めるより長く待つ", () => {
    expect(waitLimitMs(8 * 1024 * 1024)).toBeGreaterThan(2 * 60 * 1000);
  });

  it("見込みを渡した読み直しにも、画像の量に応じた上限がかかる", async () => {
    vi.useFakeTimers();
    hang();
    const seen = watch(
      boardsApi.get("b1", { scene: "{}", files: { f1: "x".repeat(640_000) } }),
    );

    await vi.advanceTimersByTimeAsync(39_000);
    expect(seen.error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seen.error).toMatchObject({ name: "TimeoutError" });
  });

  // 保存と作成は、排他を握ったまま絵の状態の取り直しを待つ。返らないと、保存の
  // 応答を諦めても画面が止まったままになる。
  it("絵の状態の取り直しにも、上限がかかる", async () => {
    vi.useFakeTimers();
    hang();
    const seen = watch(boardsApi.annotations("b1"));

    await vi.advanceTimersByTimeAsync(31_000);
    expect(seen.error).toMatchObject({ name: "TimeoutError" });
  });

  // ヘッダだけ届いて本文が止まることもある。読み終えるまでを数える。
  it("本文が届き終わらないときも、上限を過ぎたら投げる", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_path: string, init?: RequestInit) => ({
        ok: true,
        status: 200,
        json: () =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
          }),
      })),
    );
    const seen = watch(boardsApi.saveScene("b1", "{}", {}, "v1"));

    await vi.advanceTimersByTimeAsync(31_000);
    expect(seen.error).toMatchObject({ name: "TimeoutError" });
  });
});
