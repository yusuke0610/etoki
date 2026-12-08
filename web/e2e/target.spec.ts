import { expect, test, type Page } from "@playwright/test";

import type { BoardDetail, BoardWithFiles, ErrorResponse } from "../src/api/types";
import { holdBoardDetail, holdSetTarget, installApi } from "./helpers/api";
import { summarize } from "./helpers/boardData";
import {
  annotationCard,
  annotationDetail,
  backToList,
  chooseFromMenu,
  chooseTarget,
  confirmProject,
  drawRectangle,
  interpret,
  openBoard,
  openBoardMenu,
  openBoardWithMock,
  picker,
  saveScene,
  startNewBoard,
} from "./helpers/board";
import {
  ANNOTATION_IDS,
  BOARD_ID,
  BOARD_NAME,
  baseMock,
  board,
  repositories,
  unselectedBoard,
} from "./helpers/fixtures";

const UNSELECTED_NAME = "作成先未選択のブレスト";
const OTHER_NAME = "決済まわりのブレスト";

/** 作成先が未選択のボードを 1 枚足したモック。 */
function withUnselected() {
  const mock = baseMock();
  const board = unselectedBoard();

  mock.boards = [summarize(board), ...mock.boards];
  mock.details[board.id] = board;
  mock.annotations[board.id] = [];

  return mock;
}

/** 開いているボードを取り直す要求か。「やめる」の取り直しを待つのに使う。 */
function isBoardDetail(r: { method(): string; url(): string }): boolean {
  return r.method() === "GET" && new URL(r.url()).pathname === `/api/boards/${BOARD_ID}`;
}

/** 一覧からボードを開く。キャンバスが出ないので openBoard は使えない。 */
async function openUnselected(page: Page): Promise<void> {
  await page
    .locator(".board-list")
    .getByRole("button", { name: UNSELECTED_NAME })
    .click();
  await expect(
    page.getByRole("heading", { name: UNSELECTED_NAME, level: 1 }),
  ).toBeVisible();
}

