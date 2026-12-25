import { expect, type Locator, type Page } from "@playwright/test";

import { installApi, type ApiMock } from "./api";
import { BOARD_NAME } from "./fixtures";

/**
 * キャンバスのメニューを開いて、その枠を返す（ADR 0065）。開いていれば開き直さない。
 *
 * **閉じたメニューの中身は DOM に無い。** 「出さない」を `toHaveCount(0)` で
 * 見るときも、先にここを通す。開かずに見ると、出していても常に通る。
 *
 * **入口は読み上げの名前で引く**（#299）。名前は Excalidraw ではなく etoki が
 * 付けている（`useMenuTriggerName`）。ライブラリを上げて付け損ねると、メニューを
 * 開く spec がまとめて落ちる。
 */
export async function openBoardMenu(page: Page): Promise<Locator> {
  const menu = page.locator(".excalidraw .dropdown-menu");
  if (!(await menu.isVisible())) {
    await page.getByRole("button", { name: "メニュー", exact: true }).click();
  }
  await expect(menu).toBeVisible();
  return menu;
}

/**
 * キャンバスのメニューの項目を押す。押すとメニューは閉じる。
 *
 * **名前は完全一致で引く。** 「作成先を変更」と「作成先の名前を取り直す」の
 * ように、前方が同じ項目がある。
 */
export async function chooseFromMenu(page: Page, name: string): Promise<void> {
  const menu = await openBoardMenu(page);
  await menu.getByRole("button", { name, exact: true }).click();
}

/**
 * 右のパネルのタブを開き、その中身の枠を返す（`SidePanel`、ADR 0065）。
 *
 * **初めて開くまで中身は DOM に無い。** 1 度開いたタブは、ほかを開いても隠す
 * だけで残る。「出さない」を見るときは、開いてから中を見る。パネルを畳んで
 * いれば、右端の帯から開き直す。スマホの置き方では右端の帯が無く、上の帯の
 * ボタンから全面に開く（#199）。
 */
export async function openPanelTab(page: Page, name: string): Promise<Locator> {
  // 畳んでいれば帯から開く（#202）。帯のボタンの名前は件数まで含むので、
  // タブの名前で始まるものを引く。
  const opener = new RegExp(`^${name}( |$)`);
  const rail = page.locator(".side-panel-rail");
  const bar = page.locator(".board-bar-panels");
  if (await rail.isVisible()) {
    await rail.getByRole("button", { name: opener }).click();
  } else if (
    (await bar.isVisible()) &&
    !(await page.getByRole("tablist", { name: "パネル" }).isVisible())
  ) {
    await bar.getByRole("button", { name: opener }).click();
  }
  await page.getByRole("tab", { name, exact: true }).click();
  const panel = page.getByRole("tabpanel", { name, exact: true });
  await expect(panel).toBeVisible();
  return panel;
}

/**
 * キャンバスのメニューの「etoki の使い方」からダイアログを開き、その枠を返す
 * （ADR 0094）。右のパネルの「使い方を見る」からも開ける。
 */
