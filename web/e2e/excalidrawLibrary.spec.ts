import { expect, test, type Page } from "@playwright/test";

import { chooseFromMenu, drawRectangle, openBoardWithMock } from "./helpers/board";
import { baseMock } from "./helpers/fixtures";

/**
 * Excalidraw のライブラリの入口が閉じていること（ADR 0149、#617）。
 *
 * 足した図形はメモリにしか残らず、再読込で黙って消える。どの入口もライブラリの UI で、
 * etoki は CSS で隠している。**版を上げると黙って戻る**ので、ここで見る。
 */

/** キャンバスにファイルを落とす。 */
async function dropFile(page: Page, name: string, content: string): Promise<void> {
  await page
    .locator(".excalidraw canvas")
    .last()
    .evaluate(
      (canvas, file) => {
        const data = new DataTransfer();
        data.items.add(new File([file.content], file.name));
        const at = canvas.getBoundingClientRect();
        canvas.dispatchEvent(
          new DragEvent("drop", {
            dataTransfer: data,
            bubbles: true,
            cancelable: true,
            clientX: at.x + 400,
            clientY: at.y + 300,
          }),
        );
      },
      { name, content },
    );
}

const RECTANGLE = {
  type: "rectangle",
  id: "dropped",
  x: 0,
  y: 0,
  width: 100,
  height: 60,
  angle: 0,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 2,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  frameId: null,
  roundness: null,
  seed: 1,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  boundElements: null,
  updated: 1,
  link: null,
  locked: false,
};

test.describe("Excalidraw のライブラリの入口", () => {
  for (const [name, size] of [
    ["広い画面", { width: 1280, height: 800 }],
    ["スマホの幅", { width: 390, height: 844 }],
  ] as const) {
    test(`${name}で、ライブラリを開くボタンが出ない`, async ({ page }) => {
      await page.setViewportSize(size);
      await openBoardWithMock(page, baseMock());

      const trigger = page.locator(".excalidraw .default-sidebar-trigger");
      // 対照。DOM にはある。無くなっていたら、隠し方のほうが要らなくなっている。
      await expect(trigger).toHaveCount(1);
      await expect(trigger).toBeHidden();
      // 見えないだけで Tab と読み上げに残っていないこと。
      await expect(page.getByRole("checkbox", { name: "ライブラリ" })).toHaveCount(0);
    });
  }

  test("検索の面から、ライブラリのタブへ移れない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await chooseFromMenu(page, "キャンバス内を検索");
    await expect(page.locator(".excalidraw .layer-ui__search input")).toBeVisible();

    // 検索のタブだけが見えている。
    await expect(
      page.locator(".excalidraw .sidebar-tab-trigger").filter({ visible: true }),
    ).toHaveCount(1);
  });

  test("右クリックのメニューに「ライブラリに追加」が出ない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);
    const box = await page.locator(".excalidraw canvas").first().boundingBox();
    if (!box) throw new Error("キャンバスが表示されていない");
    // 枠線の上。塗りの無い図形は、中を押しても選んだことにならない。
    await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.5, {
      button: "right",
    });

    const menu = page.locator(".excalidraw .context-menu");
    // 対照。図形のメニューが開いている。
    await expect(menu.getByTestId("sendBackward")).toBeVisible();
    await expect(menu.getByTestId("addToLibrary")).toHaveCount(1);
    await expect(menu.getByTestId("addToLibrary")).toBeHidden();
    // 項目だけ消すと、区切り線が 2 本並ぶ。
    const adjacent = await menu.evaluate((el) => {
      const shown = [...el.children].filter(
        (c) => getComputedStyle(c).display !== "none",
      );
      return shown.some((c, i) => c.tagName === "HR" && shown[i + 1]?.tagName === "HR");
    });
    expect(adjacent).toBe(false);
  });

  test("ライブラリのファイルを落としても取り込まず、止めたことが出る", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());

    await dropFile(
      page,
      "shapes.excalidrawlib",
      JSON.stringify({
        type: "excalidrawlib",
        version: 2,
        libraryItems: [
          { id: "item", status: "unpublished", created: 1, elements: [RECTANGLE] },
        ],
      }),
    );

    await expect(
      page.getByText("ライブラリのファイル（.excalidrawlib）は取り込めません"),
    ).toBeVisible();
    // 打ち手の句。無くても上の検査は通るので、別に見る。
    await expect(
      page.getByText(
        "図形を使うなら、excalidraw.com などで開いて、図形をコピーして貼り付けてください。",
      ),
    ).toBeVisible();
    await expect(page.locator(".excalidraw .library-menu")).toHaveCount(0);
  });

  // 止めすぎていないことの対照。ドロップを全部止めていても上の検査は通る。
  test("シーンのファイルは、いままでどおり落として開ける", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await dropFile(
      page,
      "board.excalidraw",
      JSON.stringify({ type: "excalidraw", version: 2, elements: [RECTANGLE] }),
    );

    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await expect(
      page.getByText("ライブラリのファイル（.excalidrawlib）は取り込めません"),
    ).toHaveCount(0);
  });
});
