import { describe, expect, it } from "vitest";

import { ERROR_MESSAGES } from "../api/errorMessage";
import type { Capabilities } from "../api/types";
import { unavailableReason } from "./capability";

const all: Capabilities = {
  interpretation: true,
  creation: true,
  mcpConnections: true,
};

describe("unavailableReason", () => {
  it("使える機能には理由を出さない", () => {
    expect(unavailableReason(all, "interpretation")).toBeNull();
  });

  // 押した後に 503 で返る理由と、押す前に出す文言を別に持たない（ADR 0030）。
  it("使えない機能は、503 と同じ文言を返す", () => {
    expect(unavailableReason({ ...all, interpretation: false }, "interpretation")).toBe(
      ERROR_MESSAGES.llm_not_configured,
    );
    expect(unavailableReason({ ...all, creation: false }, "creation")).toBe(
      ERROR_MESSAGES.github_not_configured,
    );
    expect(unavailableReason({ ...all, mcpConnections: false }, "mcpConnections")).toBe(
      ERROR_MESSAGES.mcp_connections_not_configured,
    );
  });

  // **設定するものが違えば違う文言。** 畳むと「何を設定すればよいか」を
  // 言えない。
  it("設定するものが違えば違う文言を出す", () => {
    const none: Capabilities = {
      interpretation: false,
      creation: false,
      mcpConnections: false,
    };
    const messages = (["interpretation", "creation", "mcpConnections"] as const).map(
      (f) => unavailableReason(none, f),
    );

    expect(new Set(messages).size).toBe(messages.length);
  });

  // まだ引けていない状態を「使えない」に倒すと、確かめていないことを確かめた
  // ように見せることになる（中核思想 3）。押させておけば 503 が理由を返す。
  it("まだ確かめていないうちは止めない", () => {
    expect(unavailableReason(null, "interpretation")).toBeNull();
    expect(unavailableReason(null, "creation")).toBeNull();
    expect(unavailableReason(null, "mcpConnections")).toBeNull();
  });
});
