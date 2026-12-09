import { describe, expect, it } from "vitest";

import { type DiffLine, diffLines } from "./lineDiff";

const same = (text: string): DiffLine => ({ kind: "same", text });
const removed = (text: string): DiffLine => ({ kind: "removed", text });
const added = (text: string): DiffLine => ({ kind: "added", text });

describe("diffLines", () => {
  it("同じなら全部 same", () => {
    expect(diffLines("a\nb", "a\nb")).toEqual([same("a"), same("b")]);
  });

  it("消えた行と入った行を、残った行の間に並べる", () => {
    expect(diffLines("a\nb\nc\nd", "a\nB\nc\nd\ne")).toEqual([
      same("a"),
      removed("b"),
      added("B"),
      same("c"),
      same("d"),
      added("e"),
    ]);
  });

  // 前後の同じ行を除いたあとの中ほども突き合わせる。全部入れ替えに見せると、
  // 残る行まで消えるように読める。
  it("中ほどに残る行も same にする", () => {
    expect(diffLines("x\na\nkeep\nb\ny", "x\nA\nkeep\nB\ny")).toEqual([
      same("x"),
      removed("a"),
      added("A"),
      same("keep"),
      removed("b"),
      added("B"),
      same("y"),
    ]);
  });

  // GitHub の画面で直すと改行が CRLF になる。中身が同じ行を違うと見せない。
  it("改行コードは揃える", () => {
    expect(diffLines("a\r\nb", "a\nb")).toEqual([same("a"), same("b")]);
  });

  // 空白は人が足したもので、上書きすれば消える。揃えない。
  it("行末の空白は揃えない", () => {
    expect(diffLines("a ", "a")).toEqual([removed("a "), added("a")]);
  });

  it("空の本文は 0 行", () => {
    expect(diffLines("", "a")).toEqual([added("a")]);
    expect(diffLines("a", "")).toEqual([removed("a")]);
    expect(diffLines("", "")).toEqual([]);
  });

  // 本文の上限いっぱいに短い行が並んでも、画面を止めずに返す。消えるものと
  // 入るものは全部見える。
  it("突き合わせきれない大きさでも、全部の行を返す", () => {
    const before = Array.from({ length: 30_000 }, (_, i) => `b${i}`).join("\n");
    const after = Array.from({ length: 30_000 }, (_, i) => `a${i}`).join("\n");

    const started = performance.now();
    const lines = diffLines(before, after);
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(lines.filter((l) => l.kind === "removed")).toHaveLength(30_000);
    expect(lines.filter((l) => l.kind === "added")).toHaveLength(30_000);
  });
});
