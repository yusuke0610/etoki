import { expect, test, type Page } from "@playwright/test";

import {
  annotationCard,
  annotationDetail,
  drawInsideShownFrame,
  interpret,
  openAnnotationDetail,
  openBoardWithMock,
  saveScene,
  waitForBoard,
} from "./helpers/board";
import {
  ANNOTATION_IDS,
  baseMock,
  BOARD_NAME,
  changeInterpretationInput,
  drawElsewhere,
} from "./helpers/fixtures";

/**
 * 開き直しても、絵解いた結果が残る（ADR 0147、#611）。
 *
 * 比べる画像はキャンバスから書き出すので、単体テストでは本物を通せない
 * （`web/e2e/CLAUDE.md`「E2E テスト」）。**ここで見るのは、再読込したあとの本物の
 * 書き出しが、絵解いたときと同じ要約になること。** モックは送られた画像から実物と
 * 同じ計算で要約を作る。
 *
 * 切れると: キャンバスが載る前に比べるか、書き出しが読み込みごとに変わるなら、変えて
 * いない絵に「違うかもしれません」が出て、次の保存で捨てられる。
 */

const FIRST_TITLE = "1 件目のタイトル";
const MAY_DIFFER = /読んだときの絵が、いまの絵と違うかもしれません/;
const HAS_RESULT = "絵解いた結果があります。";

async function reload(page: Page): Promise<void> {
  await page.reload();
  await waitForBoard(page, BOARD_NAME);
}

test.describe("開き直して戻す結果", () => {
  test("再読込しても結果が残り、保存を挟んでも変えていない絵のものは残る", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());
    const card = annotationCard(page, "ログイン");
    await expect(page.getByText(HAS_RESULT)).toHaveCount(0);
    await interpret(annotationCard(page, "ログイン"));
    await expect(
      annotationDetail(page, "ログイン").getByLabel(FIRST_TITLE),
    ).toBeVisible();

    await reload(page);

    // 開かなくても、残っていることが分かる。ほかの絵には出さない。
    await expect(card.getByText(HAS_RESULT)).toBeVisible();
    await expect(page.getByText(HAS_RESULT)).toHaveCount(1);
    let detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByLabel(FIRST_TITLE)).toBeVisible();
    await expect(detail.getByText(MAY_DIFFER)).toHaveCount(0);
    await detail.getByRole("button", { name: "閉じる" }).click();

    // 戻した結果も、保存のあとに比べて残す。もう片方の絵に描き足し、そちらの結果が
    // 捨てられたのを見届けてから開き直す。見届けないと、比べ終える前に開き直しても
    // 通る。
    await interpret(annotationCard(page, "セッション管理"));
    const session = annotationDetail(page, "セッション管理");
    await expect(session.getByLabel(FIRST_TITLE)).toBeVisible();
    await session.getByRole("button", { name: "キャンバスで見る" }).click();
    await expect(session).toBeHidden();
    await drawInsideShownFrame(page);
    await saveScene(page);
    await expect.poll(() => mock.jobDiscards).toEqual(["job-2"]);
    await reload(page);

    detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByLabel(FIRST_TITLE)).toBeVisible();
    await expect(detail.getByText(MAY_DIFFER)).toHaveCount(0);
    await expect(page.getByText(HAS_RESULT)).toHaveCount(1);
    expect(mock.interpretRequests).toHaveLength(2);
    expect(mock.jobDiscards).toEqual(["job-2"]);
  });

  test("絵の中の文字が変わっていた結果は戻さない", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await interpret(annotationCard(page, "ログイン"));
    await expect(
      annotationDetail(page, "ログイン").getByLabel(FIRST_TITLE),
    ).toBeVisible();
    await annotationDetail(page, "ログイン")
      .getByRole("button", { name: "閉じる" })
      .click();
    await interpret(annotationCard(page, "セッション管理"));
    await expect(
      annotationDetail(page, "セッション管理").getByLabel(FIRST_TITLE),
    ).toBeVisible();

    // 別のタブで片方の絵を直して保存した、に当たる。
    changeInterpretationInput(mock, ANNOTATION_IDS.changed);
    await reload(page);

    // 戻るほうが出てから見る。先に見ると、まだ引いていないだけでも通る。
    await expect(page.getByText(HAS_RESULT)).toHaveCount(1);
    const session = await openAnnotationDetail(page, "セッション管理");
    await expect(
      session.getByRole("button", { name: "絵解く", exact: true }),
    ).toBeVisible();
    await expect(session.getByLabel(FIRST_TITLE)).toHaveCount(0);
  });

  // 文字は同じで、線だけが変わった。結果は捨てずに出し、違うかもしれないと言う。
  test("画像だけが変わっていた結果は、違うかもしれないと言って戻す", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await interpret(annotationCard(page, "ログイン"));
    await expect(
      annotationDetail(page, "ログイン").getByLabel(FIRST_TITLE),
    ).toBeVisible();

    drawElsewhere(mock, ANNOTATION_IDS.uncreated);
    await reload(page);

    const detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByText(MAY_DIFFER)).toBeVisible();
    await expect(detail.getByLabel(FIRST_TITLE)).toBeVisible();
    expect(mock.jobDiscards).toHaveLength(0);
  });

  test("GitHub に作成した結果は、開き直しても戻さない", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await interpret(annotationCard(page, "ログイン"));
    const detail = annotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect.poll(() => mock.createRequests.length).toBe(1);
    await expect.poll(() => mock.jobDiscards.length).toBe(1);
    await expect(page.getByText(HAS_RESULT)).toHaveCount(0);

    const listed = page.waitForResponse((r) =>
      new URL(r.url()).pathname.endsWith("/interpretation-jobs"),
    );
    await reload(page);
    expect(await (await listed).json()).toEqual([]);

    const reopened = await openAnnotationDetail(page, "ログイン");
    await expect(
      reopened.getByRole("button", { name: "絵解く", exact: true }),
    ).toBeVisible();
  });
});
