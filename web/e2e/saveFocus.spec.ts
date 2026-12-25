import { expect, test, type Page } from "@playwright/test";

import { holdSave } from "./helpers/api";
import {
  drawRectangle,
  ekidokiButton,
  openAnnotationDetail,
  openBoardWithMock,
  saveButton,
} from "./helpers/board";
import { baseMock } from "./helpers/fixtures";

/**
 * 「保存」を押したあとも、続けて描ける（#616）。
 *
 * 押したボタンは消えて焦点が body に落ちる。描くショートカットはキャンバスの枠に
 * 焦点が無いと届かないので、保存するたびにキャンバスを押し直すことになっていた。
 * 焦点が落ちるかはブラウザの振る舞いで決まり、単体テストでは起こせない。
 */

/** 矩形のツールが選ばれているか。 */
const rectangleTool = (page: Page) => page.getByTestId("toolbar-rectangle");

test.describe("保存のあとの焦点", () => {
  test("「保存」を押したあと、キャンバスを押し直さずに描くショートカットが効く", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await drawRectangle(page);
    await expect(rectangleTool(page)).not.toBeChecked();

    await saveButton(page).click();
    await expect.poll(() => mock.saveRequests.length).toBe(1);
    await expect(saveButton(page)).toHaveCount(0);
    await expect(page.locator(".excalidraw-container")).toBeFocused();

    await page.keyboard.press("r");
    await expect(rectangleTool(page)).toBeChecked();
  });

  // 切れると: 保存を待つあいだに開いた詳細から焦点を奪い、Esc で閉じられなくなる。
  test("保存を待つあいだに詳細を開いたら、焦点は詳細に残る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    let release = () => {};
    await holdSave(
      page,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await drawRectangle(page);
    await saveButton(page).click();
    const detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail).toBeFocused();

    release();
    await expect(page.getByText("未保存", { exact: true })).toHaveCount(0);
    // 焦点を戻すのは、「未保存」が消えたあとに絵の状態を取り直してから。そこまで
    // 終わると「絵解き」が押せるようになる。待たないと、戻す前の焦点を見る。
    await expect(ekidokiButton(page)).toBeEnabled();
    await expect(detail).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(detail).toBeHidden();
  });
});