test.describe("作成先の選択", () => {
  // 「ボードに入る → 対象リポジトリ選択 → ブレスト開始」。選ぶまでキャンバスを
  // 出さない。既存 DB からの移行もこの入口を通る（ADR 0014）。
  test("作成先が未選択なら、キャンバスの前にリポジトリ選択が出る", async ({ page }) => {
    await installApi(page, withUnselected());
    await page.goto("/");
    await openUnselected(page);

    await expect(page.getByRole("heading", { name: "リポジトリ" })).toBeVisible();
    await expect(page.locator(".excalidraw canvas")).toHaveCount(0);
  });

  // 切れると: 未選択のボードを開いた人が、選ぶ以外に出る手段を失う。未選択の
  // うちはキャンバスを出さないので戻る先が無く、以前はサイドバーから逃げられて
  // いたが、一覧が別の画面になった（ADR 0064）いま、ここが唯一の出口になる。
  test("作成先が未選択でも、選ばずに一覧へ戻れる", async ({ page }) => {
    const mock = await installApi(page, withUnselected());
    await page.goto("/");
    await openUnselected(page);

    await picker(page).getByRole("button", { name: "やめる" }).click();

    await expect(
      page.getByRole("heading", { name: "ボード", exact: true, level: 2 }),
    ).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
    // 引き返しただけで作成先は決まっていない。戻る途中で何かを選んでいたら、
    // 次に開いたときにブレストへ進んでしまう。
    expect(mock.details[unselectedBoard().id]?.projectId).toBe("");
  });

  // 利用者が選ぶのはリポジトリだが、保存するのはそこに紐づく Project。
  // draft issue はリポジトリではなく Project に属するため 2 段になる。
  test("リポジトリを選ぶと、そのリポジトリのプロジェクトが出る", async ({ page }) => {
    await installApi(page, withUnselected());
    await page.goto("/");
    await openUnselected(page);

    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();

    await expect(
      page.getByRole("heading", { name: "acme/web のプロジェクト" }),
    ).toBeVisible();
    await expect(
      picker(page).getByRole("button", { name: "#1 ロードマップ" }),
    ).toBeVisible();
    await expect(
      picker(page).getByRole("button", { name: "#4 技術的負債" }),
    ).toBeVisible();
  });

  test("プロジェクトを選ぶとブレストに進み、作成先が見えている", async ({ page }) => {
    await installApi(page, withUnselected());
    await page.goto("/");
    await openUnselected(page);

    await chooseTarget(page, /acme\/web/, "#1 ロードマップ");

    await expect(page.locator(".excalidraw canvas").first()).toBeVisible();
    // どこに作られるのかは常に見えている必要がある。作った draft issue は
    // 取り消せない。
    // **Project まで書く**（#217）。リポジトリ名だけでは作る先が決まらない。
    await expect(page.locator(".badge-target")).toHaveText("acme/web › #1 ロードマップ");
  });

  // 作成に要るフィールドは、選んだときに 1 度だけ確かめて見せる（ADR 0088）。
  // 切れると: 足りないと分かるのが作成を押したとき（いちばん手間をかけた後）に
  // 戻る（#292）。
  test.describe("選んだ Project のフィールド", () => {
    test("一覧を出しただけでは確かめず、選んだ Project だけを確かめる", async ({
      page,
    }) => {
      const mock = withUnselected();
      await installApi(page, mock);
      await page.goto("/");
      await openUnselected(page);
      await picker(page)
        .getByRole("button", { name: /acme\/web/ })
        .click();
      await expect(
        picker(page).getByRole("button", { name: "#4 技術的負債" }),
      ).toBeVisible();
      expect(mock.projectFieldsRequests ?? []).toEqual([]);

      const requested = page.waitForRequest(
        (r) =>
          r.method() === "GET" &&
          new URL(r.url()).pathname === "/api/github/projects/PVT_1/fields",
      );
      await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();
      await requested;

      await expect(
        picker(page).getByText("作成に要るフィールドが揃っています"),
      ).toBeVisible();
      await expect(
        picker(page).getByRole("button", { name: "#1 ロードマップ" }),
      ).toHaveAttribute("aria-pressed", "true");
      // 選んだだけでは確定しない。確定は別のボタン。
      await expect(page.locator(".excalidraw canvas")).toHaveCount(0);
      expect(mock.projectFieldsRequests).toEqual(["PVT_1"]);
    });

    test("足りないものだけを並べ、名前は出さず、そのまま確定できる", async ({ page }) => {
      const mock = withUnselected();
      mock.projectFields = {
        PVT_1: {
          status: 200,
          body: {
            projectId: "PVT_1",
            status: "missing",
            missingFields: ["kind_issue", "parent"],
          },
        },
      };
      await installApi(page, mock);
      await page.goto("/");
      await openUnselected(page);
      await picker(page)
        .getByRole("button", { name: /acme\/web/ })
        .click();
      await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();

      const notice = picker(page).getByRole("status");
      await expect(notice).toContainText(
        "種別を表す単一選択のフィールド（選択肢 issue）と、親を表すテキストのフィールドがありません",
      );
      // 足りているもの（選択肢 epic）は並べない。
      await expect(notice).not.toContainText("epic");
      // 名前は設定で変わるので写さない（ADR 0083 と同じ理由）。
      await expect(notice).not.toContainText("Kind");
      await expect(notice).not.toContainText("Parent");

      // **結果で確定を止めない**（中核思想 3）。
      const confirm = picker(page).getByRole("button", { name: "この Project にする" });
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page.locator(".badge-target")).toHaveText(
        "acme/web › #1 ロードマップ",
      );
    });

    test("確かめられなければ、どちらとも言わず、そのまま確定できる", async ({ page }) => {
      const mock = withUnselected();
      mock.projectFields = {
        PVT_1: {
          status: 200,
          body: { projectId: "PVT_1", status: "unknown", missingFields: [] },
        },
      };
      await installApi(page, mock);
      await page.goto("/");
      await openUnselected(page);
      await picker(page)
        .getByRole("button", { name: /acme\/web/ })
        .click();
      await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();

      const notice = picker(page).getByRole("status");
      await expect(notice).toContainText("確かめられませんでした");
      await expect(notice).not.toContainText("揃っています");
      await expect(notice).not.toContainText("ありません");

      await confirmProject(page);
      await expect(page.locator(".badge-target")).toHaveText(
        "acme/web › #1 ロードマップ",
      );
    });

    // 切れると: 問い合わせが返らない（通信の失敗）だけで確定できなくなるか、
    // 確かめていないのに揃っている・足りないと出る。
    test("問い合わせ自体が失敗しても、確かめられなかったと出して確定できる", async ({
      page,
    }) => {
      await installApi(page, withUnselected());
      await page.route(
        (url) => url.pathname === "/api/github/projects/PVT_1/fields",
        (route) => route.abort(),
      );
      await page.goto("/");
      await openUnselected(page);
      await picker(page)
        .getByRole("button", { name: /acme\/web/ })
        .click();
      await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();

      await expect(picker(page).getByRole("status")).toContainText(
        "確かめられませんでした",
      );
      await confirmProject(page);
      await expect(page.locator(".badge-target")).toHaveText(
        "acme/web › #1 ロードマップ",
      );
    });

    // 切れると: 選び直す前の Project の結果が遅れて着き、いま選んでいる Project に
    // 「足りない」と出る。
    test("選び直したら、前に選んだ Project の結果を出さない", async ({ page }) => {
      const mock = withUnselected();
      mock.projectFields = {
        PVT_1: {
          status: 200,
          body: { projectId: "PVT_1", status: "missing", missingFields: ["parent"] },
        },
      };
      await installApi(page, mock);
      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        (url) => url.pathname === "/api/github/projects/PVT_1/fields",
        async (route) => {
          await held;
          await route.fallback();
        },
      );
      await page.goto("/");
      await openUnselected(page);
      await picker(page)
        .getByRole("button", { name: /acme\/web/ })
        .click();

      await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();
      await picker(page).getByRole("button", { name: "#4 技術的負債" }).click();
      await expect(picker(page).getByRole("status")).toContainText("揃っています");

      const arrived = page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/api/github/projects/PVT_1/fields",
      );
      release();
      await arrived;
      await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

      await expect(picker(page).getByRole("status")).toContainText("揃っています");
      await expect(picker(page).getByRole("heading", { level: 2 }).last()).toContainText(
        "#4 技術的負債",
      );
    });
  });

  // 1 件しか無くても自動で確定しない。作成先は取り返しがつかないので、
  // システムが決めず開発者に選ばせる（中核思想 3）。
  test("プロジェクトが 1 件でも自動では選ばれない", async ({ page }) => {
    const mock = withUnselected();
    mock.projects["acme/web"] = {
      status: 200,
      body: [
        {
          id: "PVT_only",
          number: 1,
          title: "唯一のプロジェクト",
          url: "https://github.com/orgs/acme/projects/1",
        },
      ],
    };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();

    await expect(
      page.getByRole("button", { name: "#1 唯一のプロジェクト" }),
    ).toBeVisible();
    await expect(page.locator(".excalidraw canvas")).toHaveCount(0);
  });

  // 権限不足と「本当に 1 つも無い」は API からは区別できない。両方書く。
  test("リポジトリが 0 件なら、権限を確かめるよう案内する", async ({ page }) => {
    const mock = withUnselected();
    mock.repositories = { status: 200, body: { repositories: [], truncated: false } };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);

    await expect(page.getByText("リポジトリが 1 つも見つかりませんでした")).toBeVisible();
    await expect(
      page.getByText(
        "etoki に設定した PAT に、repo の read 権限があるかを確認してください",
      ),
    ).toBeVisible();
  });

  // 切れると: 見ていない範囲が残っているのに「権限を確認してください」と案内し、
  // 確認しても何も出てこないところへ送ることになる（ADR 0054）。打ち切りの空と
  // 取り切った空は、打ち手が違う。
  test("打ち切ったうえで 0 件なら、権限ではなく範囲の話にする", async ({ page }) => {
    const mock = withUnselected();
    mock.repositories = { status: 200, body: { repositories: [], truncated: true } };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);

    await expect(
      page.getByText("見た範囲にはリポジトリがありませんでした"),
    ).toBeVisible();
    // 権限の案内は出さない。
    await expect(page.getByText("リポジトリが 1 つも見つかりませんでした")).toBeHidden();
  });

  // 候補を取り切っていないことを画面に出す（ADR 0054）。黙って切ると、目当てが
  // 出ない利用者は「権限が無い」「見た範囲の外」を区別できず、見当違いの設定を
  // 疑うことになる（中核思想 3）。
  test("一覧を打ち切ったら、その旨を出す", async ({ page }) => {
    const mock = withUnselected();
    mock.repositories = { status: 200, body: { ...repositories(), truncated: true } };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);

    await expect(page.getByText("一覧を打ち切っています")).toBeVisible();
  });

  // 打ち切っていないときに出すと、常に出しているのと変わらない。
  test("取り切っていれば、打ち切りの知らせは出さない", async ({ page }) => {
    await installApi(page, withUnselected());
    await page.goto("/");
    await openUnselected(page);

    await expect(picker(page).getByRole("button", { name: /acme\/web/ })).toBeVisible();
    await expect(page.getByText("一覧を打ち切っています")).toBeHidden();
  });

  // 500 件の平らなリストから目で探すのはつらい（#150）。**絞るのは手元だけ。**
  // 打ち切りの外は問い合わせ直しても出てこない。
  //
  // picker の中だけを見る。一覧が同じ画面にあったころは木にも同じ `acme/web` が
  // 出て（ADR 0019）、page 直下で引くと絞っても消えない木のほうに当たった。
  test("名前の一部でリポジトリを絞れる", async ({ page }) => {
    await installApi(page, withUnselected());
    await page.goto("/");
    await openUnselected(page);

    await expect(picker(page).getByRole("button", { name: /acme\/web/ })).toBeVisible();
    await expect(picker(page).getByRole("button", { name: /acme\/api/ })).toBeVisible();

    await page.getByLabel("名前で絞り込む").fill("api");

    await expect(picker(page).getByRole("button", { name: /acme\/api/ })).toBeVisible();
    await expect(picker(page).getByRole("button", { name: /acme\/web/ })).toHaveCount(0);

    // 当てはまるものが無いときは、権限の案内と言い分ける。直す場所が違う。
    await page.getByLabel("名前で絞り込む").fill("存在しない");
    await expect(page.getByText("に当てはまるリポジトリはありません")).toBeVisible();
    await expect(page.getByText("リポジトリが 1 つも見つかりませんでした")).toBeHidden();
  });

  // 切れると: 候補は書ける Project に絞っているのに「無い」とだけ言い、読める
  // だけの Project を持つ人に作る必要の無いものを作りにいかせる（#293）。
  // 無いのか書けないのかは区別できないので、両方を言う（ADR 0017）。
  test("Project が 0 件なら、無いか書く権限が無いかの両方を言う", async ({ page }) => {
    const mock = withUnselected();
    mock.projects["acme/web"] = { status: 200, body: [] };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();

    await expect(picker(page).getByText("紐づく Project が無いか")).toBeVisible();
    await expect(picker(page).getByText("書く権限がありません")).toBeVisible();
  });

  // 切れると: fine-grained PAT で個人アカウントの Project を辿って拒まれたのに、
  // リポジトリの権限を見直すよう案内する。見直しても直らない（#293）。
  test("Project の取得を拒まれたら、権限と個人アカウントの両方を言う", async ({
    page,
  }) => {
    const mock = withUnselected();
    mock.projects["acme/web"] = {
      status: 403,
      body: {
        code: "forbidden_project",
        error:
          "etoki: forbidden: github graphql: FORBIDDEN: Resource not accessible by personal access token",
      },
    };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();

    const alert = page.getByRole("alert");
    await expect(alert).toContainText("プロジェクトを取得できませんでした");
    await expect(alert).toContainText("書く権限が無いか");
    await expect(alert).toContainText("classic PAT の project スコープが要ります");
    // 作成で拒まれたときの文（リポジトリの権限だけを言う）は出さない。
    await expect(alert).not.toContainText("リポジトリの権限を確かめてください");
    // 取れなかったのに読み込み中と出し続けない。
    await expect(picker(page).getByText("読み込み中…")).toHaveCount(0);
  });

  test("リポジトリの取得に失敗したら、選択画面にその旨を出す", async ({ page }) => {
    const mock = withUnselected();
    mock.repositories = {
      status: 502,
      body: { code: "github_unavailable", error: "github api: 401: Bad credentials" },
    };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);

    await expect(page.getByRole("alert")).toContainText(
      "リポジトリを取得できませんでした",
    );
  });

  // 選択画面に移るとキャンバスごと外れ、未保存の編集は失われる。黙って捨てない。
  test("未保存の変更があるうちは作成先を変更できない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    // 口はメニューの中にある（ADR 0065）。描く・保存するあいだは閉じておく。
    // 開いたまま外を押すと、その 1 回はメニューを閉じるのに使われる。
    const change = page.getByRole("button", { name: "作成先を変更" });
    await openBoardMenu(page);
    await expect(change).toBeEnabled();
    await page.keyboard.press("Escape");

    await drawRectangle(page);

    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    const menu = await openBoardMenu(page);
    await expect(change).toBeDisabled();
    // 押せない理由は本文として出す。title に隠すと、ホバーできない利用者と
    // 読み上げには届かない（disabled なボタンにはフォーカスも当たらない）。
    await expect(menu.getByText("保存してから作成先を変更できます")).toBeVisible();
    await page.keyboard.press("Escape");

    await saveScene(page);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await openBoardMenu(page);
    await expect(change).toBeEnabled();
  });

  // 固定済みでも API を直接叩けば 409 が返る。画面はその理由を黙って
  // 飲み込まず、選択画面に出す。
  test("設定が拒否されたら、選択画面に理由を出す", async ({ page }) => {
    const mock = withUnselected();
    mock.setTargetError = {
      status: 409,
      body: {
        code: "target_locked",
        error: "etoki: board target is locked: board-unselected",
      },
    };

    await installApi(page, mock);
    await page.goto("/");
    await openUnselected(page);

    await chooseTarget(page, /acme\/web/, "#1 ロードマップ");

    await expect(page.getByRole("alert")).toContainText("作成先を設定できませんでした");
    // 失敗したのだからブレストには進ませない。
    await expect(page.locator(".excalidraw canvas")).toHaveCount(0);
  });

  test("固定前は作成先を選び直せる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await chooseFromMenu(page, "作成先を変更");
    await expect(page.getByRole("heading", { name: "リポジトリ" })).toBeVisible();

    await picker(page)
      .getByRole("button", { name: /acme\/api/ })
      .click();
    await expect(
      page.getByText("書き込める Projects v2 が紐づいていません"),
    ).toBeVisible();

    // やめればブレストに戻れる。未選択のときは戻る先が無いので出さない。
    await page.getByRole("button", { name: "やめる" }).click();
    await expect(page.locator(".excalidraw canvas").first()).toBeVisible();
  });

  // 切れると: 選択画面のあいだキャンバスは外れていて、戻ると作り直される。
  // 開いた時点のシーンと版で作り直すと、開いてから保存したものが画面から消え、
  // 次の保存は自分の保存と食い違って 409 になる（#241）。「別のタブか端末で先に
  // 保存されました」と出るので、案内まで嘘になる。
  test("選び直しをやめて戻っても、開いてから保存したものが残り、続けて保存できる", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());

    await drawRectangle(page);
    await saveScene(page);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    await chooseFromMenu(page, "作成先を変更");
    await picker(page).getByRole("button", { name: "やめる" }).click();
    await expect(page.locator(".excalidraw canvas").first()).toBeVisible();

    await drawRectangle(page);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await saveScene(page);

    // 409 なら「別のタブか端末で先に保存されました」が出て、未保存も残る。
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByRole("alert")).toHaveCount(0);

    // **戻る前に保存した矩形が、戻った後の保存にも載っている。** 「保存できた」
    // だけを見ると、開いた時点のシーンに版だけ合わせた実装でも通る。
    const saved = JSON.parse(mock.details[BOARD_ID]?.scene ?? "{}") as {
      elements: { type: string }[];
    };
    expect(saved.elements.filter((el) => el.type === "rectangle")).toHaveLength(2);
  });

  // 切れると: 取り直せなかったときに、開いた時点のシーンで作り直して戻る形に
  // 落ちると #241 がそのまま残る。選択画面に留まり、押し直せば戻れる。
  test("選び直しをやめて戻るときにボードを取れなければ、選択画面に残る", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());
    await chooseFromMenu(page, "作成先を変更");

    // 開いた後に登録したこちらが先に当たる。
    let failing = true;
    await page.route(
      (url) => url.pathname === `/api/boards/${BOARD_ID}`,
      async (route) => {
        if (failing && route.request().method() === "GET") {
          await route.fulfill({
            status: 500,
            json: { code: "internal", error: "boom" } satisfies ErrorResponse,
          });
          return;
        }
        await route.fallback();
      },
    );

    await picker(page).getByRole("button", { name: "やめる" }).click();

    await expect(page.getByRole("alert")).toContainText("ボードを開けませんでした");
    await expect(picker(page)).toBeVisible();
    await expect(page.locator(".excalidraw canvas")).toHaveCount(0);
    expect(new URL(page.url()).search).toBe(`?board=${BOARD_ID}&picking=1`);

    failing = false;
    await picker(page).getByRole("button", { name: "やめる" }).click();
    await expect(page.locator(".excalidraw canvas").first()).toBeVisible();
    expect(new URL(page.url()).search).toBe(`?board=${BOARD_ID}`);
  });

  // 切れると: 「やめる」の取り直しは待ちを挟むので、そのあいだに作成先を決め
  // られる。設定より前に読んだボードが遅れて届くと、決めたはずの作成先が前の
  // ものに戻って見える。サーバーはもう変わっているので、画面だけが違う先を指す。
  test("「やめる」の取り直しを待つあいだに作成先を決めたら、決めた作成先が残る", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await chooseFromMenu(page, "作成先を変更");
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();
    const other = picker(page).getByRole("button", { name: "#4 技術的負債" });
    await expect(other).toBeVisible();

    // 「やめる」の取り直しだけを、読んだ時点の本文のまま止める。
    // **`fallback` で通さない。** 通すと着いた時点（設定の後）のボードが返り、
    // 古い応答が着く並びを作れない。**止めるのは 1 本目だけ。** 設定のあとの
    // 取り直しまで止めると、決めた作成先がいつまでも出ない。
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = false;
    await page.route(
      (url) => url.pathname === `/api/boards/${BOARD_ID}`,
      async (route) => {
        if (route.request().method() !== "GET" || holding) {
          await route.fallback();
          return;
        }
        holding = true;
        const detail = mock.details[BOARD_ID];
        if (!detail) throw new Error("開いたボードがモックに無い");
        const before = {
          ...detail,
          files: mock.files[BOARD_ID] ?? {},
        } satisfies BoardWithFiles;
        await held;
        await route.fulfill({ json: before });
      },
    );

    const requested = page.waitForRequest(isBoardDetail);
    await picker(page).getByRole("button", { name: "やめる" }).click();
    await requested;

    await other.click();
    await confirmProject(page);
    await expect(page.locator(".badge-target")).toHaveText("acme/web › #4 技術的負債");

    // 設定のあとの取り直しはもう着いているので、ここで待てるのは止めた 1 本だけ。
    const arrived = page.waitForResponse((r) => isBoardDetail(r.request()));
    release();
    await arrived;
    // 応答を受けた処理が画面を変えるまでの間を置いてから、変わっていないことを
    // 見る（`url.spec.ts` の追い越しと同じ形）。
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));

    await expect(page.locator(".badge-target")).toHaveText("acme/web › #4 技術的負債");
  });

  // 切れると: 上と同じ取り直しが、設定の応答より先に着く並び。世代を進めるのが
  // 設定のあとの取り直しだけだと、この応答が通って選択画面が閉じ、変える前の
  // 作成先でキャンバスが作られる。あとから着く取り直しは同じ `key` なので
  // キャンバスを作り直さず、作成先と版だけが入れ替わる。
  test("「やめる」の取り直しが作成先の設定より先に着いても、選択画面に残り、決めた作成先で戻る", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());
    await chooseFromMenu(page, "作成先を変更");
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();
    const other = picker(page).getByRole("button", { name: "#4 技術的負債" });
    await expect(other).toBeVisible();

    // どちらも本文は `installApi` のものを、放した時点で返す。取り直しを先に
    // 放すので、こちらは設定より前のボード（前の作成先）を返す。
    let releaseDetail = (): void => {};
    await holdBoardDetail(
      page,
      BOARD_ID,
      new Promise<void>((resolve) => {
        releaseDetail = resolve;
      }),
    );
    let releaseTarget = (): void => {};
    await holdSetTarget(
      page,
      new Promise<void>((resolve) => {
        releaseTarget = resolve;
      }),
    );

    const requested = page.waitForRequest(isBoardDetail);
    await picker(page).getByRole("button", { name: "やめる" }).click();
    await requested;

    const setting = page.waitForRequest(
      (r) =>
        r.method() === "PUT" &&
        new URL(r.url()).pathname === `/api/boards/${BOARD_ID}/target`,
    );
    await other.click();
    await confirmProject(page);
    await setting;

    const arrived = page.waitForResponse((r) => isBoardDetail(r.request()));
    releaseDetail();
    await arrived;
    // 応答を受けた処理が画面を変えるまでの間を置いてから、変わっていないことを
    // 見る（上と同じ形）。
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await expect(picker(page)).toBeVisible();
    await expect(page.locator(".excalidraw canvas")).toHaveCount(0);

    releaseTarget();
    await expect(page.locator(".badge-target")).toHaveText("acme/web › #4 技術的負債");
    await expect(picker(page)).toHaveCount(0);
    expect(new URL(page.url()).search).toBe(`?board=${BOARD_ID}`);
  });

  // draft issue を 1 件でも作ると固定される。押せるのに 409 で断るより、
  // 押せないことを見せるほうが状態として正しい。
  test("固定済みなら変更ボタンを出さない", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };

    await openBoardWithMock(page, mock);

    // 口はメニューの中にある。**開いてから「無い」を見る。** 閉じたままだと
    // 出していても通る。
    const menu = await openBoardMenu(page);
    await expect(menu.getByRole("button", { name: "作成先を変更" })).toHaveCount(0);
    // 確定していることだけでなく、なぜ確定なのかも本文で読める必要がある。
    await expect(menu.getByText("作成先は確定（draft issue を作成済み）")).toBeVisible();
    await page.keyboard.press("Escape");
    // **確定しているという状態は、メニューを閉じていても読める**（#62）。
    // メニューの文は「作成先を変更」が無い理由で、閉じると消える。
    await expect(page.locator(".board-context")).toContainText("作成先は確定");
  });

  // 切れると: 最初の作成のあと、開き直すまで「作成先を変更」が押せたまま残る。
  // 押すとキャンバスが外れて選択画面に入り、選び直した先で 409 になる（#514、
  // ADR 0030 の「押す前に見せる」）。
  test("最初の draft issue を作ったら、開き直さずに作成先は確定になる", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());

    // 作る前は選び直せる。**開いてから見る。** 閉じたメニューの中身は DOM に無い。
    let menu = await openBoardMenu(page);
    await expect(menu.getByRole("button", { name: "作成先を変更" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".board-context")).not.toContainText("作成先は確定");

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    // 作成のあとにボードを取り直したかを数える。
    const reopened: string[] = [];
    page.on("request", (r) => {
      if (isBoardDetail(r)) reopened.push(r.url());
    });
    // **この注釈への作成が飛んだことも見る。** モックの作成の口はどの注釈にも
    // 同じ応答を返すので、完了の文だけでは違う注釈へ送っても通る。
    const created = page.waitForRequest(
      (r) =>
        r.method() === "POST" &&
        new URL(r.url()).pathname ===
          `/api/boards/${BOARD_ID}/annotations/${ANNOTATION_IDS.uncreated}/items`,
    );
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await created;
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();

    // 確定していることは、閉じたメニューの外の下の帯で読める（#62）。
    await expect(page.locator(".board-context")).toContainText("作成先は確定");
    menu = await openBoardMenu(page);
    await expect(menu.getByRole("button", { name: "作成先を変更" })).toHaveCount(0);
    await expect(menu.getByText("作成先は確定（draft issue を作成済み）")).toBeVisible();
    // 固定後も表示名は取り直せる（ADR 0037）。固定済みのメニューに切り替わっている。
    await expect(
      menu.getByRole("button", { name: "作成先の名前を取り直す" }),
    ).toBeVisible();
    // **ボードを取り直していない。** 固定は作成の応答で分かるので、画像を全部
    // 運ぶ開く口（ADR 0074）を 1 つの真偽値のために叩かない。
    expect(reopened).toEqual([]);
  });

  // 固定するのは作成先そのものであって、表示用のスナップショットではない
  // （ADR 0037）。GitHub 側で改名されたら、固定済みでも取り直せる。
  test("固定済みでも作成先の名前を取り直せる", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    mock.projects["acme/web"] = {
      status: 200,
      body: [
        {
          id: "PVT_1",
          number: 1,
          title: "改名後のロードマップ",
          url: "https://github.com/orgs/acme/projects/1",
        },
      ],
    };

    await openBoardWithMock(page, mock);

    await chooseFromMenu(page, "作成先の名前を取り直す");

    // 作成先そのものは固定されたまま。変更の口は出ない。押すとメニューは
    // 閉じるので、開き直してから見る。
    const menu = await openBoardMenu(page);
    await expect(menu.getByRole("button", { name: "作成先を変更" })).toHaveCount(0);
    await page.keyboard.press("Escape");

    // 一覧は作成先でまとめて見せる（ADR 0019）。取り直した名前が節の見出しに出る。
    // 一覧は別の画面なので戻って見る（ADR 0064）。
    await backToList(page);
    await expect(
      page
        .locator(".board-list")
        .getByRole("heading", { name: "acme/web › #1 改名後のロードマップ", level: 3 }),
    ).toBeVisible();
  });

  // 取り直しは GitHub と etoki の 2 往復ある。そのあいだに一覧へ戻って別の
  // ボードを開けるので、遅れて届いた応答をそのまま入れると、今開いているボードが
  // 外れる。移るときは confirmDiscard を通ってきているのに、その先で確認なしに
  // キャンバスが作り直される形になる。
  test("取り直しの応答が遅れて届いても、切り替えた先のボードを外さない", async ({
    page,
  }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    // 改名しておく。取り直しが届いたことを、一覧に出る名前で見分けるため。
    // 初めから出ている名前で見ると、一覧を引き直さない実装でも通る。
    mock.projects["acme/web"] = {
      status: 200,
      body: [
        {
          id: "PVT_1",
          number: 1,
          title: "改名後のロードマップ",
          url: "https://github.com/orgs/acme/projects/1",
        },
      ],
    };

    const other: BoardDetail = { ...board(), id: "board-2", name: OTHER_NAME };
    mock.boards = [...mock.boards, summarize(other)];
    mock.details[other.id] = other;
    mock.annotations[other.id] = [];

    await installApi(page, mock);

    // 取り直しの応答を握っておく。installApi の後に登録したこちらが先に
    // 当たり、fallback で本来の応答に落ちる。
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      (url) => /^\/api\/boards\/[^/]+\/target\/display$/.test(url.pathname),
      async (route) => {
        if (route.request().method() === "PUT") await held;
        await route.fallback();
      },
    );

    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await chooseFromMenu(page, "作成先の名前を取り直す");

    // 応答を握ったまま、一覧へ戻って別のボードへ移る。
    await backToList(page);
    await openBoard(page, OTHER_NAME);

    // **応答が反映されたところまで待ってから見る。** 着く前に見ると、反映
    // される前の画面を見て通ってしまう。反映すると一覧を引き直すので、その
    // 取得の応答を合図にする（ボードを開いても一覧は引き直さない）。
    const reloaded = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/boards" && r.request().method() === "GET",
    );
    release();
    await reloaded;

    // 開いているボードのほうは動かない。
    await expect(page.getByRole("heading", { name: OTHER_NAME, level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: BOARD_NAME, level: 1 })).toHaveCount(
      0,
    );

    // 一覧を引き直したことは、取り直した後の名前が節の見出しに出ることで見る
    // （ADR 0019）。
    await backToList(page);
    await expect(
      page
        .locator(".board-list")
        .getByRole("heading", { name: "acme/web › #1 改名後のロードマップ", level: 3 }),
    ).toBeVisible();
  });

  // GitHub 側から消えた（あるいは見えなくなった）。作成先は固定なので選び直しでは
  // 直せない。分かったことをそのまま出す（中核思想 3）。
  test("作成先の Project が見つからなければ、その旨を出す", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    mock.projects["acme/web"] = { status: 200, body: [] };

    await openBoardWithMock(page, mock);

    await chooseFromMenu(page, "作成先の名前を取り直す");

    await expect(page.getByRole("alert")).toContainText(
      "作成先の Project が GitHub 側で見つかりませんでした",
    );
  });

  // 固定（変えられない）と食い違い（開き直せば解ける）は別の打ち手なので、
  // code で分けてある（ADR 0034 / 0036）。
  test("作成先が食い違ったら、開き直すよう案内する", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    mock.refreshTargetDisplayError = {
      status: 409,
      body: { code: "target_mismatch", error: "etoki: board target does not match" },
    };

    await openBoardWithMock(page, mock);

    await chooseFromMenu(page, "作成先の名前を取り直す");

    await expect(page.getByRole("alert")).toContainText(
      "作成先が変わっています。ボードを開き直してください。",
    );
  });

  test("新しいボードは作成先の選択から始まる", async ({ page }) => {
    await installApi(page, baseMock());
    await page.goto("/");

    await startNewBoard(page, "決済まわり");

    await expect(page.getByRole("heading", { name: "リポジトリ" })).toBeVisible();
    await expect(page.locator(".excalidraw canvas")).toHaveCount(0);
  });
});
