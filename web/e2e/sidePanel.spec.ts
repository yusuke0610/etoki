import { expect, test } from "@playwright/test";

import { openBoardWithMock } from "./helpers/board";
import { BOARD_ID, baseMock } from "./helpers/fixtures";

/**
 * 右のパネル（`SidePanel`、ADR 0065）。並ぶタブは「絵解いた」（注釈）の 1 つ
 * （「etoki AI」は ADR 0137 で外した）。
 *
 * **守りたいのは「畳んでも中身が外れない」こと。** Excalidraw の `Sidebar` に
 * 載せなかった理由がそれで（閉じるとタブの中身ごと外れる）、畳んだパネルは
 * 描いたまま隠している。
 *
 * 下書きの手直しはタブではなく注釈の詳細に出る。消えないことはそちらで見る
 * （`annotationDetail.spec.ts`）。
 */
test.describe("右のパネル", () => {
  // WAI-ARIA の tabs の形。矢印で隣のタブへ移り、端から先は反対の端へ回る。
  // タブが 1 つなので、移っても同じタブに留まり、開いたまま。
  test("矢印キーを押しても、タブは選ばれたまま開いている", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const annotations = page.getByRole("tab", { name: "絵解いた", exact: true });
    await annotations.focus();
    await page.keyboard.press("ArrowRight");

    await expect(annotations).toBeFocused();
    await expect(annotations).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel", { name: "絵解いた" })).toBeVisible();
  });

  // 切れると: 「絵解いた」の先頭（「絵 0 件」の見出しと案内）はフォーカスできない
  // ので、タブから Tab キーを押すと中の「使い方を見る」まで飛び、キーボードだけの
  // 人は見出しと案内を読み飛ばす（WAI-ARIA の tabs パターンの推奨）。
  test("先頭がフォーカスできないパネルも、Tab キーでパネルへ移れる", async ({ page }) => {
    const mock = baseMock();
    mock.annotations = { [BOARD_ID]: [] };
    await openBoardWithMock(page, mock);

    const panel = page.getByRole("tabpanel", { name: "絵解いた", exact: true });
    await expect(panel).toBeVisible();

    await page.getByRole("tab", { name: "絵解いた", exact: true }).focus();
    // タブの列の右に「パネルを閉じる」がある（#202）。焦点の順は見た目の並びの
    // まま（タブ → 閉じる → 中身）にし、入れ替えない。
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "パネルを閉じる" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(panel).toBeFocused();
  });

  // 畳める（#202）。**畳んでも中身は外さない。** 枠を隠すだけにしてある。
  test("畳むと帯が残り、中身は隠れるだけで、開き直すとタブへ焦点が戻る", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());

    await page.getByRole("button", { name: "パネルを閉じる" }).click();
    await expect(page.getByRole("tablist", { name: "パネル" })).toBeHidden();
    const rail = page.getByRole("navigation", { name: "パネル" });
    await expect(rail).toBeVisible();
    // 隠れているが、DOM からは外れていない。
    await expect(page.locator("#side-panel")).toBeHidden();
    await expect(page.locator("#side-panel aside.panel")).toHaveCount(1);
    // 畳んだら焦点は帯の「いまのタブ」へ。押したボタンが消えるので、移さないと
    // body に落ちる。
    const opener = rail.getByRole("button", { name: /^絵解いた/ });
    await expect(opener).toBeFocused();

    await opener.click();
    await expect(rail).toBeHidden();
    await expect(page.getByRole("tab", { name: "絵解いた", exact: true })).toBeFocused();
  });

  // 畳んでいるあいだも状態を隠さない（ADR 0064）。添えるのは手を打つ必要が
  // あるものだけで、作成済みは出さない。**名前まで見る。** 縦書きの見た目の
  // 区切りでは、読み上げに件数の切れ目が伝わらない。
  test("畳んだ帯の「絵解いた」に、未作成と変更ありの件数が出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await page.getByRole("button", { name: "パネルを閉じる" }).click();

    const rail = page.getByRole("navigation", { name: "パネル" });
    await expect(
      rail.getByRole("button", {
        name: "絵解いた 未作成 1 件 変更あり 1 件",
        exact: true,
      }),
    ).toBeVisible();
    await expect(rail.getByText("作成済み")).toHaveCount(0);
  });

  // 開閉は端末ごとに覚え、ボードをまたいで同じにする。
  test("読み込み直しても畳んだまま", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await page.getByRole("button", { name: "パネルを閉じる" }).click();

    await page.reload();
    await expect(page.getByRole("navigation", { name: "パネル" })).toBeVisible();
    await expect(page.getByRole("tablist", { name: "パネル" })).toBeHidden();
  });

  // サイトデータを遮断した環境では、`localStorage` に触れただけで投げる。開閉は
  // 好みでしかないので、そのせいで画面を落とさず、開いた状態で始める。
  test("保存先が使えなくても、開いた状態で始まり畳める", async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(window, "localStorage", {
        get() {
          throw new Error("denied");
        },
      });
    });
    await openBoardWithMock(page, baseMock());

    await expect(page.getByRole("tablist", { name: "パネル" })).toBeVisible();
    await page.getByRole("button", { name: "パネルを閉じる" }).click();
    await expect(page.getByRole("navigation", { name: "パネル" })).toBeVisible();
  });
});
