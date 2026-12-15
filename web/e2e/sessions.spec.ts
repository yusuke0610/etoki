import { expect, type Page, test } from "@playwright/test";

import { type ApiMock, installApi } from "./helpers/api";
import { authSessions, baseMock, signedIn } from "./helpers/fixtures";

/**
 * ログイン中のセッションと、ほかのセッションをまとめて切る口（#570、ADR 0138）。
 *
 * 画面が出すのは日時だけなので、時刻帯を決めて値そのものを見る。
 */
test.use({ timezoneId: "Asia/Tokyo" });

function signedInMock(): ApiMock {
  const mock = baseMock();
  mock.session = { status: 200, body: signedIn() };
  mock.authSessions = { status: 200, body: authSessions() };
  return mock;
}

/** 利用者のメニューからダイアログを開く。 */
async function openSessions(page: Page) {
  await page.getByRole("button", { name: "Octo Cat" }).click();
  await page.getByRole("button", { name: "ログイン中のセッション" }).click();
  const dialog = page.getByRole("dialog", { name: "ログイン中のセッション" });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** ほかのセッションを切るリクエストを数える。押すまで送らないことを見るため。 */
function countLogoutOthers(page: Page): () => number {
  let count = 0;
  page.on("request", (req) => {
    if (
      req.method() === "DELETE" &&
      new URL(req.url()).pathname === "/api/auth/sessions/others"
    ) {
      count++;
    }
  });
  return () => count;
}

test.describe("ログイン中のセッション", () => {
  test("このブラウザを先頭に、ログインした日時と期限を並べる", async ({ page }) => {
    await installApi(page, signedInMock());
    await page.goto("/");

    const dialog = await openSessions(page);
    const rows = dialog.getByRole("listitem");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toContainText("2026/12/10 9:30 にログイン");
    await expect(rows.nth(0)).toContainText("このブラウザ");
    await expect(rows.nth(0)).toContainText("期限 2026/12/24 9:30");
    await expect(rows.nth(1)).toContainText("2026/12/08 20:05 にログイン");
    await expect(rows.nth(1)).not.toContainText("このブラウザ");
    await expect(rows.nth(2)).toContainText("2026/12/01 11:00 にログイン");
    // どの端末かは記録していない。見分ける手掛かりが日時しか無いことを言う。
    await expect(dialog).toContainText("ログインした日時で見分けてください");
  });

  test("確かめてから、ほかのセッションをすべてログアウトする", async ({ page }) => {
    const mock = signedInMock();
    await installApi(page, mock);
    const sent = countLogoutOthers(page);
    await page.goto("/");

    const dialog = await openSessions(page);
    await dialog
      .getByRole("button", { name: "ほかのセッションをすべてログアウト…" })
      .click();

    // 押した時点では送らない。失うものを読ませてから訊く（中核思想 3）。
    const confirm = dialog.getByRole("region", {
      name: "ほかの 2 件のセッションをログアウトしますか",
    });
    await expect(confirm).toBeFocused();
    await expect(confirm).toContainText(
      "ほかのブラウザや端末は、次の操作でログインを求められます。",
    );
    await expect(confirm).toContainText(
      "そこで保存していない変更は保存できなくなります。",
    );
    expect(sent()).toBe(0);

    const request = page.waitForRequest(
      (req) =>
        req.method() === "DELETE" &&
        new URL(req.url()).pathname === "/api/auth/sessions/others",
    );
    await confirm.getByRole("button", { name: "ログアウトする" }).click();
    await request;

    // 引き直さずに手元から外す。残るのはこのブラウザだけ。
    const rows = dialog.getByRole("listitem");
    await expect(rows).toHaveCount(1);
    await expect(rows.nth(0)).toContainText("このブラウザ");
    await expect(dialog).toContainText("ほかにログインしているセッションはありません。");
    await expect(confirm).toHaveCount(0);
    // 押したボタンも確認を開いたボタンも消える。焦点は閉じる口へ移す。
    await expect(dialog.getByRole("button", { name: "閉じる" })).toBeFocused();
    expect(sent()).toBe(1);

    // 閉じたら、メニューを開くボタンへ焦点を戻す。押した項目はしまったメニューの中。
    await dialog.getByRole("button", { name: "閉じる" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: "Octo Cat" })).toBeFocused();
  });

  test("やめたら何も送らず、確認を開いたボタンへ焦点を戻す", async ({ page }) => {
    await installApi(page, signedInMock());
    const sent = countLogoutOthers(page);
    await page.goto("/");

    const dialog = await openSessions(page);
    const trigger = dialog.getByRole("button", {
      name: "ほかのセッションをすべてログアウト…",
    });
    await trigger.click();
    await dialog.getByRole("button", { name: "やめる" }).click();

    await expect(trigger).toBeFocused();
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    expect(sent()).toBe(0);
  });

  test("開くたびに引き直す", async ({ page }) => {
    const mock = signedInMock();
    await installApi(page, mock);
    await page.goto("/");

    let dialog = await openSessions(page);
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    await dialog.getByRole("button", { name: "閉じる" }).click();

    // ほかのブラウザでログアウトした。前に開いたときの一覧は古い。
    mock.authSessions = {
      status: 200,
      body: { sessions: authSessions().sessions.filter((s) => s.current) },
    };
    dialog = await openSessions(page);
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await expect(dialog).toContainText("ほかにログインしているセッションはありません。");
    await expect(
      dialog.getByRole("button", { name: "ほかのセッションをすべてログアウト…" }),
    ).toHaveCount(0);
  });

  test("断られたら理由を出し、一覧と確認を残す", async ({ page }) => {
    const mock = signedInMock();
    mock.logoutOthersError = {
      status: 403,
      body: { code: "cross_site_rejected", error: "cross-site request rejected" },
    };
    await installApi(page, mock);
    await page.goto("/");

    const dialog = await openSessions(page);
    await dialog
      .getByRole("button", { name: "ほかのセッションをすべてログアウト…" })
      .click();
    await dialog.getByRole("button", { name: "ログアウトする" }).click();

    await expect(dialog.getByRole("alert")).toContainText(
      "ほかのセッションをログアウトできませんでした",
    );
    // サーバーは何も変えていない。一覧を残し、押し直せるように確認も残す。
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    await expect(dialog.getByRole("button", { name: "ログアウトする" })).toBeVisible();
  });

  test("切れたか分からなければ、一覧を読み直してから押し直させる", async ({ page }) => {
    const mock = signedInMock();
    mock.logoutOthersError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    const sent = countLogoutOthers(page);
    await page.goto("/");

    const dialog = await openSessions(page);
    await dialog
      .getByRole("button", { name: "ほかのセッションをすべてログアウト…" })
      .click();
    // サーバーは切り終えてから 500 を返した。
    mock.authSessions = {
      status: 200,
      body: { sessions: authSessions().sessions.filter((s) => s.current) },
    };
    await dialog.getByRole("button", { name: "ログアウトする" }).click();

    await expect(dialog.getByRole("alert")).toContainText(
      "ほかのセッションをログアウトできませんでした",
    );
    // 読み直した一覧が答え。切れていたので、押し直す口は出ない。
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await expect(dialog).toContainText("ほかにログインしているセッションはありません。");
    await expect(dialog.getByRole("button", { name: "ログアウトする" })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "閉じる" })).toBeFocused();
    expect(sent()).toBe(1);
  });

  test("切れたか分からず読み直しも失敗したら、読み直す口だけを残す", async ({ page }) => {
    const mock = signedInMock();
    await installApi(page, mock);
    const sent = countLogoutOthers(page);
    await page.goto("/");

    const dialog = await openSessions(page);
    await dialog
      .getByRole("button", { name: "ほかのセッションをすべてログアウト…" })
      .click();
    // 応答が届かず、読み直しも通らない。
    await page.route(
      (url) => url.pathname === "/api/auth/sessions/others",
      (route) => route.abort("connectionreset"),
    );
    mock.authSessions = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await dialog.getByRole("button", { name: "ログアウトする" }).click();

    await expect(dialog.getByRole("alert")).toHaveCount(2);
    await expect(dialog.getByRole("alert").nth(0)).toContainText(
      "ほかのセッションをログアウトできませんでした",
    );
    await expect(dialog.getByRole("alert").nth(1)).toContainText(
      "セッションの一覧を読めませんでした",
    );
    // 一覧を確かめられるまで押し直させない。
    await expect(dialog.getByRole("button", { name: "ログアウトする" })).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "ほかのセッションをすべてログアウト…" }),
    ).toHaveCount(0);
    expect(sent()).toBe(1);

    mock.authSessions = { status: 200, body: authSessions() };
    await dialog.getByRole("button", { name: "読み直す" }).click();
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });

  test("切るのを待つあいだに開き直しても、切れた結果を一覧に出す", async ({ page }) => {
    const mock = signedInMock();
    await installApi(page, mock);
    // 切る応答を止めておく。開き直した一覧は、切る前のものを読む。
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => url.pathname === "/api/auth/sessions/others",
      async (route) => {
        await held;
        mock.authSessions = {
          status: 200,
          body: { sessions: authSessions().sessions.filter((s) => s.current) },
        };
        await route.fulfill({ status: 204, body: "" });
      },
    );
    await page.goto("/");

    let dialog = await openSessions(page);
    await dialog
      .getByRole("button", { name: "ほかのセッションをすべてログアウト…" })
      .click();
    await dialog.getByRole("button", { name: "ログアウトする" }).click();
    await dialog.getByRole("button", { name: "閉じる" }).click();
    await expect(dialog).toBeHidden();

    dialog = await openSessions(page);
    await expect(dialog.getByRole("listitem")).toHaveCount(3);

    release();
    await expect(dialog.getByRole("listitem")).toHaveCount(1);
    await expect(dialog).toContainText("ほかにログインしているセッションはありません。");
  });

  test("ほかのセッションが無くても、開いたまま読み直せる", async ({ page }) => {
    const mock = signedInMock();
    mock.authSessions = {
      status: 200,
      body: { sessions: authSessions().sessions.filter((s) => s.current) },
    };
    await installApi(page, mock);
    await page.goto("/");

    const dialog = await openSessions(page);
    await expect(dialog).toContainText("ほかにログインしているセッションはありません。");

    // ほかのブラウザでログインした。
    mock.authSessions = { status: 200, body: authSessions() };
    await dialog.getByRole("button", { name: "読み直す" }).click();
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    await expect(
      dialog.getByRole("button", { name: "ほかのセッションをすべてログアウト…" }),
    ).toBeVisible();
  });

  test("一覧を読めなければ理由を出す", async ({ page }) => {
    const mock = signedInMock();
    mock.authSessions = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await installApi(page, mock);
    await page.goto("/");

    const dialog = await openSessions(page);
    await expect(dialog.getByRole("alert")).toContainText(
      "セッションの一覧を読めませんでした",
    );
    await expect(dialog.getByRole("listitem")).toHaveCount(0);
    await expect(
      dialog.getByRole("button", { name: "ほかのセッションをすべてログアウト…" }),
    ).toHaveCount(0);

    // 開き直さなくても読み直せる。
    mock.authSessions = { status: 200, body: authSessions() };
    await dialog.getByRole("button", { name: "読み直す" }).click();
    await expect(dialog.getByRole("listitem")).toHaveCount(3);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
  });
});
