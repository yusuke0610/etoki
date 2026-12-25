import { defineConfig, devices } from "@playwright/test";

/**
 * 本物の LLM に絵解きさせて測る手順の設定（#505）。`make measure-llm` だけが使う。
 *
 * **テストの設定ではない。** CI でも `make test-e2e` でも回さない。本物の LLM を
 * 呼んで課金され、結果の良し悪しは人が読んで決める。etoki の起動と集計は
 * `scripts/measure-llm.sh` が受け持ち、繋ぐ先は `MEASURE_URL` で受け取る。
 *
 * ブラウザは devShell（nixpkgs の `playwright-driver`）が提供する。
 */
const baseURL = process.env.MEASURE_URL;
if (baseURL === undefined) {
  throw new Error("MEASURE_URL が要る（scripts/measure-llm.sh から回す）");
}

export default defineConfig({
  testDir: "./e2e-measure",
  outputDir: "./e2e-output/measure/results",
  // 解釈は 1 つずつ走らせる（同時に走らせられるのは既定で 1 つ、ADR 0044）。
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  // 画面の操作は早く諦める。待つのは解釈の終わりだけで、それは spec が自分で待つ。
  use: { baseURL, screenshot: "only-on-failure", actionTimeout: 30_000 },
  expect: { timeout: 30_000 },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
