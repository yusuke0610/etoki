import { expect, test, type Page } from "@playwright/test";

import { installApi, type ApiMock } from "./helpers/api";
import {
  chooseFromMenu,
  drawRectangle,
  openBoard,
  saveScene,
  waitForBoard,
} from "./helpers/board";
import { BOARD_ID, BOARD_NAME, baseMock } from "./helpers/fixtures";

type SavedElement = {
  id: string;
  type: string;
  isDeleted?: boolean;
  groupIds?: string[];
  customData?: Record<string, unknown>;
  backgroundColor?: string;
  containerId?: string | null;
  text?: string;
};

/** 保存して、送られたシーンの要素を返す。消した要素は数えない。 */
async function saveAndRead(page: Page, mock: ApiMock): Promise<SavedElement[]> {
  const before = mock.details[BOARD_ID]?.updatedAt;
  await saveScene(page);
  await expect.poll(() => mock.details[BOARD_ID]?.updatedAt).not.toBe(before);
  const scene = JSON.parse(mock.details[BOARD_ID]?.scene ?? "{}") as {
    elements: SavedElement[];
  };
  return scene.elements.filter((el) => !el.isDeleted);
}

async function placeTable(page: Page): Promise<void> {
  await chooseFromMenu(page, "表");
  await expect(page.getByText("未保存", { exact: true })).toBeVisible();
}

// 表は矩形 9 枚を group にまとめて置く（ADR 0069）。行・列として読ませる
// 実装は無いので、確かめるのは「置ける・まとまって動く・戻せる・残る」まで。
test.describe("表", () => {
  test("押すと矩形が 9 枚、1 つの group で置かれる", async ({ page }) => {
    const mock = await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await placeTable(page);
    const elements = await saveAndRead(page, mock);
    const cells = elements.filter((el) => el.type === "rectangle");

    expect(cells).toHaveLength(9);
    expect(new Set(cells.map((el) => el.groupIds?.join(","))).size).toBe(1);
    // 手で描いた矩形と区別しない。印も frame も付けない。
    expect(cells.some((el) => el.customData !== undefined)).toBe(false);
    expect(elements.filter((el) => el.type === "frame")).toHaveLength(3);
    // 地は塗らない。見えている範囲の中央にある付箋の文字を隠さない（#454）。
    expect(new Set(cells.map((el) => el.backgroundColor))).toEqual(
      new Set(["transparent"]),
    );
  });

  // 地を透明にしても、セルに文字を書けることは変わらない（#454）。Excalidraw は
  // 透明な矩形の中を押しても選ばないので、文字をセルに入れるのは中央付近の
  // ダブルクリック。人が既定のまま描いた矩形と同じ振る舞い。
  //
  // 切れると: セルの中央をダブルクリックしても、セルに属さない文字になる。表を
  // 動かしても文字が付いてこない。
  test("置いた表のセルの中央をダブルクリックすると、そのセルの文字になる", async ({
    page,
  }) => {
    const mock = await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await placeTable(page);
    // 表は見えている範囲の中央に置かれるので、真ん中のセルの中央はキャンバスの
    // 中央にある。1 回目で group の中に入り（セル 1 枚を選ぶ）、2 回目で書き始める。
    const canvas = await page.locator(".excalidraw canvas").first().boundingBox();
    if (!canvas) throw new Error("キャンバスが表示されていない");
    const center = { x: canvas.x + canvas.width / 2, y: canvas.y + canvas.height / 2 };
    await page.mouse.dblclick(center.x, center.y);
    await page.mouse.dblclick(center.x, center.y);
    await page.keyboard.type("セル");
    await page.keyboard.press("Escape");

    const elements = await saveAndRead(page, mock);
    const text = elements.find((el) => el.type === "text" && el.text === "セル");
    const cell = elements.find((el) => el.id === text?.containerId);
    expect(cell?.type).toBe("rectangle");
    expect(cell?.groupIds).toHaveLength(1);
  });

  // 置いた直後は group ごと選ばれている。9 枚とも消えるなら、そう選ばれている。
  test("置いた直後に消すと、9 枚とも消える", async ({ page }) => {
    const mock = await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await placeTable(page);
    // フォーカスは「表」ボタンに残っていて、Delete キーはキャンバスに届かない。
    // 選択に対する削除は Excalidraw 自身のボタンで行う。
    await page
      .locator(".excalidraw")
      .getByRole("button", { name: "削除", exact: true })
      .click();

    const elements = await saveAndRead(page, mock);
    expect(elements.filter((el) => el.type === "rectangle")).toHaveLength(0);
  });

  // 1 回の「元に戻す」で全部消える（#144）。9 回押さないと戻らないと、置き間違いを
  // 戻す手段にならない。描いた矩形は残る。
  test("元に戻すと、置いた表だけが 1 手で消える", async ({ page }) => {
    const mock = await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await drawRectangle(page);
    await placeTable(page);
    await page.getByRole("button", { name: "元に戻す" }).click();

    const elements = await saveAndRead(page, mock);
    expect(elements.filter((el) => el.type === "rectangle")).toHaveLength(1);
  });

  test("保存して開き直しても 9 枚残る", async ({ page }) => {
    const mock = await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await placeTable(page);
    await saveAndRead(page, mock);

    // リロードしても URL が開いていたボードを復元する（ADR 0059）。一覧からは
    // 開き直さない。
    await page.reload();
    await waitForBoard(page, BOARD_NAME);
    // 開き直して読めたことを、描き足して保存し直したシーンで確かめる。
    await drawRectangle(page);
    const elements = await saveAndRead(page, mock);
    expect(elements.filter((el) => el.type === "rectangle")).toHaveLength(10);
  });

  // 切れると: 矩形ツールを選んだまま「表」を押すと、ツールが矩形のまま残る。置いた
  // 直後のポインター操作が選択を外して新しい矩形を描き、表を動かせない。
  test("矩形ツールのまま置いても、選択ツールに切り替わる", async ({ page }) => {
    await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    // 矩形ツールはショートカットで選ぶ（`drawRectangle` と同じ。キャンバスに
    // フォーカスが無いと届かないので、先に何も無いところを押す）。
    const canvas = await page.locator(".excalidraw canvas").first().boundingBox();
    if (!canvas) throw new Error("キャンバスが表示されていない");
    await page.mouse.click(
      canvas.x + canvas.width * 0.5,
      canvas.y + canvas.height * 0.85,
    );
    await page.keyboard.press("r");
    await expect(page.getByTestId("toolbar-rectangle")).toBeChecked();

    await placeTable(page);

    await expect(page.getByTestId("toolbar-selection")).toBeChecked();
  });
});
