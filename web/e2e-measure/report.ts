import { readFileSync } from "node:fs";

import type { InterpretationResult } from "../src/api/types";

/**
 * `scripts/measure-llm.sh` が控えた結果（1 行 1 回の JSON）を Markdown の表にする。
 *
 * **金額にはしない。** 単価は外の世界の値で、ここに持つと差し替えるたびに古くなる
 * （ADR 0031 と同じ理由）。出すのはトークン数・回数・待ち時間まで。
 *
 * 使い方: bun e2e-measure/report.ts <results.jsonl>
 */
type Row = {
  label: string;
  board: string;
  repeat: number;
  status: string;
  errorCode: string;
  elapsedMs: number;
  imageBytes: number;
  attempts?: number;
  inputTokens?: number;
  outputTokens?: number;
  /** 使用量の行を読めなかったときの理由。読めたら空（`measure.spec.ts`）。 */
  usageError?: string;
  result: InterpretationResult | null;
};

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * 値のある回だけでならす。使用量を読めなかった回を 0 として混ぜると、平均が
 * 実際より小さく出る。1 回も無ければ「?」。
 */
function meanOf(values: (number | undefined)[], digits: number): string {
  const own = values.filter((v): v is number => v !== undefined);
  if (own.length === 0) return "?";
  return (own.reduce((a, b) => a + b, 0) / own.length).toFixed(digits);
}

const path = process.argv[2];
if (path === undefined)
  throw new Error("使い方: bun e2e-measure/report.ts <results.jsonl>");
const rows = readFileSync(path, "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as Row);

const out: string[] = [];
const labels = [...new Set(rows.map((r) => r.label))];
const boards = [...new Set(rows.map((r) => r.board))];

out.push("## 組ごと（1 回あたり。4 枚をならしたもの）", "");
out.push(
  "| 組 | 回数 | 成功 | 待ち時間の中央値 | 呼んだ回数の平均 | 入力の平均 | 出力の平均 |",
);
out.push("| --- | --- | --- | --- | --- | --- | --- |");
for (const label of labels) {
  const own = rows.filter((r) => r.label === label);
  const ok = own.filter((r) => r.status === "succeeded");
  out.push(
    `| ${label} | ${own.length} | ${ok.length} | ${(median(own.map((r) => r.elapsedMs)) / 1000).toFixed(1)} 秒 | ` +
      `${meanOf(
        own.map((r) => r.attempts),
        2,
      )} | ` +
      `${meanOf(
        own.map((r) => r.inputTokens),
        0,
      )} | ` +
      `${meanOf(
        own.map((r) => r.outputTokens),
        0,
      )} |`,
  );
}

out.push("", "## 1 回ずつ", "");
for (const board of boards) {
  out.push(`### ${board}`, "");
  for (const r of rows.filter((x) => x.board === board)) {
    const head =
      `- **${r.label}** #${r.repeat}: ${r.status}` +
      (r.errorCode === "" ? "" : `（${r.errorCode}）`) +
      `、${(r.elapsedMs / 1000).toFixed(1)} 秒、${r.attempts ?? "?"} 回、` +
      `入力 ${r.inputTokens ?? "?"} / 出力 ${r.outputTokens ?? "?"}、画像 ${r.imageBytes} バイト` +
      (r.usageError ? `（使用量を読めなかった: ${r.usageError}）` : "");
    out.push(head);
    if (r.result === null) continue;
    out.push(`  - 要約: ${r.result.summary}`);
    for (const item of r.result.items) {
      const parent = item.parentLocalId == null ? "" : ` ← ${item.parentLocalId}`;
      out.push(`  - ${item.kind} ${item.localId}${parent}: ${item.title}`);
    }
  }
  out.push("");
}

console.log(out.join("\n"));
