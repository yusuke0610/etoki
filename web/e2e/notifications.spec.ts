import { expect, test } from "@playwright/test";

import { holdSave, installApi } from "./helpers/api";
import { summarize } from "./helpers/boardData";
import {
  annotationCard,
  annotationDetail,
  backToList,
  chooseFromMenu,
  drawRectangle,
  interpret,
  openBoard,
  openBoardWithMock,
  saveScene,
} from "./helpers/board";
import { BOARD_ID, BOARD_NAME, baseMock, board } from "./helpers/fixtures";
import { expectApart } from "./helpers/geometry";

const OTHER_NAME = "課金まわりのブレスト";
const OTHER_ID = "board-other";

/** 切り替え先のあるボード一覧。ボードを跨ぐ通知は 2 枚ないと確かめられない。 */
function twoBoards() {
  const mock = baseMock();
  const other = { ...board(), id: OTHER_ID, name: OTHER_NAME };

  mock.boards = [...mock.boards, summarize(other)];
  mock.details[other.id] = other;
  mock.annotations[other.id] = [];

  return mock;
}

/**
 * 画面全体に出す失敗の通知（ADR 0058、#89）。
 *
 * 各テストは、通知に移したものと移さなかったものの線引きを守っている。
 * **切れると何が起きるかを、それぞれのコメントに書いてある。** 後から消して
 * よいかは、そこで判断する。
 */
