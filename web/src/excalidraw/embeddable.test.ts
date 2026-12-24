import { describe, expect, it } from "vitest";

import { validateEmbeddable } from "./embeddable";

describe("validateEmbeddable", () => {
  it.each([
    "https://gist.github.com/octocat/1",
    "https://www.reddit.com/r/a/comments/b/c/",
    "https://twitter.com/a/status/1",
    "https://x.com/a/status/1",
  ])("外のスクリプトで組み立てるものは断る: %s", (link) => {
    expect(validateEmbeddable(link)).toBe(false);
  });

  // 既定の一覧に任せる。true を返すと、一覧に無いホストまで埋め込める。
  it.each([
    "https://www.youtube.com/watch?v=abc",
    "https://evil.example/x.com",
    "https://notx.com/a/status/1",
    "ただの文字",
  ])("残りは Excalidraw の既定に任せる: %s", (link) => {
    expect(validateEmbeddable(link)).toBeUndefined();
  });
});
