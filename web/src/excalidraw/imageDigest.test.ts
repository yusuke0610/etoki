import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import type { AnnotationImage } from "../api/types";
import { imageDigest } from "./image";

/**
 * 判定対象は Go と共有する。
 *
 * **internal/usecase/interpretation_jobs_test.go が同じファイルを読む。** 動かすなら
 * 両方を直す。読み方は `annotationRule.test.ts` と同じ（web/ の外にあるので fs で読む）。
 */
const rulePath = resolve(process.cwd(), "../testdata/image-digest.json");

type RuleCase = AnnotationImage & { name: string; digest: string };

const rule = JSON.parse(readFileSync(rulePath, "utf8")) as { cases: RuleCase[] };

/**
 * 画像の要約を共有のテストデータで固定する。
 *
 * **回帰止め。切れると何が起きるか。** 計算は TypeScript（ここ）と Go
 * （`usecase.imageDigest`）の 2 箇所にある。片方だけ変えると、変えていない絵の結果
 * まで「違う」と読み、保存のたびに捨てる（ADR 0148）。
 */
describe("imageDigest（Go と共有する計算）", () => {
  it("テストデータが読めている", () => {
    expect(rule.cases.length).toBeGreaterThan(0);
  });

  it.each(rule.cases)("$name", async ({ mediaType, data, digest }) => {
    expect(await imageDigest({ mediaType, data })).toBe(digest);
  });
});
