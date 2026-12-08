import { expect, test } from "@playwright/test";

import { chooseFromMenu, openBoardMenu, openBoardWithMock } from "./helpers/board";
import { baseMock } from "./helpers/fixtures";

/**
 * キャンバスのメニューの「キャンバス内を検索」（#454）。
 *
 * Excalidraw の既定の項目は ja-JP に訳が無く、"Find on canvas" のまま出ていた。
 * **名前だけを etoki が持ち、開く面はライブラリのものを使う。** 見るのは、名前が
 * 日本語であることと、押すとライブラリの検索の面が開いて打ち始められること。
 */
test.describe("キャンバス内を検索", () => {
  // 切れると: メニューに英語の項目が戻る。
  test("メニューの項目は日本語の名前で、英語の既定の項目は並ばない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    const menu = await openBoardMenu(page);

    const search = menu.getByRole("button", { name: "キャンバス内を検索", exact: true });
    await expect(search).toBeVisible();
    // ショートカットは見える文にせず、属性で伝える（BoardStatus の「保存」と同じ、#296）。
    await expect(search).toHaveAttribute("aria-keyshortcuts", "Control+F Meta+F");
    await expect(menu.getByText("Find on canvas")).toHaveCount(0);
  });

  // 切れると: 押してもメニューが閉じるだけで、何も開かない。開いても焦点が
  // 入らないと、押したあとにもう一度入力欄を押すことになる。
  test("押すと検索の面が開き、入力欄に焦点が入る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await chooseFromMenu(page, "キャンバス内を検索");

    await expect(page.locator(".excalidraw .layer-ui__search input")).toBeFocused();
  });

  // 切れると: 面を開いたままキャンバスを触ってから押すと、焦点がキャンバスに残り、
  // もう一度入力欄を押すことになる。ライブラリは同じ面を開き直しても焦点を入れない。
  // **面は固定して開いておく。** 固定しないと、メニューを開いた時点で面が閉じ、
  // 押すと開き直したライブラリが焦点を入れるので、直さなくても通る。固定できるのは
  // キャンバスが広いときだけなので、画面を広げる。
  test("開いたままもう一度押すと、入力欄に焦点が戻り、打った語が選ばれる", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 2400, height: 900 });
    await openBoardWithMock(page, baseMock());
    // 固定のボタンはライブラリのタブの見出しにしか無い。固定はサイドバーごとに
    // 効くので、ライブラリで固定してから検索のタブへ移る。
    await page.locator(".excalidraw .sidebar-trigger").click();
    await page.locator(".excalidraw .sidebar__dock").click();
    await chooseFromMenu(page, "キャンバス内を検索");
    const input = page.locator(".excalidraw .layer-ui__search input");
    await input.fill("ログイン");

    const canvas = page.locator(".excalidraw canvas").first();
    const box = await canvas.boundingBox();
    if (!box) throw new Error("キャンバスが表示されていない");
    await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.5);
    // 前提: 面は開いたままで、焦点が入力欄から外れている。ここが崩れると、焦点を
    // 入れ直さなくても通る。
    await expect(input).toBeVisible();
    await expect(input).not.toBeFocused();

    await chooseFromMenu(page, "キャンバス内を検索");

    await expect(input).toBeFocused();
    expect(
      await input.evaluate((el: HTMLInputElement) => [
        el.selectionStart,
        el.selectionEnd,
      ]),
    ).toEqual([0, "ログイン".length]);
  });
});