test.describe("通知", () => {
  // 一覧が読めないと、左が空のまま戻る手が画面に無かった。
  test("一覧の取得に失敗したら、通知から読み直せる", async ({ page }) => {
    const mock = baseMock();
    mock.boardsError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("ボード一覧を取得できませんでした");

    // 復帰してから押す。押した時点で読み直すこと。
    delete mock.boardsError;
    const listed = page.waitForRequest(
      (r) => r.method() === "GET" && new URL(r.url()).pathname === "/api/boards",
    );
    await alert.getByRole("button", { name: "再読み込み" }).click();
    await listed;

    await expect(
      page.locator(".board-list").getByRole("button", { name: BOARD_NAME }),
    ).toBeVisible();
    await expect(alert).toBeHidden();
  });

  // 保存の失敗から、その場で押し直せる。409 以外。
  test("保存に失敗したら、通知から再試行できる", async ({ page }) => {
    const mock = baseMock();
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);
    await saveScene(page);

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("保存できませんでした");

    delete mock.saveSceneError;
    const saved = page.waitForRequest(
      (r) =>
        r.method() === "PUT" &&
        new URL(r.url()).pathname === `/api/boards/${BOARD_ID}/scene`,
    );
    await alert.getByRole("button", { name: "再試行" }).click();
    await saved;

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  // 応答が返らない保存は、「保存中…」のまま抜けられなかった（ADR 0146）。
  test("保存の応答が返らなければ、諦めて再試行を出す", async ({ page }) => {
    await page.clock.install();
    await installApi(page, baseMock());
    await holdSave(page, new Promise(() => {}));
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);
    await saveScene(page);
    await expect(page.getByRole("button", { name: "保存中…" })).toBeVisible();

    await page.clock.fastForward(60_000);

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("保存できたかを確かめられませんでした");
    await expect(alert).toContainText("描いたものはこの画面に残っています");
    await expect(alert).toContainText(
      "もう一度保存すると、保存できていたかを確かめてから書き込みます",
    );
    await expect(alert.getByRole("button", { name: "再試行" })).toBeVisible();
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "保存", exact: true })).toBeEnabled();
  });

  // サーバーは書き終えているのに、画面には応答が届いていない。確かめずに送り直すと、
  // 自分の保存と衝突して「別のタブか端末で先に保存されました」と出る。
  test("書けていた保存を再試行しても、自分の保存と衝突しない", async ({ page }) => {
    const mock = baseMock();
    mock.dropSaveResponse = true;
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);
    await saveScene(page);

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("保存できたかを確かめられませんでした");
    await expect(alert).toContainText("描いたものはこの画面に残っています");
    await expect(alert).toContainText(
      "もう一度保存すると、保存できていたかを確かめてから書き込みます",
    );

    delete mock.dropSaveResponse;
    await alert.getByRole("button", { name: "再試行" }).click();

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("別のタブか端末で先に保存されました")).toBeHidden();
    // 2 回目は、1 回目が書いた版の上に送っている。
    const [first, second] = mock.saveRequests;
    expect(mock.saveRequests).toHaveLength(2);
    expect(second!.baseUpdatedAt > first!.baseUpdatedAt).toBe(true);
  });

  // 保存が通ったら、前の失敗は下げる。残すと「保存できませんでした」が
  // 保存済みの画面に並ぶ。
  test("保存できたら、前の保存の失敗は消える", async ({ page }) => {
    const mock = baseMock();
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);
    await saveScene(page);
    await expect(page.getByRole("alert")).toContainText("保存できませんでした");

    delete mock.saveSceneError;
    // 通知は右上に固定されるので、ヘッダーが 2 段に折れると「保存」ボタンの上に
    // 重なりクリックが届かない。同じ保存の経路をショートカットで通す。
    await page.locator(".excalidraw canvas").first().press("ControlOrMeta+s");
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  // 切れると: 衝突が通知に流れ、閉じたら相手の変更を消したのかどうか読めなく
  // なる（ADR 0020）。衝突は失敗ではなく状態なので、帯のまま残す。
  test("保存の衝突は通知に流さない", async ({ page }) => {
    const mock = baseMock();
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    mock.details[BOARD_ID] = { ...board(), updatedAt: "2026-08-09T00:00:00Z" };
    await drawRectangle(page);
    await saveScene(page);

    await expect(page.getByText("別のタブか端末で先に保存されました")).toBeVisible();
    await expect(page.locator(".notifications .notification")).toHaveCount(0);
  });

  // 切れると: どの注釈で失敗したのかが分からなくなる。
  test("解釈の失敗は通知に流さず、注釈の詳細に残す", async ({ page }) => {
    const mock = baseMock();
    mock.interpret = { status: 500, body: { code: "internal", error: "boom" } };
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    const card = annotationCard(page, "ログイン");
    await interpret(card);

    await expect(annotationDetail(page, "ログイン").getByRole("alert")).toBeVisible();
    await expect(page.locator(".notifications .notification")).toHaveCount(0);
  });

  // 切れると: #89 の 1-1 が戻る。後から来た失敗が前を黙って消していた。
  test("2 つの失敗が重なっても、両方読める", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    mock.refreshTargetDisplayError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await drawRectangle(page);
    await saveScene(page);
    await expect(page.getByRole("alert")).toContainText("保存できませんでした");
    await chooseFromMenu(page, "作成先の名前を取り直す");

    const alerts = page.locator(".notifications").getByRole("alert");
    await expect(alerts).toHaveCount(2);
    await expect(alerts.nth(0)).toContainText("作成先の名前を取り直せませんでした");
    await expect(alerts.nth(1)).toContainText("保存できませんでした");
  });

  // 切れると: #89 の 1-3 が戻る。失敗が出た瞬間にキャンバスが縮み、描いている
  // 最中に描画位置が動く。
  test("通知が出てもキャンバスの大きさは変わらない", async ({ page }) => {
    const mock = baseMock();
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);

    const canvas = page.locator(".canvas");
    const before = await canvas.boundingBox();
    await saveScene(page);
    await expect(page.getByRole("alert")).toContainText("保存できませんでした");

    expect(await canvas.boundingBox()).toEqual(before);
  });

  // 切れると: 通知が右のパネルの上に出て、注釈の一覧（パネルの主題）を隠す
  // （#216）。保存の失敗は「再試行」を持つので閉じるまで残り、そのあいだ状態が
  // 読めない。右上の島に重なると「保存」を押せなくなる。
  test("通知は右のパネルにも、畳んだ帯にも、右上の島にも重ならない", async ({ page }) => {
    const mock = baseMock();
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);
    await saveScene(page);

    const notification = page.locator(".notifications").getByRole("alert");
    await expect(notification).toContainText("保存できませんでした");

    await expectApart(notification, page.locator(".side-panel"));
    await expectApart(notification, page.locator(".board-status"));

    // 畳んでも、帯の上には出さない。
    await page.getByRole("button", { name: "パネルを閉じる" }).click();
    const rail = page.getByRole("navigation", { name: "パネル" });
    await expect(rail).toBeVisible();
    await expectApart(notification, rail);
    await expectApart(notification, page.locator(".board-status"));
  });

  // 切れると: 別のボードの画面に「保存できませんでした」が残る。しかも
  // 「再試行」が保存するのはいま開いているボードなので、読んでいる文と
  // 起きることが食い違う。
  test("ボードを変えたら保存失敗の通知は消える", async ({ page }) => {
    const mock = twoBoards();
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await openBoardWithMock(page, mock);
    await drawRectangle(page);
    await saveScene(page);
    await expect(page.getByRole("alert")).toContainText("保存できませんでした");

    // 未保存のまま離れるので確認が出る。
    page.on("dialog", (dialog) => void dialog.accept());
    // ボードからボードへは一覧を挟む（ADR 0064）。
    await backToList(page);
    await openBoard(page, OTHER_NAME);

    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  // #517: key を持たない通知（改名・取り込み・削除などの 1 回きりの失敗）も、
  // 離れたボードについての文なので、一覧にも別のボードにも残さない。
  // 切れると: 一覧と別のボードの画面に「名前を変更できませんでした」が残る。
  test("ボードを変えたら key の無い通知も消える", async ({ page }) => {
    const mock = twoBoards();
    mock.renameError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await openBoardWithMock(page, mock);

    await chooseFromMenu(page, "名前を変更");
    await page.getByLabel("ボードの名前").fill("改名できない");
    // モックはどちらのボードの改名にも同じ失敗を返す。開いているボードへ送ったかは
    // リクエストで見る。
    const renaming = page.waitForRequest(
      (r) =>
        r.method() === "PATCH" && new URL(r.url()).pathname === `/api/boards/${BOARD_ID}`,
    );
    await page.getByRole("button", { name: "名前を保存" }).click();
    await renaming;
    await expect(page.getByRole("alert")).toContainText("名前を変更できませんでした");

    // 書きかけの名前は離れると捨てるので、確認が出うる。
    page.on("dialog", (dialog) => void dialog.accept());
    await backToList(page);
    await expect(page.getByRole("alert")).toHaveCount(0);

    await openBoard(page, OTHER_NAME);
    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  // 切れると: 読めたボードの画面に「シーンを読み込めませんでした。空のボードと
  // して開きます。」が残り、いま開いているボードが空で開いたように読める。
  // この通知を下げる経路は離れるときしか無い。
  test("ボードを変えたらシーンを読めなかった通知は消える", async ({ page }) => {
    const mock = twoBoards();
    mock.details[BOARD_ID] = { ...board(), scene: "{" };
    await openBoardWithMock(page, mock);
    await expect(page.getByRole("alert")).toContainText("シーンを読み込めませんでした");

    await backToList(page);
    await openBoard(page, OTHER_NAME);

    await expect(page.getByRole("alert")).toHaveCount(0);
  });

  // 切れると: 離れる前に投げた保存が離れたあとで失敗し、別のボードの画面に
  // 「保存できませんでした」が出る。その「再試行」は離れたボードの save を
  // 呼ぶので、捨てると決めたシーンを前のボードへ保存しにいく。
  // 上のテストと違い、離れる時点ではまだ通知が出ていない（応答待ち）。
  test("離れたあとに失敗した保存は通知しない", async ({ page }) => {
    const mock = twoBoards();
    await openBoardWithMock(page, mock);
    // installApi より後に登録する（後に登録したルートが先に当たる）。
    let release = () => {};
    await holdSave(
      page,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await drawRectangle(page);
    await saveScene(page);

    page.on("dialog", (dialog) => void dialog.accept());
    await backToList(page);
    await openBoard(page, OTHER_NAME);

    // 離れたあとで保存が失敗して返る。
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    const failed = page.waitForResponse(
      (r) =>
        r.request().method() === "PUT" &&
        new URL(r.url()).pathname === `/api/boards/${BOARD_ID}/scene`,
    );
    release();
    expect((await failed).status()).toBe(500);

    // 応答を受けた処理が通知を出すまでの間を置いてから、出ていないことを見る。
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await expect(page.locator(".notifications .notification")).toHaveCount(0);
  });

  // 切れると: 離れたボードの取得が成功した時点で `dismissKey` が走り、通知は
  // ボードより上（`NotificationProvider`）に key で消されるので、**いま開いて
  // いるボードに出ている同じ通知が消える。** 出す側だけを塞いでも足りない。
  test("離れたあとに届いた取得成功で、別のボードの通知を消さない", async ({ page }) => {
    const mock = twoBoards();
    await installApi(page, mock);

    // **ボードごとに分ける。** 片方は止めて成功させ、もう片方は失敗させたいので、
    // 共有の `breakAnnotations`（どのボードにも当たる）では作れない並び。
    let release = (): void => {};
    const held = new Promise<void>((r) => (release = () => r()));
    await page.route(
      (url) => url.pathname === `/api/boards/${BOARD_ID}/annotations`,
      async (route) => {
        if (route.request().method() !== "GET") {
          await route.fallback();
          return;
        }
        await held;
        await route.fallback();
      },
    );
    await page.route(
      (url) => url.pathname === `/api/boards/${OTHER_ID}/annotations`,
      async (route) => {
        if (route.request().method() !== "GET") {
          await route.fallback();
          return;
        }
        await route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ code: "internal", error: "internal error" }),
        });
      },
    );

    await page.goto("/");
    // 1 枚目は注釈の取得を止めたまま開く。
    await openBoard(page, BOARD_NAME);
    // 2 枚目へ移る。こちらの取得は失敗するので通知が出る。
    await backToList(page);
    await openBoard(page, OTHER_NAME);

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("絵の状態を取得できませんでした");

    // ここで 1 枚目の取得が成功して返る。
    release();
    await page.waitForTimeout(500);

    // 2 枚目の通知は残る。
    await expect(page.getByRole("alert")).toContainText("絵の状態を取得できませんでした");
  });
});
