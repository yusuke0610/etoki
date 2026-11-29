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
});
