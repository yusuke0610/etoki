import { appendFile, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { expect, test, type Request, type Response } from "@playwright/test";

import type { InterpretationJob } from "../src/api/types";
import {
  annotationCard,
  importBoardFile,
  interpret,
  newBoardDialog,
  saveScene,
  waitForBoard,
} from "../e2e/helpers/board";
import { MEASURE_BOARDS } from "./boards";

/**
 * 本物の LLM に絵解きさせ、質・待ち時間・使った量を控える（#505）。
 *
 * **テストではない。** 落ちるのは測れなかったとき（画面が動かない、ログが
 * 読めない）だけで、LLM の答えの良し悪しでは落とさない。良し悪しは控えた結果を
 * 人が読んで決める。起動から集計までは `scripts/measure-llm.sh` が受け持ち、
 * ここは 1 つの構成（モデルと effort）で 4 枚を 1 回ずつ絵解く。
 *
 * 画面を通すのは、**画像を画面が書き出すから**（ADR 0018）。API を直に叩くと、
 * 解釈に渡る画像が実際の使い方と違うものになる。
 */

/** スクリプトが渡すもの。 */
const LOG = process.env.MEASURE_LOG;
const OUT = process.env.MEASURE_OUT;
const LABEL = process.env.MEASURE_LABEL ?? "";

/**
 * 1 回の解釈を待つ上限。etoki のジョブの上限（既定で解釈 16 分、ADR 0104）より
 * 長く取り、etoki の側で切れたことを結果として控える。
 */
const WAIT_MS = 20 * 60_000;

/** etoki が解釈 1 回ぶんの使用量を残す 1 行（`internal/usecase/llmcall.go`）。 */
type Usage = { attempts: number; inputTokens: number; outputTokens: number; ok: boolean };

function readUsage(log: string, annotationId: string): Usage | undefined {
  const line = log
    .split("\n")
    .filter(
      (l) =>
        l.includes('msg="interpretation llm usage"') &&
        l.includes(`annotationId=${annotationId} `),
    )
    .at(-1);
  if (line === undefined) return undefined;
  const num = (key: string) => Number(new RegExp(`\\b${key}=(\\d+)`).exec(line)?.[1]);
  return {
    attempts: num("attempts"),
    inputTokens: num("inputTokens"),
    outputTokens: num("outputTokens"),
    ok: /\bok=true\b/.test(line),
  };
}

// serial にしない。ボードは互いに独立で、serial だと 1 枚が測れなかっただけで
// 残りが飛ばされ、その組の比べる材料が欠ける。順に走らせるのは設定の
// `workers: 1` が受け持つ。

for (const board of MEASURE_BOARDS) {
  test(board.name, async ({ page }, testInfo) => {
    test.setTimeout(WAIT_MS + 120_000);
    if (LOG === undefined || OUT === undefined) {
      throw new Error(
        "MEASURE_LOG と MEASURE_OUT が要る（scripts/measure-llm.sh から回す）",
      );
    }

    let started:
      { at: number; annotationId: string; image: Buffer | undefined } | undefined;
    let finished: { at: number; job: InterpretationJob } | undefined;
    page.on("request", (request: Request) => {
      const m = /^\/api\/boards\/[^/]+\/annotations\/([^/]+)\/interpret$/.exec(
        new URL(request.url()).pathname,
      );
      if (request.method() !== "POST" || m === null) return;
      const body = request.postDataJSON() as { image?: { data: string } } | null;
      started = {
        at: Date.now(),
        annotationId: decodeURIComponent(m[1]!),
        image:
          body?.image === undefined ? undefined : Buffer.from(body.image.data, "base64"),
      };
    });
    page.on("response", async (response: Response) => {
      if (!/\/interpretation-jobs\/[^/]+$/.test(new URL(response.url()).pathname)) return;
      if (response.request().method() !== "GET" || !response.ok()) return;
      const job = (await response.json()) as InterpretationJob;
      if (job.status !== "running" && finished === undefined) {
        finished = { at: Date.now(), job };
      }
    });

    // 作成先を選ばずに作る。GitHub を組み立てない構成で立てる（ADR 0090）ので、
    // ダイアログの「作成」からそのままボードが開く（`startNewBoard` の「次へ」は
    // 作成先を選ぶ構成のもの）。
    const name = `${board.name} ${LABEL} #${testInfo.repeatEachIndex}`;
    await page.goto("/");
    const dialog = await newBoardDialog(page);
    await dialog.getByLabel("ボード名").fill(name);
    await dialog.getByRole("button", { name: "作成", exact: true }).click();
    await waitForBoard(page, name);
    await importBoardFile(page, board.file);
    await saveScene(page);

    await interpret(annotationCard(page, board.annotation));
    await expect
      .poll(() => finished, { timeout: WAIT_MS, intervals: [1_000] })
      .toBeDefined();
    if (started === undefined || finished === undefined)
      throw new Error("解釈が始まっていない");

    // 使用量の行は、ジョブが終わる直前に書かれる。画面が終わりを読んだ時点で
    // まだ出ていないことがあるので、少し待つ。
    // **読めなくても、終わったジョブの結果は控えてから落とす。** 先に落とすと、
    // 課金して得た答えと待ち時間ごと消え、集計にも欠けたことが出ない。
    let usage: Usage | undefined;
    let usageError: string | undefined;
    try {
      await expect
        .poll(
          async () =>
            (usage = readUsage(await readFile(LOG, "utf8"), started!.annotationId)),
          { timeout: 10_000 },
        )
        .toBeDefined();
    } catch (e) {
      usageError = (e instanceof Error ? e.message : String(e)).split("\n")[0];
    }

    // LLM に渡った画像を 1 枚ずつ控える。どの組でも同じボードなので、上書きしてよい。
    if (started.image !== undefined) {
      await writeFile(join(dirname(OUT), `${board.name}.png`), started.image);
    }

    const { job } = finished;
    const row = {
      label: LABEL,
      board: board.name,
      kind: board.kind ?? "",
      granularity: board.granularity,
      repeat: testInfo.repeatEachIndex,
      status: job.status,
      errorCode: job.error?.code ?? "",
      // 押してから画面が終わりを読むまで。画面は 1.5 秒ごとに見にいくので、
      // そのぶんだけ実際より長い（`JOB_POLL_INTERVAL_MS`）。
      elapsedMs: finished.at - started.at,
      imageBytes: started.image?.length ?? 0,
      ...usage,
      usageError: usageError ?? "",
      result: job.result ?? null,
      error: job.error ?? null,
    };
    await appendFile(OUT, `${JSON.stringify(row)}\n`);
    if (usageError !== undefined) {
      throw new Error(`使用量の行を読めなかった（結果は控えた）: ${usageError}`);
    }
  });
}
