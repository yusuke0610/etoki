import { expect, test, type Page } from "@playwright/test";

import {
  drawRectangle,
  openAnnotationDetail,
  openBoardWithMock,
  saveScene,
} from "./helpers/board";
import { baseMock } from "./helpers/fixtures";

/**
 * 描いている最中にログインが切れたとき、未保存の絵を残したままログインできること
 * （#615）。
 *
 * 下書きは手元に控えない（ADR 0021）ので、このタブで画面を離れると失う。
 */

const EXPIRED = {
  status: 401,
  body: { code: "login_required", error: "login required" },
} as const;

const loginLink = (page: Page) =>
  page.getByRole("alert").getByRole("link", { name: "別のタブでログイン" });

test.describe("ログインが切れたとき", () => {
  test("保存に失敗したら、別のタブでログインし、このタブで再試行できる", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await drawRectangle(page);
    mock.saveSceneError = EXPIRED;
    await saveScene(page);

    const notice = page.getByRole("alert");
    await expect(notice).toContainText("この画面を開いたまま、別のタブでログイン");

    const url = page.url();
    const opened = page.waitForEvent("popup");
    await loginLink(page).click();
    const login = await opened;
    await login.close();

    // このタブは動いていない。通知も「再試行」も残っている。
    expect(page.url()).toBe(url);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();

    // 別のタブでログインした。
    mock.saveSceneError = undefined;
    await notice.getByRole("button", { name: "再試行" }).click();
    await expect(page.getByText("未保存", { exact: true })).toHaveCount(0);
    await expect(notice).toHaveCount(0);
  });

  test("絵解きに失敗したときも、同じ口が出る", async ({ page }) => {
    const mock = baseMock();
    mock.interpret = EXPIRED;
    await openBoardWithMock(page, mock);
    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "絵解く" }).click();

    await expect(
      detail.getByRole("alert").getByRole("link", { name: "別のタブでログイン" }),
    ).toBeVisible();
  });
});
