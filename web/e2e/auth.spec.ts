import { expect, test } from "@playwright/test";

import { installApi } from "./helpers/api";
import { boardListHeading, chooseTarget, startNewBoard } from "./helpers/board";
import {
  AUTHORIZE_URL,
  BOARD_ID,
  BOARD_NAME,
  authRequiredMock,
  baseMock,
  signedIn,
  signedOut,
} from "./helpers/fixtures";

test.describe("ログイン", () => {
  // 認証を設定していない構成の挙動は変えない。PAT だけで動く（ADR 0015）。
  test("認証を設定していなければログインを求めない", async ({ page }) => {
    await installApi(page, baseMock());
    await page.goto("/");

    await expect(page.getByRole("button", { name: "GitHub でログイン" })).toHaveCount(0);
    await expect(boardListHeading(page)).toBeVisible();
    // 誰でもないので、利用者のメニューは出さない。**帯の高さは変えない**（#200）。
    // 変えると、構成ごとに一覧の見出しの位置が動く。
    await expect(page.locator(".user-menu")).toHaveCount(0);
    expect((await page.locator(".list-header").boundingBox())?.height).toBe(56);
  });

  test("認証を設定していて未ログインなら、ログイン画面を出す", async ({ page }) => {
    await installApi(page, authRequiredMock());
    await page.goto("/");

    await expect(page.getByRole("button", { name: "GitHub でログイン" })).toBeVisible();
    // ボードには触らせない。裏で 401 が出るだけになる。
    await expect(boardListHeading(page)).toHaveCount(0);
  });

  // 認可画面そのものは外部。遷移したことだけを確かめる（ADR 0012）。
  test("ログインを押すと認可画面へ送り出す", async ({ page }) => {
    await installApi(page, authRequiredMock());

    // github.test には行かせない。要求が出たことだけを見て止める。
    let sentTo = "";
    await page.route(
      (url) => url.host === "github.test",
      async (route) => {
        sentTo = route.request().url();
        await route.fulfill({
          status: 200,
          contentType: "text/html",
          body: "<html></html>",
        });
      },
    );

    await page.goto("/");
    await page.getByRole("button", { name: "GitHub でログイン" }).click();

    await expect.poll(() => sentTo).toBe(AUTHORIZE_URL);
  });

  // 通さない相手は、サーバーが `/?login=denied` へ戻してくる（#492）。黙って
  // ログイン画面を出し直すと、何が起きたのかが分からない。**印は URL から消し、
  // ログインし直すときの戻り先にも載せない。**
  test("通さない相手として戻ってきたら、理由を出して印を URL から消す", async ({
    page,
  }) => {
    await installApi(page, authRequiredMock());
    await page.route(
      (url) => url.host === "github.test",
      (route) =>
        route.fulfill({ status: 200, contentType: "text/html", body: "<html></html>" }),
    );

    await page.goto(`/?board=${BOARD_ID}&login=denied`);

    const notice = page.locator(".login-card .error-message");
    await expect(notice).toContainText("このアカウントでは etoki を使えません");
    // 押し直す前に何をすればよいかまで言う。言わないと同じ断りに戻る。
    await expect(notice).toContainText("GitHub で別のアカウントに切り替えてから");
    await expect(notice).toContainText("もう一度ログインしてください");
    await expect.poll(() => new URL(page.url()).search).toBe(`?board=${BOARD_ID}`);

    const started = page.waitForRequest(
      (req) =>
        req.method() === "POST" && new URL(req.url()).pathname === "/api/auth/login",
    );
    await page.getByRole("button", { name: "GitHub でログイン" }).click();
    expect((await started).postDataJSON()).toEqual({ returnTo: `/?board=${BOARD_ID}` });
  });

  // 取り消し以外の理由で完了できなかったら、サーバーが `/?login=failed` へ戻して
  // くる（#515）。生の JSON を出さず、やり直しとログの確認を案内する。
  test("ログインを完了できずに戻ってきたら、やり直しとログを案内して印を消す", async ({
    page,
  }) => {
    await installApi(page, authRequiredMock());
    await page.goto(`/?board=${BOARD_ID}&login=failed`);

    const notice = page.locator(".login-card .error-message");
    await expect(notice).toContainText("ログインを完了できませんでした");
    await expect(notice).toContainText("もう一度ログインしてください");
    await expect(notice).toContainText("繰り返すときは etoki のログを確かめてください");
    // 通さない相手の断りとは別の文。取り違えると、切り替えを促してしまう。
    await expect(page.getByText("このアカウントでは etoki を使えません")).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).search).toBe(`?board=${BOARD_ID}`);
  });

  // 認可の画面で取り消したら、サーバーが `/?login=cancelled` へ戻してくる（#515）。
  // **失敗として出さない。** 自分の操作なので、壊れたように読ませない。
  test("取り消して戻ってきたら、失敗ではなく取り消したことを出して印を消す", async ({
    page,
  }) => {
    await installApi(page, authRequiredMock());
    await page.goto(`/?board=${BOARD_ID}&login=cancelled`);

    await expect(page.getByRole("status")).toHaveText(
      "GitHub でのログインを取り消しました。",
    );
    await expect(page.locator(".login-card .error")).toHaveCount(0);
    await expect.poll(() => new URL(page.url()).search).toBe(`?board=${BOARD_ID}`);
  });

  // 印が無ければ断りは出さない。常に出す実装でも、出る側だけなら通る。
  test("ふつうに開いたログイン画面には断りを出さない", async ({ page }) => {
    await installApi(page, authRequiredMock());
    await page.goto("/");

    await expect(page.getByRole("button", { name: "GitHub でログイン" })).toBeVisible();
    await expect(page.getByText("このアカウントでは etoki を使えません")).toHaveCount(0);
    await expect(page.locator(".login-card .error")).toHaveCount(0);
    await expect(page.getByText("GitHub でのログインを取り消しました。")).toHaveCount(0);
  });

  test("ログイン済みなら、ボード一覧が使える", async ({ page }) => {
    const mock = authRequiredMock();
    mock.session = { status: 200, body: signedIn() };

    await installApi(page, mock);
    await page.goto("/");

    await expect(boardListHeading(page)).toBeVisible();
    // 誰としてログインしているかは、メニューを開かなくても読める。
    await expect(page.getByRole("button", { name: "Octo Cat" })).toBeVisible();
    await expect(page.getByRole("button", { name: BOARD_NAME })).toBeVisible();
    expect((await page.locator(".list-header").boundingBox())?.height).toBe(56);
  });

  // ログアウトは毎回押すものではないので、利用者のメニューにしまう（#200）。
  test("利用者のメニューは Esc と外側のクリックで閉じる", async ({ page }) => {
    const mock = authRequiredMock();
    mock.session = { status: 200, body: signedIn() };
    await installApi(page, mock);
    await page.goto("/");

    const toggle = page.getByRole("button", { name: "Octo Cat" });
    const logout = page.getByRole("button", { name: "ログアウト" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(logout).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(logout).toBeVisible();

    // Esc は焦点をボタンへ戻す。開いた中身の中で押されると、閉じた瞬間に
    // 焦点の行き場が無くなる。
    await logout.focus();
    await page.keyboard.press("Escape");
    await expect(logout).toBeHidden();
    await expect(toggle).toBeFocused();

    await toggle.click();
    await boardListHeading(page).click();
    await expect(logout).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  // 開いたまま外へ出ると、外で押した Esc までメニューが拾い、焦点をボタンへ
  // 引き戻す。新しいボードのダイアログを Esc で閉じても、焦点が「新しいボード」へ
  // 戻らなくなる（#219）。**外へ出たら、焦点は動かさずに閉じる**（外側を押した
  // ときと同じ）。
  test("利用者のメニューから Tab で外へ出たら閉じ、外の Esc で焦点を奪わない", async ({
    page,
  }) => {
    const mock = authRequiredMock();
    mock.session = { status: 200, body: signedIn() };
    await installApi(page, mock);
    await page.goto("/");

    const toggle = page.getByRole("button", { name: "Octo Cat" });
    const logout = page.getByRole("button", { name: "ログアウト" });
    const newBoard = page.getByRole("button", { name: "新しいボード" });

    await toggle.click();
    await logout.focus();
    await page.keyboard.press("Tab");
    await expect(newBoard).toBeFocused();
    await expect(logout).toBeHidden();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "新しいボード" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "新しいボード" })).toBeHidden();
    await expect(newBoard).toBeFocused();
  });

  test("ログアウトするとログイン画面に戻る", async ({ page }) => {
    const mock = authRequiredMock();
    mock.session = { status: 200, body: signedIn() };

    await installApi(page, mock);
    await page.goto("/");
    await expect(boardListHeading(page)).toBeVisible();

    // ログアウトは利用者のメニューの中にある（#200）。
    await page.getByRole("button", { name: "Octo Cat" }).click();
    await page.getByRole("button", { name: "ログアウト" }).click();

    await expect(page.getByRole("button", { name: "GitHub でログイン" })).toBeVisible();
    await expect(boardListHeading(page)).toHaveCount(0);
  });

  // 状態が分からないならログインを求めない側に倒す。求める側に倒すと、認証を
  // 設定していない構成が API の一時的な失敗で使えなくなる。
  test("ログイン状態を取れなくても、画面は使える状態にする", async ({ page }) => {
    const mock = baseMock();
    mock.session = { status: 500, body: { code: "internal", error: "internal error" } };

    await installApi(page, mock);
    await page.goto("/");

    await expect(page.getByRole("alert")).toContainText(
      "ログイン状態を取得できませんでした",
    );
    await expect(boardListHeading(page)).toBeVisible();
  });

  test("ログインを開始できなければ、その旨をログイン画面に出す", async ({ page }) => {
    const mock = authRequiredMock();
    mock.login = {
      status: 503,
      body: { code: "auth_not_configured", error: "authentication is not configured" },
    };

    await installApi(page, mock);
    await page.goto("/");
    await page.getByRole("button", { name: "GitHub でログイン" }).click();

    await expect(page.getByRole("alert")).toContainText("ログインを開始できませんでした");
  });

  // 使っている最中に失効すると、画面はログイン済みのまま操作できなくなる。
  // 401 を掴んだら状態を読み直し、ログイン画面へ戻す。
  test("使っている最中にセッションが切れたら、ログイン画面へ戻す", async ({ page }) => {
    const mock = baseMock();
    mock.session = { status: 200, body: signedIn() };

    await installApi(page, mock);
    await page.goto("/");

    // まずログイン済みで入れること。ここを確かめないと、最初から未ログイン
    // だっただけのテストになる。
    await expect(boardListHeading(page)).toBeVisible();
    // **一覧が読めたことまで待つ。** 見出しは一覧の取得を待たずに出るので、
    // ここで待たないと最初の取得が下の失効の後に着地しうる。そうなると
    // ログイン画面へ落ちるのは「読み直す操作をさせたから」ではなくなり、
    // このテストが見たい経路を通らないまま緑にも赤にもなる。
    await expect(
      page.locator(".board-list").getByRole("button", { name: BOARD_NAME }),
    ).toBeVisible();

    // ここで失効させる。一覧の取得だけが 401 を返し、状態を読み直すと
    // 未ログインになる、という実際の並びを作る。
    mock.boardsError = {
      status: 401,
      body: { code: "login_required", error: "login required" },
    };
    mock.session = { status: 200, body: signedOut() };

    // 状態はサーバーに訊き直す。画面だけログイン画面に切り替える実装でも
    // 見た目は同じになるので、問い合わせが起きたことを別に縛る。
    const sessionRefetch = page.waitForRequest(
      (req) =>
        req.method() === "GET" && new URL(req.url()).pathname === "/api/auth/session",
    );

    // 一覧を読み直す操作をさせる。作成そのものは通り、続く再取得で失効に気づく。
    // 作成先を選ばないとボードは作られないので、選択まで進める（ADR 0017）。
    await startNewBoard(page, "失効の確認");
    await chooseTarget(page, "acme/web", "#1 ロードマップ");
    await sessionRefetch;

    await expect(page.getByRole("button", { name: "GitHub でログイン" })).toBeVisible();
    // 失効はエラーではないので、赤い帯を出したまま残さない。
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
});