export async function openUsageGuide(page: Page): Promise<Locator> {
  await chooseFromMenu(page, "etoki の使い方");
  const dialog = page.getByRole("dialog", { name: "etoki の使い方", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

/**
 * ボードの背景のダイアログを開いて返す（ADR 0093）。口はキャンバスのメニューの
 * 「ボードの背景…」。**書きかけは閉じても残る**ので、開き直すと前の書きかけが出る。
 */
export async function openPremiseDialog(page: Page): Promise<Locator> {
  await chooseFromMenu(page, "ボードの背景…");
  const dialog = page.getByRole("dialog", { name: "ボードの背景", exact: true });
  await expect(dialog).toBeVisible();
  return dialog;
}

/**
 * 開いているボードを閉じて一覧へ戻る（ADR 0064）。
 *
 * **一覧はボードと別の画面にある。** 別のボードを開くのも、一覧の中身を
 * 確かめるのも、ここを通ってから。未保存なら確認が出るので、それを見る spec は
 * 先に `dialog` を拾っておく。戻る口はキャンバスのメニューの先頭（ADR 0065）。
 */
export async function backToList(page: Page): Promise<void> {
  await chooseFromMenu(page, "ボード一覧へ戻る");
  // **見出しは完全一致で引く。** 同じ画面に「新しいボード」のボタンも並ぶ。
  await expect(
    page.getByRole("heading", { name: "ボード", exact: true, level: 2 }),
  ).toBeVisible();
}

/**
 * 一覧の「新しいボード」からダイアログを開き、名前（とひな形）を入れて「次へ」を
 * 押す（#200）。押した先は作成先の選択画面で、**まだボードは作られていない**。
 *
 * ダイアログの中身を確かめる spec（押せない「次へ」、やめたときの入力）は、
 * これを使わずに `newBoardDialog` で開く。
 */
export async function startNewBoard(
  page: Page,
  name: string,
  template?: string,
): Promise<void> {
  const dialog = await newBoardDialog(page);
  await dialog.getByLabel("ボード名").fill(name);
  if (template !== undefined) await dialog.getByLabel("ひな形").selectOption(template);
  await dialog.getByRole("button", { name: "次へ" }).click();
}

/** 一覧の「新しいボード」を押して、開いたダイアログを返す。 */
export async function newBoardDialog(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: "新しいボード", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "新しいボード" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/**
 * 一覧の画面が出るまで待つ。**ログインの前後を見る spec の目印。**
 *
 * 「ボード名」の入力は、ダイアログを開くまで画面に無い（#200）。目印にすると、
 * 一覧が出ていても見つからない。
 */
export function boardListHeading(page: Page): Locator {
  return page.getByRole("heading", { name: "ボード", exact: true, level: 2 });
}

/** 一覧からボードを開き、キャンバスと注釈パネルが出るまで待つ。 */
export async function openBoard(page: Page, name: string): Promise<void> {
  await page.locator(".board-list").getByRole("button", { name }).click();
  await waitForBoard(page, name);
}

/**
 * ボードの画面が出て、キャンバスと注釈パネルが揃うまで待つ。
 *
 * **押さずに開く経路ではこちらを使う。** 読み込み直しや URL から入ると、一覧を
 * 通らずにボードが出る（ADR 0059）。そこで `openBoard` を呼ぶと、無い一覧を
 * 押しにいって落ちる。
 *
 * Excalidraw のマウントはキャンバスの描画を伴い、注釈パネルより遅れる。
 * ここで揃うまで待たないと、後続の操作がマウント途中の DOM に当たる。
 */
export async function waitForBoard(page: Page, name: string): Promise<void> {
  await expect(page.getByRole("heading", { name, level: 1 })).toBeVisible();
  await expect(page.locator(".excalidraw canvas").first()).toBeVisible();
  // スマホの置き方では、パネルは畳んだ状態で始まる（#199）。代わりに上の帯の
  // 「絵解いた」を待つ。
  if ((await page.locator('.board[data-layout="phone"]').count()) > 0) {
    await expect(
      page.locator(".board-bar-panels").getByRole("button", { name: /^絵解いた( |$)/ }),
    ).toBeVisible();
    return;
  }
  // **見出しは階層まで絞る。** パネルの中には「キャンバスに無い注釈」
  // （#111）のような h3 も並ぶので、名前だけで引くと 2 つ見つかって落ちる。
  await expect(page.getByRole("heading", { name: "絵解いた", level: 2 })).toBeVisible();
}

/**
 * モックを入れてトップを開き、ボードを開くところまで進める。
 *
 * ほとんどの spec が同じ 3 手から始まるので、ここ 1 つに置く（#156）。**途中に
 * 何かを挟む spec（開く前の画面を撮る、モックを差し替えてから開く）は、
 * これを使わずに 3 手を書く。** 返すのは `installApi` と同じく、記録を読むための
 * モック。
 */
export async function openBoardWithMock(
  page: Page,
  mock: ApiMock,
  name: string = BOARD_NAME,
): Promise<ApiMock> {
  const installed = await installApi(page, mock);
  await page.goto("/");
  await openBoard(page, name);
  return installed;
}

/**
 * 作成先の選択画面。
 *
 * **リポジトリを押すときは必ずここで絞る。** 一覧が同じ画面にあったころは、
 * 木にも同じ `acme/web` という名前のボタンが並んだ（ADR 0019）。一覧が別の
 * 画面になって（ADR 0064）今は衝突しないが、戻す判断が出た日に黙って壊れない
 * ように絞り続ける。
 */
export function picker(page: Page): Locator {
  return page.locator(".picker");
}

/** リポジトリと Project を順に選んで作成先を決める。 */
export async function chooseTarget(
  page: Page,
  repository: string | RegExp,
  project: string,
): Promise<void> {
  await picker(page).getByRole("button", { name: repository }).click();
  await picker(page).getByRole("button", { name: project }).click();
  // Project は押して選び、確定は別のボタンで行う（ADR 0088）。
  await confirmProject(page);
}

/**
 * 選んだ Project を作成先として確定する（ADR 0088）。確かめた結果を待たない。
 * 結果で確定を止めない、が画面の約束なので、待たずに押せることもここで通る。
 */
export async function confirmProject(page: Page): Promise<void> {
  await picker(page).getByRole("button", { name: "この Project にする" }).click();
}

/** 注釈 1 つぶんのカード。名前で絞り込む。 */
export function annotationCard(page: Page, name: string): Locator {
  return page.locator("li.annotation").filter({ hasText: name });
}

/**
 * カードを押して注釈の詳細を開き、その面を返す（#201）。カードはボタン 1 つで、
 * 押すと詳細が開く。粒度と種別、GitHub にあるもの、実行の履歴、解釈と作成は
 * 詳細にある。
 */
export async function openAnnotationDetail(page: Page, name: string): Promise<Locator> {
  await annotationCard(page, name).locator(".annotation-open").click();
  const detail = annotationDetail(page, name);
  await expect(detail).toBeVisible();
  return detail;
}

/**
 * カードから詳細を開き、下端の帯の「絵解く」を押す（#201、#247）。1 度絵解きして
 * いれば「絵解き直す」を押す。**解釈の口はカードには無い。**
 */
export async function interpret(card: Locator): Promise<void> {
  await card.locator(".annotation-open").click();
  await card
    .page()
    .locator("section.annotation-detail:not([hidden])")
    .getByRole("button", { name: /^絵解(く|き直す)$/ })
    .click();
}

/**
 * シーンを保存する。**`⌘/Ctrl+S` を通す**（#145）。右上の「絵解き」は保存の
 * あとに絵解きの面かパネルを開く（#247）ので、保存だけを確かめたい spec は
 * こちらを通す。
 *
 * 右上の「保存」（`saveButton`）でないのは、あちらが未保存のあいだしか出ない
 * から（ADR 0089）。保存済みのまま保存を走らせる spec（応答を止めて排他を見る
 * もの）がある。
 */
export async function saveScene(page: Page): Promise<void> {
  // **押せるようになるまで待つ。** ショートカットは「絵解き」と同じ式で止まる
  // （`BoardPage` の `canSave`）ので、取り込みや作成の最中に押すと黙って弾かれる。
  // ボタンを押していた頃は、押せるまで `click()` が待っていた。
  await expect(ekidokiButton(page)).toBeEnabled();
  await page.keyboard.press("ControlOrMeta+s");
}

/** 右上の「絵解き」。未保存なら保存してから、絵解きの面かパネルを開く（#247）。 */
export function ekidokiButton(page: Page): Locator {
  return page.getByRole("button", { name: "絵解き", exact: true });
}

/**
 * 右上の「保存」。未保存のあいだだけ出て、保存だけをする（ADR 0089）。名前の
 * 変更中に出る「名前を保存」と取り違えないよう、名前は完全一致で引く。
 */
export function saveButton(page: Page): Locator {
  return page.getByRole("button", { name: "保存", exact: true });
}

/**
 * 注釈 1 つぶんの詳細（解釈の結果と下書き）。**開いているものだけ**を返す。
 *
 * 閉じた詳細も、手直しを残すために描いたまま隠してある（`AnnotationDetail`）。
 * 隠れているものまで拾うと、閉じたあとの「見えない」が別の注釈の詳細で
 * 満たされてしまう。
 */
export function annotationDetail(page: Page, name: string): Locator {
  // 見出しは「絵解き」で、どの注釈かは隣の名前（#247）。ダイアログの名前は
  // 2 つをつないだもの。**隠れた面は role で引けない**ので、開いているものだけが返る。
  return page.getByRole("dialog", { name: `絵解き ${name}`, exact: true });
}

/**
 * キャンバスに矩形を 1 つ描いて、シーンを変更した状態にする。
 *
 * 座標はキャンバスからの相対で取る。左上に固定オフセットで打つと、ツールバーや
 * 案内文が重なっていてポインタが canvas に届かない。実際それで 1 つも描けて
 * いなかったが、当時は onChange が発火しただけで未保存になっていたためテストは
 * 通っていた。描けたことを undo の活性で確かめてから返す。
 */
export async function drawRectangle(page: Page): Promise<void> {
  const canvas = page.locator(".excalidraw canvas").first();
  const box = await canvas.boundingBox();
  if (!box) throw new Error("キャンバスが表示されていない");

  // 図形ツールはショートカットで選ぶ。ツールバーのラベルは Excalidraw の翻訳に
  // 依存する。ただしショートカットはキャンバスにフォーカスが無いと届かないので、
  // 先に何も無いところをクリックしておく。
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.85);
  await page.keyboard.press("r");

  await page.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.65, {
    steps: 10,
  });
  await page.mouse.up();

  await expect(page.getByRole("button", { name: "元に戻す" })).toBeEnabled();
}

/**
 * 詳細の「キャンバスで見る」で寄せた frame の中に、矩形を 1 つ描く。
 *
 * 寄せるとその frame がキャンバスの真ん中に来る。印（`.annotation-overlay-frame`）
 * は frame の上に重ねて描いてあるので、寄せ終わって動かなくなった、真ん中を含む
 * 印の中に描けば frame の中に入る。入ったかは保存したシーンで確かめる。
 */
export async function drawInsideShownFrame(page: Page): Promise<void> {
  const canvasBox = await page.locator(".excalidraw canvas").first().boundingBox();
  if (!canvasBox) throw new Error("キャンバスが表示されていない");

  // 寄せるのは動きを付けてあるので、印が止まるまで待つ。
  let last: string | null = null;
  await expect
    .poll(async () => {
      const boxes = await page.locator(".annotation-overlay-frame").evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }),
      );
      const cx = canvasBox.x + canvasBox.width / 2;
      const cy = canvasBox.y + canvasBox.height / 2;
      const shown = boxes.find(
        (b) => b.x < cx && cx < b.x + b.width && b.y < cy && cy < b.y + b.height,
      );
      const key = shown ? JSON.stringify(shown) : null;
      const settled = key !== null && key === last;
      last = key;
      return settled;
    })
    .toBe(true);
  const frame = JSON.parse(last ?? "null") as {
    x: number;
    y: number;
    width: number;
    height: number;
  };

  // 図形ツールはショートカットで選ぶ（`drawRectangle` と同じ）。キャンバスに焦点を
  // 移すために frame の中の何も無いところを押してから選ぶ。
  await page.mouse.click(frame.x + frame.width * 0.2, frame.y + frame.height * 0.8);
  await page.keyboard.press("Escape");
  await page.keyboard.press("r");
  await page.mouse.move(frame.x + frame.width * 0.4, frame.y + frame.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(frame.x + frame.width * 0.6, frame.y + frame.height * 0.6, {
    steps: 10,
  });
  await page.mouse.up();
  await expect(page.getByRole("button", { name: "元に戻す" })).toBeEnabled();
}

