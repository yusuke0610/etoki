import { describe, expect, it } from "vitest";

import { ApiError } from "../api/boards";
import { pollJob, type PolledJob } from "./jobPolling";

describe("pollJob", () => {
  // ジョブの失敗も、リクエストの失敗と同じ形で待ち時間を運ぶ（#443、ADR 0130）。
  // 解釈の失敗（llm_overloaded）はジョブ経由でしか画面に届かない。
  it("失敗したジョブの待ち時間を ApiError に載せる", async () => {
    const job: PolledJob<unknown> = {
      status: "failed",
      error: {
        code: "llm_overloaded",
        error: "messages api: 529",
        retryAfterSeconds: 30,
      },
    };

    const outcome = await pollJob(
      async () => job,
      () => true,
      0,
    );

    expect(outcome?.kind).toBe("failed");
    const error = outcome?.kind === "failed" ? outcome.error : undefined;
    expect(error).toBeInstanceOf(ApiError);
    expect(error?.code).toBe("llm_overloaded");
    expect(error?.retryAfterSeconds).toBe(30);
  });

  it("待ち時間が無ければ載せない", async () => {
    const job: PolledJob<unknown> = {
      status: "failed",
      error: { code: "llm_overloaded", error: "messages api: 529" },
    };

    const outcome = await pollJob(
      async () => job,
      () => true,
      0,
    );

    expect(
      outcome?.kind === "failed" ? outcome.error.retryAfterSeconds : "not failed",
    ).toBeUndefined();
  });
});
