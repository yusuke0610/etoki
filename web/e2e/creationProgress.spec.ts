import { expect, test } from "@playwright/test";

import { holdCreation } from "./helpers/api";
import {
  annotationCard,
  annotationDetail,
  interpret,
  openBoardWithMock,
} from "./helpers/board";
import { baseMock } from "./helpers/fixtures";

/**
 * 作成を待つあいだに、何件めまで書いたかが読めること（ADR 0150、#613）。
 *
 * 取り消せない操作なので、進んでいるのか止まったのかが分からないと、閉じたり
 * 再読込したりする動機になる。
 */
test("作成を待つあいだ、書いた件数が進む", async ({ page }) => {
  const mock = baseMock();
  await openBoardWithMock(page, mock);
  let release = () => {};
  await holdCreation(page, new Promise<void>((resolve) => (release = resolve)));

  const detail = annotationDetail(page, "ログイン");
  await interpret(annotationCard(page, "ログイン"));
  await detail.getByRole("button", { name: "GitHub に作成する" }).click();

  // 読めるまでは件数だけ。取り消せないことの文は、押したあとには出さない。
  const button = detail.getByRole("button", { name: "作成中…" });
  await expect(button).toHaveAccessibleDescription(
    "3 件を GitHub に 1 件ずつ書いています。タブを閉じるか再読込すると、途中で止まります。",
  );

  mock.creationProgress = { status: 200, body: { running: true, done: 1, total: 3 } };
  await expect(button).toHaveAccessibleDescription(
    "3 件のうち 1 件を GitHub に書きました。タブを閉じるか再読込すると、途中で止まります。",
  );

  release();
  await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
});
