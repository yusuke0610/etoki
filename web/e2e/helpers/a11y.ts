import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page } from "@playwright/test";

/**
 * アクセシビリティを守るための道具（ADR 0039）。
 *
 * **2 つ入っている。混ぜない。**
 *
 * - `expectBlockedReason` は etoki 固有の判断（押せない理由を本文として出す）を
 *   見る。既製のルールでは検知できないので、こちらを手で書く。
 * - `expectNoAxeViolations` は形の規約のうち、静的解析では見えないもの
 *   （実際に描いた色のコントラスト、指す先の実在）を見る。
 */

/**
 * 押せないボタンの理由が、本文として読めることを確かめる。
 *
 * **`disabled` なボタンはフォーカスも当たらない。** 理由を `title` に置くと、
 * ホバーできない利用者と読み上げには届かない。etoki は理由を本文として出し、
 * ボタンから `aria-describedby` で指す形に揃えてある（`BoardPage` と
 * `web/src/board/` の注釈パネルの各ファイルに、理由つきのコメントで残っている）。
 * **操作どうしの排他で出る理由だけは `web/src/board/exclusion.ts` の表**
 * （ADR 0060）。
 *
 * **回帰止め。切れると何が起きるか。** 理由を `title` に移す、`aria-describedby`
 * を落とす、指す先の `id` を注釈ごとに分け忘れる、理由の要素を出さないまま
 * ボタンだけ止める。どれも画面は「押せないボタンがある」ままなので、
 * **見た目では壊れたことが分からない。**
 */
export async function expectBlockedReason(
  button: Locator,
  reason: string | RegExp,
): Promise<void> {
  await expect(button).toBeDisabled();

  const described = await button.getAttribute("aria-describedby");
  expect(described, "押せないボタンが理由を指していない").not.toBeNull();

  const page = button.page();
  const ids = (described ?? "").split(/\s+/).filter((id) => id !== "");
  expect(ids.length, "aria-describedby が空").toBeGreaterThan(0);

  let text = "";
  for (const id of ids) {
    // 属性セレクタで引く。id には注釈の element ID が入るので、CSS の
    // 識別子として安全とは限らない。
    const target = page.locator(`[id="${id}"]`);
    // **1 つに定まること。** 一覧に複数の注釈が並ぶので、id を注釈ごとに
    // 分け忘れると 2 つ以上になり、読み上げはどれを読むか決められない。
    await expect(
      target,
      `aria-describedby の指す先 #${id} が 1 つに定まらない`,
    ).toHaveCount(1);
    // 出ていなければ理由は届かない。押せないボタンには焦点も当たらないので、
    // 「フォーカスすれば読める」では出口にならない。
    await expect(target, `#${id} が画面に出ていない`).toBeVisible();
    text += `${await target.innerText()}\n`;
  }

  if (typeof reason === "string") expect(text).toContain(reason);
  else expect(text).toMatch(reason);
}

/**
 * Excalidraw の拡張点に載せた、etoki が書いた部品（ADR 0065）。
 *
 * 右上の島（`renderTopRightUI`）、下の帯（`Footer`）、メニューの中の etoki の
 * 項目と押せない理由の文。**部品を拡張点に足したら、ここにも足す。** 足さないと
 * `.excalidraw` の除外に巻き込まれて、検査されないまま残る。
 */
const ETOKI_INSIDE_CANVAS = [
  ".excalidraw .board-status",
  ".excalidraw .board-context",
  ".excalidraw .etoki-menu-item",
  ".excalidraw .menu-note",
  // メニューの入口そのものは Excalidraw が描くが、名前は etoki が付けている
  // （`useMenuTriggerName`、#299）。付け損ねたら `button-name` で落ちる。
  '.excalidraw [data-testid="main-menu-trigger"]',
];

/**
 * 既定では無効でも、etoki が守ると決めた規則。
 *
 * **`label-content-name-mismatch`（WCAG 2.5.3、Level A）。** 見えている文字が
 * 名前に含まれていること。音声で操作する利用者は、見えている文字を読み上げて
 * 押す。axe-core 4.13 までは実験扱いで既定では無効だったので、名前を見出しだけに
 * 絞ったカードが検査されないまま通っていた（#311）。版によって既定が変わっても
 * 検査が抜けないよう、ここで明示する。
 */
const ENABLED = ["label-content-name-mismatch"];

/**
 * etoki が書いた DOM に axe を掛け、違反が無いことを確かめる。
 *
 * **`.excalidraw` は外す。** ライブラリ自身の DOM に出る指摘は etoki には
 * 直せない。外さないと、直せない指摘が出続ける検査になり、やがて誰も見なく
 * なる（ADR 0039）。掛けた時点で出ていたメニューの入口の `button-name` は、
 * etoki が名前を付けて戻した（#299）。
 *
 * **ただし etoki が拡張点に載せた部品は戻す**（`ETOKI_INSIDE_CANVAS`）。axe は
 * 包含と除外が重なると深いほうを採るので、除外の中の包含で戻せる。戻さないと、
 * 部品を拡張点へ移しただけで検査が静かに減る（ADR 0065）。
 *
 * **戻した部品の色のコントラストは、axe では判定できない。** Excalidraw の層に
 * 重なっているので、axe は背景色を決められず「判定不能」（`incomplete`）に回す。
 * 違反として落ちないので、読めない色にしても通る。**効いているのは構造の検査
 * だけ**（名前の無いボタン、`aria-describedby` の指す先）。色は使っている
 * トークンの側で守る。同じトークンは、axe が背景を決められる画面（ログインの
 * 主ボタン、一覧）で検査されている。
 *
 * jsx-a11y と重ならない。あちらは JSX の属性しか見ないので、**実際に描いた
 * 色のコントラストと、`aria-describedby` の指す先が実在するかは見えない。**
 *
 * **動いている最中には掛けない**（`settleAnimations`）。
 */
export async function expectNoAxeViolations(page: Page): Promise<void> {
  await settleAnimations(page);

  // 包含を 1 つでも指定すると、既定の「文書全体」が外れる。`body` から始める。
  let builder = new AxeBuilder({ page })
    .include("body")
    .exclude(".excalidraw")
    .options({ rules: Object.fromEntries(ENABLED.map((id) => [id, { enabled: true }])) });
  for (const selector of ETOKI_INSIDE_CANVAS) builder = builder.include(selector);
  const results = await builder.analyze();

  // id と対象の要素まで出す。件数だけでは、落ちたときにどこを直すのか分からない。
  const found = results.violations.map(
    (v) => `${v.id} (${v.impact}): ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
  );

  expect(found).toEqual([]);
}

/**
 * 動いているアニメーションが終わるまで待つ。
 *
 * **axe は、その瞬間に描かれている色を測る。** 通知のフェード（ADR 0058）の途中では、
 * 出そろえば読める色でもコントラスト不足になる。Playwright の `toBeVisible` や
 * `toContainText` は `opacity` を見ないので、文字を待っただけでは途中に当たる。
 *
 * 終わらないもの（繰り返しと、止めてあるもの）は待たない。待つとテストの
 * 時間切れになる。途中で要素が消えると `finished` は失敗で返るが、消えたものは
 * 測られないので先へ進む。
 */
async function settleAnimations(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const finite = document
      .getAnimations()
      .filter(
        (a) =>
          a.playState === "running" && a.effect?.getComputedTiming().endTime !== Infinity,
      );
    await Promise.allSettled(finite.map((a) => a.finished));
  });
}