/**
 * `.excalidraw` ファイルを取り込む（ADR 0045）。入力は隠してあるので、メニューの
 * ボタンではなく入力に直接渡す。未保存なら確認が出るので、それを見る spec は
 * 先に `dialog` を拾っておく。
 *
 * **通しの E2E（`web/e2e-stack/`）も使う。** 注釈の frame と貼った画像を、
 * 画面の操作だけでキャンバスに入れる口がここしか無い。
 */
export async function importBoardFile(page: Page, content: string): Promise<void> {
  await page.getByLabel("取り込む .excalidraw ファイル").setInputFiles({
    name: "持ってきたボード.excalidraw",
    mimeType: "application/json",
    buffer: Buffer.from(content),
  });
}

/**
 * キャンバスに文字列を貼る。
 *
 * 本物のクリップボードは権限と OS に依存するので、`ClipboardEvent` を直接
 * 投げる。Excalidraw は `document` の paste を拾い、カーソルの下がキャンバスで
 * あることを確かめるので、先にキャンバスの上をクリックしておく。
 */
export async function pasteOnCanvas(page: Page, text: string): Promise<void> {
  await page
    .locator(".excalidraw canvas")
    .last()
    .click({ position: { x: 400, y: 300 } });
  await page.evaluate((t) => {
    const data = new DataTransfer();
    data.setData("text/plain", t);
    document.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  }, text);
}
