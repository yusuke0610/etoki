import { expect, test, type Page } from "@playwright/test";

import {
  breakAnnotations,
  breakBoards,
  holdSave,
  installApi,
  rejectSaveBeforeEtoki,
} from "./helpers/api";
import { summarize } from "./helpers/boardData";
import {
  annotationCard,
  annotationDetail,
  chooseFromMenu,
  chooseTarget,
  confirmProject,
  drawRectangle,
  interpret,
  newBoardDialog,
  openAnnotationDetail,
  openBoard,
  openBoardMenu,
  openBoardWithMock,
  openPanelTab,
  pasteOnCanvas,
  picker,
  saveScene,
  startNewBoard,
  waitForBoard,
  openPremiseDialog,
  openUsageGuide,
} from "./helpers/board";
import {
  ANNOTATION_IDS,
  BOARD_ID,
  BOARD_NAME,
  annotations,
  authRequiredMock,
  baseMock,
  board,
  createdRun,
  drawElsewhere,
  editedOnGitHubConflict,
  historyRuns,
  interpretation,
  matchedInterpretationMock,
  mixedFramesMock,
  multiFrameMock,
  repositories,
  authSessions,
  signedIn,
  unavailableConflict,
  unselectedBoard,
} from "./helpers/fixtures";

/**
 * 主要な画面のスクリーンショットを撮る。
 *
 * 失敗時の証跡ではなく、変更を報告するときに添える成功時の画像を作るのが目的。
 * 期待値を持たないので、これ自体はリグレッションを検知しない。画面の約束を
 * 固定するのは他の spec の仕事。
 *
 * 出力先: web/e2e-output/screenshots/（gitignore 済み）
 */

const SHOT_DIR = "e2e-output/screenshots";

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, fullPage: false });
}

test.describe("スクリーンショット", () => {
  // 画像の大きさを揃える。テストごとに setViewportSize を書くと、1 つだけ
  // 違う大きさで撮られても気づけない（#156）。
  test.use({ viewport: { width: 1440, height: 900 } });

  test("主要な画面を撮る", async ({ page }) => {
    const mock = await installApi(page, baseMock());

    await page.goto("/");
    await page.locator(".board-list").waitFor();
    await shot(page, "01-boards-empty");

    await openBoard(page, BOARD_NAME);
    await shot(page, "02-board-states");

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();
    // 本文が読めることがこの画面の要点。本文は畳まずに出している（#201）ので、
    // 開く手順は要らない。作成は取り消せない（ADR 0009）。
    await shot(page, "03-interpretation");

    mock.annotations[BOARD_ID] = [
      {
        id: "frame-uncreated",
        name: "ログイン",
        granularity: "",
        interpretationInput: "input-frame-uncreated",
        state: "created",
        lastSyncedAt: "2026-08-05T10:00:00Z",
      },
    ];
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await detail.getByText("3 件を作成しました。").waitFor();
    // 結果は本文のいちばん上に出て、出たら寄せる（#513）。**ここで寄せない。**
    // 寄せると、押した直後に何が見えるかを撮れない。
    await shot(page, "04-created");

    // 作れた項目は選択が外れ、同じ解釈からは新規に作れない（ADR 0052）。
    // 選び直すと書き換えになることを、下書きの側で読める画面を撮る。
    await detail.getByLabel("1 件目を作成する").check();
    await detail.getByLabel("1 件目を作成する").scrollIntoViewIfNeeded();
    await shot(page, "04-created-draft");

    // 選び直した epic を送ると書き換えになる。書き換えた直後の結果と、下書きの
    // 印が「更新した」になった画面を撮る（#513）。
    mock.createItems = {
      status: 201,
      body: {
        runId: 8,
        createdAt: "2026-08-05T10:05:00Z",
        items: [
          {
            itemId: "PVTI_1",
            itemDatabaseId: 201,
            kind: "epic",
            title: "ログイン基盤",
            body: "入口をまとめる",
            localId: "e1",
            action: "updated",
            confirmed: true,
          },
        ],
      },
    };
    await detail.getByRole("button", { name: "GitHub で更新する" }).click();
    await detail.getByText("1 件を更新しました。").waitFor();
    await detail.locator(".badge-created", { hasText: "更新した" }).waitFor();
    await shot(page, "04-updated");
  });

  // changed の注釈に更新の出口ができた（ADR 0026）。何が書き換わり、何が
  // GitHub 側に取り残されるのかを、押す前に見せている画面を撮る。
  test("更新と取り残しの内訳を撮る", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.locator(".left-behind").scrollIntoViewIfNeeded();
    await shot(page, "19-update-and-left-behind");
  });

  // 書き換える前の差分と、GitHub で直されていた項目（ADR 0125）。前回 etoki が
  // 書いた内容との差分は畳んで出るので、開いてから撮る。直された項目は送って
  // 409 で止まったときにだけ出る。
  test("書き換える前の差分と、GitHub で直された項目を撮る", async ({ page }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: editedOnGitHubConflict() };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    const updating = detail.locator(".draft-item").filter({
      has: page.getByLabel("1 件目のタイトル"),
    });
    await updating.getByText("前回 etoki が書いた内容 → 今回送る内容").click();
    await updating.locator("details.update-diff[open] .line-diff").first().waitFor();
    await updating.scrollIntoViewIfNeeded();
    await shot(page, "69-update-diff");

    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
    await updating.locator(".github-edited").waitFor();
    await updating.locator(".github-edited").scrollIntoViewIfNeeded();
    await shot(page, "69-edited-on-github");
  });

  // 更新先が GitHub で issue に変換されていた（#434）。止まったところと、
  // 新しく作るに倒して「もう 1 つできる」と言っているところを撮る。
  test("issue に変換されていた更新先を撮る", async ({ page }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: unavailableConflict("converted") };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
    const updating = detail.locator(".draft-item").filter({
      has: page.getByLabel("1 件目のタイトル"),
    });
    await updating.locator(".github-gone").waitFor();
    await updating.scrollIntoViewIfNeeded();
    await shot(page, "70-draft-unavailable");

    await updating.getByLabel("1 件目を更新するか新しく作るか").selectOption("create");
    await updating
      .getByText("変換された issue とは別に、draft issue をもう 1 つ作ります。")
      .waitFor();
    await updating.scrollIntoViewIfNeeded();
    await shot(page, "70-create-beside-converted");
  });

  // 作る前に選び直せること、選び直した結果がどう見えるかを撮る（ADR 0024）。
  test("作るものを選び直した画面を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();

    // 親を外して子だけ戻した状態。構造が変わったことが出ているかを見る。
    await detail.getByLabel("1 件目を作成する").uncheck();
    await detail.getByLabel("2 件目を作成する").check();
    await shot(page, "17-interpretation-selected");

    // 1 件も選ばれていないと押せない。理由が読めるかを見る。
    await detail.getByLabel("2 件目を作成する").uncheck();
    // 理由が出るのを待ってから撮る。待たないと、まだ止まっていない画面が
    // 写る。
    await detail.getByText("作るものが 1 件も選ばれていません。").waitFor();
    await shot(page, "18-creation-blocked");
  });

  // 項目を足し、親の epic を付け替えた下書き（#436）。足した epic の下に足した
  // issue が入り、親を外した issue が親なしのまとまりへ移ったことを見る。
  test("項目を足して親を付け替えた下書きを撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByRole("button", { name: "項目を足す" }).click();
    await detail.getByLabel("4 件目のタイトル").fill("通知");
    await detail.getByLabel("4 件目の種別").selectOption("epic");
    await detail.getByRole("button", { name: "項目を足す" }).click();
    await detail.getByLabel("5 件目のタイトル").fill("ログインを知らせる");
    await detail
      .getByLabel("5 件目の親の epic")
      .selectOption({ label: "通知（4 件目）" });
    await detail.getByLabel("3 件目の親の epic").selectOption({ label: "なし" });
    await detail.getByText("作るもの（5 件を選択中）").waitFor();
    // 親を外した issue は末尾の「epic に属さない issue」へ移る。そこまで見せる。
    await detail.getByRole("button", { name: "項目を足す" }).scrollIntoViewIfNeeded();
    await shot(page, "71-draft-added-and-reparented");
  });

  // 途中で止まったあと、作れた epic の選択を外したまま残りの子を送る下書き
  // （ADR 0134）。子は「作成済みの epic の子として作られる」と言い、親なしとは言わない。
  test("作れた epic を書き換えずに子を送る下書きを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.createItems = {
      status: 201,
      body: {
        ...createdRun(),
        items: createdRun().items.slice(0, 1),
        incomplete: true,
        error: "github: rate limited",
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    const notice = detail
      .getByText(
        "作成済みの epic「ログイン基盤」の子として作られます。epic は書き換えません。",
      )
      .first();
    await notice.waitFor();
    await notice.scrollIntoViewIfNeeded();
    await shot(page, "92-draft-under-created-epic");
  });

  // 作るものは無い、という答え（ADR 0103）。作成の口の代わりに読みを言う。
  test("作るものは無いという答えを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.interpret = {
      status: 200,
      body: {
        ...interpretation(),
        summary: "ログインまわりの感想のメモで、作るタスクは見当たりませんでした。",
        items: [],
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByText(/作るものは無い、と読みました/).waitFor();
    await shot(page, "63-nothing-to-create");
  });

  // 開き直して戻した結果（ADR 0148）。カードの 1 行と、画像が一致しなかったときの
  // 文を撮る。
  test("開き直して戻した結果を撮る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await interpret(annotationCard(page, "ログイン"));
    await annotationDetail(page, "ログイン").getByLabel("1 件目のタイトル").waitFor();

    drawElsewhere(mock, ANNOTATION_IDS.uncreated);
    await page.reload();
    await waitForBoard(page, BOARD_NAME);
    await page.getByText("絵解いた結果があります。").waitFor();
    await shot(page, "96-restored-card");

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByText(/いまの絵と違うかもしれません/).waitFor();
    await shot(page, "97-restored-may-differ");
  });

  // 1 回の呼び出しを待つ上限に当たった時間切れ（#444）。鍵ではなく待つ上限を
  // 延ばすよう言い、設定の名前は畳んだ詳細に置く。詳細を開いて撮る。
  test("時間切れの案内を撮る", async ({ page }) => {
    const mock = baseMock();
    // 時間切れは始めたジョブの失敗で届く（202 のあとの `failed`）。始める時点の
    // 504 にすると、失敗したジョブの code と詳細を画面へ渡す経路を通らない。
    mock.interpretJobError = {
      code: "llm_timed_out",
      error:
        "etoki: llm call timed out (attempt 1): no response within 5m0s (the limit for one call): " +
        "call messages api: context deadline exceeded: set ETOKI_LLM_TIMEOUT to wait longer for one call",
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByText("待ちきれませんでした", { exact: false }).waitFor();
    await detail.getByText("詳細", { exact: true }).click();
    await detail.getByText("ETOKI_LLM_TIMEOUT", { exact: false }).waitFor();
    await shot(page, "91-llm-timed-out");
  });

  // 上流が待つ長さを名乗った混雑（#443、ADR 0130）。待つ長さを主文で言い、
  // サーバーの本文は畳んだ詳細のまま。ジョブの失敗で届く経路を通す。
  test("上流が名乗った待ち時間を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.interpretJobError = {
      code: "llm_overloaded",
      error:
        "etoki: llm upstream is busy (attempt 1): etoki: llm upstream is busy or failing: " +
        "messages api: 529 overloaded_error: Overloaded",
      retryAfterSeconds: 30,
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail
      .getByText("30 秒ほど待ってから試してください。", { exact: false })
      .waitFor();
    await shot(page, "93-llm-overloaded-wait");
  });

  // 複数フレームのとき、パネルの項目とキャンバスのフレームが対応して見える
  // ことを撮る（ADR 0022）。
  test("カードとフレームの対応を撮る", async ({ page }) => {
    await openBoardWithMock(page, multiFrameMock());

    // 寄せる口は詳細の「キャンバスで見る」。押すと詳細を閉じてフレームを選ぶ（#201）。
    const detail = await openAnnotationDetail(page, "絵2");
    await detail.getByRole("button", { name: "キャンバスで見る" }).click();
    // 寄せる動きはアニメーションする。終わる前に撮ると、途中の位置が写る。
    await page.waitForTimeout(1000);
    await shot(page, "16-frame-focused");
  });

  // 注釈にした frame と、ユーザーが自分の用途で使った frame は混在するのが
  // 前提（ルートの CLAUDE.md）。キャンバス上で見分けが付くかを撮る。
  test("注釈にした frame の印を撮る", async ({ page }) => {
    await openBoardWithMock(page, mixedFramesMock());
    await page.locator(".annotation-overlay-frame").first().waitFor();
    await shot(page, "20-annotation-marks");
  });

  // 絵にしたばかりの絵は、保存するまで一覧に出ない。数と並ぶ条件を出し、印の札は
  // 番号なしの「絵」になる（#517）。
  test("絵にしたばかりの絵の案内を撮る", async ({ page }) => {
    await openBoardWithMock(page, mixedFramesMock());
    await page
      .locator(".excalidraw canvas")
      .last()
      .click({ position: { x: 640, y: 120 } });
    await page.keyboard.press("ControlOrMeta+a");
    await page.getByRole("button", { name: /^メモ\s*を絵にする$/ }).click();
    await page.getByText(/保存していない絵が/).waitFor();
    await page
      .locator(".excalidraw canvas")
      .last()
      .click({ position: { x: 640, y: 120 } });
    await shot(page, "67-unsaved-annotation");
  });

  // 未保存でも絵解ける。押すと保存してから読むことを、押す前に案内する（#247）。
  test("未保存で絵解く前の案内を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByText("押すと保存してから読みます", { exact: false }).waitFor();
    await shot(page, "05-interpret-unsaved");
  });

  // ブレストに入る前の画面。作成先を選ばないとキャンバスが出ない（ADR 0014）。
  test("作成先の選択を撮る", async ({ page }) => {
    const mock = baseMock();
    const board = unselectedBoard();
    mock.boards = [summarize(board)];
    mock.details = { [board.id]: board };
    mock.annotations = { [board.id]: [] };

    await installApi(page, mock);

    await page.goto("/");
    await page.locator(".board-list").getByRole("button", { name: board.name }).click();
    await page.getByRole("heading", { name: "リポジトリ" }).waitFor();
    await shot(page, "05-target-repositories");

    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();
    await page.getByRole("button", { name: "#1 ロードマップ" }).waitFor();
    await shot(page, "06-target-projects");

    await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();
    await picker(page).getByText("作成に要るフィールドが揃っています").waitFor();
    await shot(page, "06-target-project-chosen");
    await confirmProject(page);
    await page.locator(".badge-target").waitFor();
    // バッジはキャンバスより先に出る。ここで待たないと Excalidraw の
    // 「Loading scene...」を撮ってしまい、報告に使えない画像になる。
    await page.locator(".excalidraw canvas").first().waitFor();
    await page.getByRole("heading", { name: "絵解いた", level: 2 }).waitFor();
    await shot(page, "07-target-selected");
  });

  // 候補を取り切っていない状態（ADR 0054）。打ち切りの知らせと絞り込みが
  // どちらも見えていることを、画像としても残す。
  test("打ち切った作成先の一覧を撮る", async ({ page }) => {
    const mock = baseMock();
    const target = unselectedBoard();
    mock.boards = [summarize(target)];
    mock.details = { [target.id]: target };
    mock.annotations = { [target.id]: [] };
    mock.repositories = { status: 200, body: { ...repositories(), truncated: true } };

    await installApi(page, mock);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/");
    await page.locator(".board-list").getByRole("button", { name: target.name }).click();
    await page.getByText("一覧を打ち切っています").waitFor();
    await shot(page, "20-target-truncated");
  });

  // 作成先の Project が出ない・取れないときの案内（#293）。0 件と、取得を
  // 拒まれたときで、どちらも原因を決めつけずに並べていることを残す。
  test("作成先の Project が出ない・取れない状態を撮る", async ({ page }) => {
    const mock = baseMock();
    const target = unselectedBoard();
    mock.boards = [summarize(target)];
    mock.details = { [target.id]: target };
    mock.annotations = { [target.id]: [] };
    mock.projects["acme/web"] = {
      status: 403,
      body: {
        code: "forbidden_project",
        error:
          "etoki: forbidden: github graphql: FORBIDDEN: Resource not accessible by personal access token",
      },
    };
    mock.projects["acme/api"] = { status: 200, body: [] };

    await installApi(page, mock);

    await page.goto("/");
    await page.locator(".board-list").getByRole("button", { name: target.name }).click();

    await picker(page)
      .getByRole("button", { name: /acme\/api/ })
      .click();
    await picker(page).getByText("紐づく Project が無いか").waitFor();
    await shot(page, "54-target-projects-empty");

    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();
    await page.getByRole("alert").waitFor();
    await shot(page, "55-target-projects-forbidden");
  });

  // 作成先を選んだときに、作成に要るフィールドが足りないと見せる（ADR 0088）。
  // 足りないものだけが並び、確定のボタンは止めていないことを残す。
  test("選んだ Project にフィールドが足りない状態を撮る", async ({ page }) => {
    const mock = baseMock();
    const target = unselectedBoard();
    mock.boards = [summarize(target)];
    mock.details = { [target.id]: target };
    mock.annotations = { [target.id]: [] };
    mock.projectFields = {
      PVT_1: {
        status: 200,
        body: {
          projectId: "PVT_1",
          status: "missing",
          missingFields: ["kind_issue", "parent"],
        },
      },
      PVT_2: {
        status: 200,
        body: { projectId: "PVT_2", status: "unknown", missingFields: [] },
      },
    };

    await installApi(page, mock);
    await page.goto("/");
    await page.locator(".board-list").getByRole("button", { name: target.name }).click();
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();

    await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();
    await picker(page).getByText("がありません", { exact: false }).waitFor();
    await shot(page, "58-target-fields-missing");

    await picker(page).getByRole("button", { name: "#4 技術的負債" }).click();
    await picker(page).getByText("確かめられませんでした", { exact: false }).waitFor();
    await shot(page, "59-target-fields-unknown");
  });

  // 固定済みでも表示名は取り直せる（ADR 0037）。確定していることと、名前だけは
  // 直せることが同じ場所で読める必要があるので撮る。
  test("固定済みの作成先と、名前の取り直しを撮る", async ({ page }) => {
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
    await shot(page, "21-target-locked");

    // 取り直しが反映されるまで待つ。待たずに撮ると、取り直す前の画面が写る。
    // 反映すると一覧を引き直すので、その取得の応答を合図にする。
    const reloaded = page.waitForResponse(
      (r) =>
        new URL(r.url()).pathname === "/api/boards" && r.request().method() === "GET",
    );
    await chooseFromMenu(page, "作成先の名前を取り直す");
    await reloaded;
    await shot(page, "22-target-display-refreshed");
  });

  // キャンバスのメニュー（ADR 0065）。たまに押す操作と、押せない理由の文
  // （ADR 0066）がここに入る。未保存にして、理由が出ている状態を撮る。
  test("キャンバスのメニューを撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);
    const menu = await openBoardMenu(page);
    await menu.getByText("保存してから作成先を変更できます").waitFor();
    await shot(page, "37-board-menu");
  });

  // 作成先が確定したボードのメニュー。「作成先を変更」の代わりに理由の文と
  // 「作成先の名前を取り直す」が並ぶ。**アイコンの付いた項目と理由の文の頭が
  // 揃って見えるか**を、上の 1 枚と並べて見る（#204）。
  test("作成先が確定したボードのメニューを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    await openBoardWithMock(page, mock);
    const menu = await openBoardMenu(page);
    await menu.getByText("作成先は確定（draft issue を作成済み）").waitFor();
    await shot(page, "37-board-menu-locked");
  });

  // 最初の draft issue を作った直後のメニューと下の帯（#514）。開き直さなくても
  // 「作成先は確定」に切り替わっていることを、作成の結果と同じ画面で見る。
  test("作成した直後に作成先が確定したメニューを撮る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    const detail = annotationDetail(page, "ログイン");
    await interpret(annotationCard(page, "ログイン"));
    // 作成後の取り直しで返る状態を先に差し替えておく。差し替えないと、作った
    // 注釈のカードが「未作成」のまま写る。
    mock.annotations[BOARD_ID] = (mock.annotations[BOARD_ID] ?? []).map((a) =>
      a.name === "ログイン"
        ? {
            ...a,
            state: "created",
            lastSyncedAt: "2026-08-05T10:00:00Z",
            items: createdRun().items,
          }
        : a,
    );
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await detail.getByText("3 件を作成しました。").waitFor();
    await page.locator(".board-context").getByText("作成先は確定").waitFor();
    const menu = await openBoardMenu(page);
    await menu.getByText("作成先は確定（draft issue を作成済み）").waitFor();
    await shot(page, "37-board-menu-locked-after-create");
  });

  // 押せない理由は title ではなく本文で出す。ホバーできない利用者と読み上げにも
  // 届く必要がある。見た目の話でもあるので撮る。
  test("作成先を変更できない状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);
    await page.getByText("未保存", { exact: true }).waitFor();
    await shot(page, "08-target-change-blocked");
  });

  // 別のタブか端末で先に保存された状態（ADR 0020）。上書きしなかったことと、この後どう
  // すればよいかが読める必要がある。
  test("保存が衝突した状態を撮る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    mock.details[BOARD_ID] = { ...board(), updatedAt: "2026-08-05T09:45:00Z" };
    await drawRectangle(page);
    await saveScene(page);
    await page.getByText("別のタブか端末で先に保存されました").waitFor();
    await shot(page, "15-save-conflict");
  });

  // 画面全体の失敗は、キャンバスの上に重ねた通知で出る（ADR 0058）。**キャンバス
  // が縮んでいないこと**と、2 つ重なっても両方読めることと、その場から押し直せる
  // ことを画像で見る。
  test("重なった失敗の通知を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), targetLocked: true };
    mock.saveSceneError = {
      status: 500,
      body: { code: "internal", error: "etoki: database is locked" },
    };
    mock.refreshTargetDisplayError = {
      status: 502,
      body: { code: "github_unavailable", error: "github: 502 Bad Gateway" },
    };
    await installApi(page, mock);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);
    await saveScene(page);
    await page.getByRole("alert").waitFor();
    await chooseFromMenu(page, "作成先の名前を取り直す");
    await expect(page.locator(".notifications").getByRole("alert")).toHaveCount(2);
    // 出るときのフェードが終わってから撮る。途中だと下が透けて、重なり方を
    // 読み違える。
    await page.evaluate(() =>
      Promise.all(
        [...document.querySelectorAll(".notification")].flatMap((el) =>
          el.getAnimations().map((a) => a.finished),
        ),
      ),
    );
    await shot(page, "36-notifications");
  });

  // 保存の応答を失った状態（ADR 0146）。**保存できなかったと言い切っていないこと**と、
  // 描いたものが残っていること・打ち手が読めるかを画像で見る。
  test("保存の応答が届かなかった状態を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.dropSaveResponse = true;
    await openBoardWithMock(page, mock);
    await drawRectangle(page);
    await saveScene(page);
    await page.getByText("保存できたかを確かめられませんでした").waitFor();
    // 出るときのフェードが終わってから撮る。
    await page.evaluate(() =>
      Promise.all(
        [...document.querySelectorAll(".notification")].flatMap((el) =>
          el.getAnimations().map((a) => a.finished),
        ),
      ),
    );
    await shot(page, "95-save-unanswered");
  });

  // 大きさで保存を断られた状態（ADR 0038）。**保存できない = 描いたものが
  // 失われる**ように読めてはならないので、未保存のまま残っていることと打ち手が
  // 同じ画面に出ているかを画像で見る。
  test("大きさで保存を断られた状態を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.saveSceneError = {
      status: 413,
      body: {
        code: "scene_too_large",
        error: "etoki: board scene is 9437184 bytes, limit is 8388608",
      },
    };
    await openBoardWithMock(page, mock);
    await drawRectangle(page);
    await saveScene(page);
    await page.getByText("貼った画像が大きすぎて保存できません").waitFor();
    await shot(page, "22-scene-too-large");
  });

  // etoki の手前（載せた先の基盤）が保存を断った状態（ADR 0120）。「内部エラー」
  // ではなく、断ったのが手前であることと打ち手が読めるかを画像で見る。
  test("etoki の手前で保存を断られた状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await rejectSaveBeforeEtoki(page);
    await drawRectangle(page);
    await saveScene(page);
    await page.getByText("1 回に送る量が大きすぎるとして断りました").waitFor();
    // 出るときのフェードが終わってから撮る。途中だと文が薄く写り、読めるかを
    // 画像で確かめられない。
    await page.evaluate(() =>
      Promise.all(
        [...document.querySelectorAll(".notification")].flatMap((el) =>
          el.getAnimations().map((a) => a.finished),
        ),
      ),
    );
    await shot(page, "67-save-rejected-before-etoki");
  });

  // 上限を導入する前に保存されたボードは、開いた時点で保存できないと分かる
  // (issue #103)。押してから 413 で気づくのではなく、開いた瞬間に見える形に
  // なっているかを画像で見る。
  test("上限を超えたまま保存されているボードを開いた状態を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), sceneOverLimit: true };
    await installApi(page, mock);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await page.getByText("このボードは保存できる上限を超えています").waitFor();
    await shot(page, "31-scene-over-limit");
  });

  // 設定していない機能の見せ方（ADR 0030）。LLM を設定しない構成は README が
  // 想定している使い方なので、その画面が行き止まりに見えないかを画像で見る。
  test("設定していない機能の見せ方を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.capabilities = {
      status: 200,
      body: {
        interpretation: false,
        creation: false,
      },
    };

    await openBoardWithMock(page, mock);
    // 解釈できない理由は詳細の帯に出る（#201）。
    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByText("LLM が未設定です。").waitFor();
    await shot(page, "21-not-configured");
  });

  // GitHub が未設定の構成（ADR 0090、#297）。新しいボードは作成先を選ばずに
  // 作るので、ダイアログの主となる操作が「作成」になり、そのことを言う文が出る。
  test("GitHub が未設定のときの新しいボードのダイアログを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.capabilities = {
      status: 200,
      body: {
        interpretation: false,
        creation: false,
      },
    };
    await installApi(page, mock);
    await page.goto("/");
    const dialog = await newBoardDialog(page);
    await dialog.getByLabel("ボード名").fill("ブレスト");
    // 撮りたいのは未設定の側。capabilities が遅れて届くと、選ぶ側の表示を撮る。
    await dialog.getByText("作成先は選ばずに作ります", { exact: false }).waitFor();
    await shot(page, "61-new-board-without-github");
  });

  // 失敗の見せ方（#86）。**打ち手を前に、サーバーの文言は畳んだ側に。**
  // 同じ 409 でもすべきことは違うので、code から引いた文を先に読ませる。
  test("失敗したときの見せ方を撮る", async ({ page }) => {
    const mock = baseMock();
    const target = unselectedBoard();
    mock.boards = [summarize(target)];
    mock.details = { [target.id]: target };
    mock.annotations = { [target.id]: [] };
    // 固定済みのボードに作成先を設定しようとした状態。API を直接叩けば起きる。
    mock.setTargetError = {
      status: 409,
      body: { code: "target_locked", error: "etoki: board target is locked" },
    };

    await installApi(page, mock);

    await page.goto("/");
    await page.locator(".board-list").getByRole("button", { name: target.name }).click();
    await picker(page)
      .getByRole("button", { name: /acme\/web/ })
      .click();
    await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();
    await confirmProject(page);

    const alert = page.getByRole("alert");
    await alert.waitFor();
    // 畳んだ側に何が入っているかも報告に写す。開いた状態で撮る。
    await alert.locator("summary").click();
    await shot(page, "20-error-notice");
  });

  // 作成先の Project にフィールドが足りずに止まった画面（#292）。何を作るかが
  // 前に出ていて、名前は畳んだ詳細にあることを、詳細を開いた状態で残す。
  test("フィールドが足りずに作成が止まった状態を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.createItems = {
      status: 422,
      body: {
        code: "project_field_missing",
        error:
          'etoki: required project field is missing: single select "Kind" with option "epic", single select "Kind" with option "issue", text "Parent"',
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const alert = detail.getByRole("alert");
    await alert.waitFor();
    await alert.locator("summary").click();
    await alert.scrollIntoViewIfNeeded();
    await shot(page, "57-project-field-missing");
  });

  // 解釈のあとに、別のタブや届かなかった応答で作成が記録されていた（ADR 0122）。
  // ボードは変わっていないので、ハッシュの食い違いとは違う文で、先に GitHub に
  // あるものを確かめさせる。
  test("絵解きのあとに作成が記録されていて止まった状態を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.createItems = {
      status: 409,
      body: {
        code: "creation_conflict",
        error:
          "etoki: another creation was recorded after interpretation: interpret again before creating draft issues",
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const alert = detail.getByRole("alert");
    await alert.waitFor();
    await alert.scrollIntoViewIfNeeded();
    await shot(page, "91-creation-conflict");
  });

  // 作成の応答が届かなかった（ADR 0122）。作られていないとは言わない。
  test("作成の応答が届かなかった状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    // 応答を返さずに切る。あとから張ったルートが先に当たる。
    await page.route(
      (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/items$/.test(url.pathname),
      async (route) => {
        if (route.request().method() !== "POST") {
          await route.fallback();
          return;
        }
        await route.abort("connectionreset");
      },
    );

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const alert = detail.getByRole("alert");
    await alert.waitFor();
    await alert.scrollIntoViewIfNeeded();
    await shot(page, "92-creation-no-response");
  });

  // 使い方（ADR 0094）。心得が手順より先に見えていることを撮る。
  test("使い方を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await openUsageGuide(page);
    await shot(page, "62-usage-guide");
  });

  // GitHub の資格情報に Project への書き込み権限が無いと、ブレストと解釈まではでき、
  // 作成だけができない。**その理由が読める**ことを撮る。
  test("作成の権限が無い状態を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.access = {
      [BOARD_ID]: { status: 200, body: { projectAccess: "denied" } },
    };

    await openBoardWithMock(page, mock);
    await interpret(annotationCard(page, "ログイン"));
    await page.getByText("この Project に書き込む権限がありません。").waitFor();
    await shot(page, "12-creation-denied");
  });

  // 一覧を作成先ごとの節に分けた姿（ADR 0019、#200）。ボードが 1 枚の 01 では
  // 節が 1 つしか出ず、まとまっていることが見えない。カードの件数の出し分け
  // （0 件の状態は出さない、注釈なし、読めない、未選択の破線）も 1 枚に並べる。
  test("作成先ごとにまとまった一覧を撮る", async ({ page }) => {
    const mock = baseMock();
    const another = {
      ...board(),
      id: "board-another",
      name: "課金まわりのブレスト",
      projectId: "PVT_2",
      projectNumber: 4,
      projectTitle: "技術的負債",
    };
    const otherRepo = {
      ...board(),
      id: "board-api",
      name: "配信基盤の棚卸し",
      repositoryName: "api",
      projectId: "PVT_3",
      projectNumber: 2,
      projectTitle: "インフラ",
    };
    const legacy = unselectedBoard();

    mock.boards = [
      summarize(otherRepo),
      summarize(another),
      ...mock.boards,
      summarize(legacy),
    ];
    for (const b of [another, otherRepo, legacy]) {
      mock.details[b.id] = b;
      mock.annotations[b.id] = [];
    }
    mock.annotations[another.id] = annotations().filter((a) => a.state !== "changed");
    mock.unreadableCounts = [otherRepo.id];

    // 一覧の画面にある（ADR 0064）。ボードは開かない。
    await installApi(page, mock);
    await page.goto("/");
    await page.locator(".board-list").waitFor();
    await shot(page, "14-board-list");

    // 新しいボードのダイアログ（#200）。
    await newBoardDialog(page);
    await shot(page, "14-new-board-dialog");
  });

  // 作成が途中で止まったボード（#442）。**状態のバッジと知らせが別の並びに
  // 見えているか**、届いたか分からない書き込みが「失敗」と読めないかを画像で見る。
  // シーンを読めないボードにも知らせが出る姿を並べる。
  test("作成が途中で止まったボードの一覧を撮る", async ({ page }) => {
    const mock = baseMock();
    const unconfirmed = {
      itemId: "",
      kind: "issue" as const,
      title: "再設定メールの文面を決める",
      body: "",
      localId: "i9",
      action: "created" as const,
      confirmed: false,
    };
    const stopped = { ...board(), id: "board-stopped", name: "課金まわりのブレスト" };
    const broken = { ...board(), id: "board-broken", name: "配信基盤の棚卸し" };
    mock.boards = [summarize(stopped), summarize(broken), ...mock.boards];
    for (const b of [stopped, broken]) {
      mock.details[b.id] = b;
    }
    mock.annotations[stopped.id] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created || a.id === ANNOTATION_IDS.changed
        ? {
            ...a,
            lastRunOutcome: "incomplete" as const,
            ...(a.id === ANNOTATION_IDS.created
              ? { unconfirmedItems: [unconfirmed] }
              : {}),
          }
        : a,
    );
    mock.annotations[broken.id] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created ? { ...a, unconfirmedItems: [unconfirmed] } : a,
    );
    mock.unreadableCounts = [broken.id];

    await installApi(page, mock);
    await page.goto("/");
    await page.locator(".board-card-warnings").first().waitFor();
    await shot(page, "90-board-list-warnings");
  });

  // 利用者のメニュー（#200）。中身はログイン中のセッション（#570）とログアウト
  // （MCP の接続は ADR 0135 で外した）。
  test("利用者のメニューを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.session = { status: 200, body: signedIn() };
    await installApi(page, mock);

    await page.goto("/");
    await page.getByRole("button", { name: "Octo Cat" }).click();
    await page.getByRole("button", { name: "ログアウト" }).waitFor();
    await shot(page, "45-user-menu");
  });

  // ログイン中のセッション（#570）。一覧と、ほかを切る前の確認。
  test("ログイン中のセッションを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.session = { status: 200, body: signedIn() };
    mock.authSessions = { status: 200, body: authSessions() };
    await installApi(page, mock);

    await page.goto("/");
    await page.getByRole("button", { name: "Octo Cat" }).click();
    await page.getByRole("button", { name: "ログイン中のセッション" }).click();
    const dialog = page.getByRole("dialog", { name: "ログイン中のセッション" });
    await dialog.getByRole("listitem").nth(2).waitFor();
    await shot(page, "93-sessions");

    await dialog
      .getByRole("button", { name: "ほかのセッションをすべてログアウト…" })
      .click();
    await dialog.getByRole("button", { name: "ログアウトする" }).waitFor();
    await shot(page, "94-sessions-confirm");
  });

  // 認証を設定した構成の入口。ここを通らないとボードに触れない（ADR 0015）。
  test("ログイン画面を撮る", async ({ page }) => {
    const mock = authRequiredMock();

    await installApi(page, mock);

    await page.goto("/");
    await page.getByRole("button", { name: "GitHub でログイン" }).waitFor();
    await shot(page, "09-login");

    // 絵の線と主となる操作のボタンは変数から色を引いている。ダークで地に
    // 沈んでいないかは、撮って見るしかない。
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator('html[data-theme="dark"]').waitFor({ state: "attached" });
    await shot(page, "09-login-dark");
    await page.emulateMedia({ colorScheme: "light" });
    await page.locator('html[data-theme="light"]').waitFor({ state: "attached" });

    // 通さない相手として戻ってきたとき（#492）。断りがログインのボタンより先に
    // 読めるかを見る。
    await page.goto("/?login=denied");
    await page
      .getByText("このアカウントでは etoki を使えません", { exact: false })
      .waitFor();
    await shot(page, "09-login-denied");

    // ログインを完了できなかったときと、取り消したとき（#515）。
    await page.goto("/?login=failed");
    await page.getByText("ログインを完了できませんでした", { exact: false }).waitFor();
    await shot(page, "09-login-failed");
    await page.goto("/?login=cancelled");
    await page.getByText("GitHub でのログインを取り消しました。").waitFor();
    await shot(page, "09-login-cancelled");

    // ログイン後は一覧の画面に利用者が出る。
    mock.session = { status: 200, body: signedIn() };
    await page.reload();
    await page.getByText("Octo Cat").waitFor();
    await shot(page, "10-signed-in");
  });

  // 描画に失敗した状態（ADR 0027）。真っ白にせず、キャンバスを巻き込まずに
  // 出せているかは画像でしか分からない。
  test("落ちたパネルとアプリ全体を撮る", async ({ page }) => {
    await installApi(page, baseMock());
    await breakAnnotations(page);

    await page.goto("/");
    await page.locator(".board-list").getByRole("button", { name: BOARD_NAME }).click();
    await page.getByRole("alert").waitFor();
    // キャンバスが載ったままであることが要点なので、描画を待ってから撮る。
    await page.locator(".excalidraw canvas").first().waitFor();
    await shot(page, "19-panel-error");
  });

  test("アプリ全体が落ちた画面を撮る", async ({ page }) => {
    await installApi(page, baseMock());
    await breakBoards(page);

    await page.goto("/");
    await page.getByRole("alert").waitFor();
    await shot(page, "20-app-error");
  });

  // 描き足して未保存になった状態と、保存に送る大きさの表示。**大きさは上限との
  // 比を出さない**（ADR 0018 / 0038）ので、催促に見えていないかを画像で見る。
  test("未保存の大きさの表示を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);
    await page.getByText("未保存", { exact: true }).waitFor();
    await shot(page, "23-scene-size");
  });

  // 右のパネルを畳んだ帯（#202）。縦書きの名前と件数が読めるか、キャンバスが
  // 帯のぶんまで広がるかを見る。
  test("右のパネルを畳んだ状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await page.getByRole("button", { name: "パネルを閉じる" }).click();
    await page.getByRole("navigation", { name: "パネル" }).waitFor();
    await shot(page, "41-side-panel-collapsed");
  });

  // 注釈の詳細（#201）。カードを押すとキャンバスの上に開く。**絵解く前でも
  // 粒度と種別を選べて、帯に「絵解く」だけが出ている**ことを画像で見る。
  // GitHub にあるものを開いた側は、作成済みの注釈で撮る。
  test("注釈の詳細を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "絵解く" }).waitFor();
    await shot(page, "42-annotation-detail");

    await detail.getByRole("button", { name: "閉じる" }).click();
    const created = await openAnnotationDetail(page, "パスワード再設定");
    await created.getByRole("button", { name: "GitHub にある 2 件" }).click();
    await created.getByText("再設定メールを送る").first().waitFor();
    await shot(page, "43-annotation-detail-items");
  });

  // 種別と親を設定できていない項目（ADR 0139、#441）。**カードの知らせと
  // 項目の印が、届いたか分からない書き込みと別の話に読めるか**を画像で見る。
  test("種別と親を設定できていない項目を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            items: (a.items ?? []).map((it, i) =>
              i === 0 ? { ...it, fieldsSet: false } : { ...it, fieldsSet: true },
            ),
          }
        : a,
    );
    await openBoardWithMock(page, mock);
    await annotationCard(page, "パスワード再設定")
      .getByText("種別と親を設定できていない項目が 1 件あります。")
      .waitFor();
    await shot(page, "44-fields-not-set-card");

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: "GitHub にある 2 件" }).click();
    await detail.getByText("種別と親を設定できていません。", { exact: false }).waitFor();
    await shot(page, "44-fields-not-set-detail");
  });

  // 置いた表。空の矩形が格子に並び、group ごと選ばれている見た目を見る。
  test("表を置いた状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await chooseFromMenu(page, "表");
    await page.getByText("未保存", { exact: true }).waitFor();
    await shot(page, "24-table");
  });

  // 見えている範囲の中央に文字があるところへ表を置いた状態（#454）。セルの地を
  // 塗らないので、下の文字が隠れずに読めるかを見る。
  test("文字の上に表を置いた状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    // 中央を覆う矩形を描き、その中央に文字を入れる（選んだままのダブルクリック）。
    await drawRectangle(page);
    const canvas = await page.locator(".excalidraw canvas").first().boundingBox();
    if (!canvas) throw new Error("キャンバスが表示されていない");
    await page.mouse.dblclick(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.keyboard.type("付箋に書いた文字");
    await page.keyboard.press("Escape");

    await chooseFromMenu(page, "表");
    await shot(page, "56-table-over-text");
  });

  // 引いた解釈が 2 件並んだ状態。どれを作成に送るのかが読めるかを見る。
  test("解釈の履歴を撮る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();

    mock.interpret = {
      status: 200,
      body: { ...interpretation(), summary: "粒度を変えてもう一度読み解きました。" },
    };
    await interpret(card);
    await detail.getByLabel("絵解きの結果").waitFor();
    await shot(page, "24-interpretation-history");
  });

  // 実行の履歴（ADR 0007）。畳み込みの下に並ぶので、同じものを 2 回出して
  // いるように見えていないかを画像で見る。
  test("実行の履歴を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.runs = { [ANNOTATION_IDS.created]: { status: 200, body: historyRuns() } };
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: "実行の履歴" }).click();
    await detail.getByRole("button", { name: "履歴を読み込む" }).click();
    await detail.locator(".run-history").getByText("再設定メールを送る").waitFor();
    await shot(page, "25-run-history");
  });

  // 途中で失敗した run（ADR 0043）。一覧の注意書きと履歴の中の帯が二重に
  // 見えていないか、理由が畳まれたままかを画像で見る。
  test("途中で失敗した run を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created ? { ...a, lastRunOutcome: "incomplete" } : a,
    );
    // 1 回目の作成（epic だけ）が途中で止まった形。中身は履歴の fixture の古い側
    // （新しい順なので末尾）。
    mock.runs = {
      [ANNOTATION_IDS.created]: {
        status: 200,
        body: historyRuns()
          .slice(-1)
          .map((run) => ({
            ...run,
            createdAt: "2026-08-04T12:00:00Z",
            outcome: "incomplete",
            error: 'create "再設定メールを送る": github graphql: rate limited',
          })),
      },
    };
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: "実行の履歴" }).click();
    await detail.getByRole("button", { name: "履歴を読み込む" }).click();
    await detail.locator(".run-history .error").waitFor();
    await shot(page, "27-run-incomplete");
  });

  // 届いたか分からない書き込み（ADR 0056）。**「作れた」とも「失敗した」とも
  // 見えていないか**、畳まれていないか、在る件数に紛れていないかを画像で見る。
  test("届いたか分からない書き込みを撮る", async ({ page }) => {
    const mock = baseMock();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            lastRunOutcome: "incomplete" as const,
            unconfirmedItems: [
              {
                // 応答を失った作成なので item ID は無い。
                itemId: "",
                kind: "issue" as const,
                title: "再設定メールの文面を決める",
                body: "有効期限の書き方まで",
                localId: "i9",
                action: "created" as const,
                confirmed: false,
                // 指せる行には、見た結果を記録する口が出る（ADR 0126）。
                recordId: 9,
              },
              {
                // 応答を失った更新。相手は分かっているので URL を訊かない。
                itemId: "PVTI_reset",
                kind: "issue" as const,
                title: "再設定リンクの有効期限",
                body: "",
                localId: "i10",
                action: "updated" as const,
                confirmed: false,
                recordId: 10,
              },
            ],
          }
        : a,
    );
    await installApi(page, mock);
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    // カードには件数を、詳細には一覧を出す（#201）。両方が見える形で撮る。
    await annotationCard(page, "パスワード再設定")
      .locator(".annotation-warning")
      .waitFor();
    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.locator(".unconfirmed-items").waitFor();
    // 押す前に何が起きるかの文と、URL を貼るまで「あった」を押せない理由が
    // 並んでいるかを見る。
    await detail.locator(".unconfirmed-resolve").first().scrollIntoViewIfNeeded();
    await shot(page, "36-unconfirmed-items");
  });

  // 名前を変えている最中。見出しが入力に変わるので、押し間違いで名前が
  // 変わるように見えていないかを画像で見る。
  // ボードの背景（ADR 0093）。書く場所と、先に書き換えられていたときの見比べと、
  // 絵解きの面で添えたものを見せる形を撮る。
  test("ボードの背景を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), premise: "acme/web のフロントエンド" };
    mock.interpret = {
      status: 200,
      body: {
        ...interpretation(),
        context: {
          premise: "acme/web のフロントエンド",
          otherItems: [
            { kind: "epic", title: "決済" },
            { kind: "issue", title: "カードを登録する" },
          ],
          omittedOtherItems: 3,
        },
      },
    };
    await openBoardWithMock(page, mock);

    const dialog = await openPremiseDialog(page);
    const input = dialog.getByRole("textbox", { name: "ボードの背景", exact: true });
    await input.fill(
      "acme/web のフロントエンド（React + TypeScript）。\n\n「絵」は注釈、「ボード」はキャンバス 1 枚のこと。",
    );
    await shot(page, "62-premise-dialog");

    mock.details[BOARD_ID] = { ...board(), premise: "ほかの人が書いた背景" };
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.getByRole("region", { name: "いまの背景" }).waitFor();
    await shot(page, "62-premise-conflict");
    await dialog.getByRole("button", { name: "書きかけを捨てる" }).click();
    await page.keyboard.press("Escape");

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await openAnnotationDetail(page, "ログイン");
    await detail.getByText("ボードの背景も添えて読みます").click();
    await shot(page, "62-premise-before-ekidoki");

    await interpret(card);
    await detail.getByText(/^絵の外から添えたもの/).click();
    await detail.getByText("決済", { exact: true }).waitFor();
    await shot(page, "62-premise-added-context");
  });

  test("名前の変更中を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await chooseFromMenu(page, "名前を変更");
    await page.getByLabel("ボードの名前").fill("認証の設計会");
    await shot(page, "26-rename");
  });

  // 削除の確認。**GitHub 側に何が残るのかが読める文言になっているか**を画像で
  // 見る（ADR 0042）。件数と「残る」がどちらも出ていること。届いたか分からない
  // 書き込み（ADR 0056）も並べ、2 つの段落が混ざって読めないことを確かめる。
  test("削除の確認を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.deletion = {
      [BOARD_ID]: {
        status: 200,
        body: { recordedItemCount: 3, unconfirmedWriteCount: 2 },
      },
    };
    await openBoardWithMock(page, mock);

    await chooseFromMenu(page, "ボードを削除");
    await page.getByRole("alertdialog").waitFor();
    await shot(page, "29-delete-confirm");
  });

  // ひな形は選ばせるものなので、選択と、置いたあとのキャンバスの両方を撮る
  // （#52）。絵が本当に置けているかは、単体テストでは分からない。
  test("ひな形の選択と、適用後のキャンバスを撮る", async ({ page }) => {
    await installApi(page, baseMock());

    await page.goto("/");
    // 選ぶ場所は「新しいボード」のダイアログ（#200）。
    const dialog = await newBoardDialog(page);
    await dialog.getByLabel("ボード名").fill("注文フローのブレスト");
    await dialog.getByLabel("ひな形").selectOption("sequence");
    await shot(page, "31-template-choice");

    await dialog.getByRole("button", { name: "次へ" }).click();
    await chooseTarget(page, "acme/web", "#1 ロードマップ");
    await page.getByRole("heading", { name: "注文フローのブレスト", level: 1 }).waitFor();
    await page.locator(".excalidraw canvas").first().waitFor();
    await shot(page, "32-template-sequence");
  });

  // 5 種すべてを 1 枚ずつ撮る。**見た目は種類ごとに違う。** 文字幅を測れる
  // のはブラウザだけなので（`convertToExcalidrawElements` は jsdom では本物の
  // 寸法を返さない）、置けた図が読めるかどうかはここでしか分からない。
  test("ひな形を種類ごとに撮る", async ({ page }) => {
    for (const [kind, label] of [
      ["todo", "やること"],
      ["mindmap", "マインドマップ"],
      ["sequence", "シーケンス図"],
      ["er", "ER 図"],
      ["architecture", "システム構成図"],
    ] as const) {
      // ボードごとにモックを作り直す。同じページで作り続けると、前のボードの
      // 絵が残っているのか新しく置けたのかが画像から読めない。
      await installApi(page, baseMock());
      await page.goto("/");

      await startNewBoard(page, `${label}のボード`, kind);
      await chooseTarget(page, "acme/web", "#1 ロードマップ");

      await page.getByRole("heading", { name: `${label}のボード`, level: 1 }).waitFor();
      await page.locator(".excalidraw canvas").first().waitFor();
      await shot(page, `33-template-${kind}`);
    }
  });

  // 保存と作成の相互排他（`.claude/rules/async-ui.md`）。**押せない理由が本文
  // として出ているか**を画像で見る。title に隠すと、この画像には何も写らない。
  test("保存中で作成できない状態を撮る", async ({ page }) => {
    await installApi(page, baseMock());
    let release = () => {};
    await holdSave(
      page,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();

    await saveScene(page);
    await page.getByText("保存が終わるまで作成できません").waitFor();
    await shot(page, "30-create-blocked-while-saving");

    // 止めたまま終わらない。次のテストへ持ち越すものを残さない。
    release();
  });

  // 更新をやめて新しく作るに倒したところ（#112）。**LLM が言ったこととの差と、
  // 取り残しが増えたことが同じ画面で読めているか**を画像で見る。
  test("更新をやめた確認画面を撮る", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail
      .getByLabel("1 件目を更新するか新しく作るか")
      .selectOption({ label: "新しく作る" });
    await detail.getByText("絵解きの結果では、既存の draft issue の更新でした").waitFor();
    await shot(page, "31-update-to-create");
  });

  // キャンバスに無い注釈（#111）。**注釈のカードと同じ形に見えていないか**を
  // 画像で見る。あちらは解釈も作成もできるが、こちらは辿れるだけ。
  test("キャンバスに無い注釈を撮る", async ({ page }) => {
    const mock = baseMock();
    mock.detached[BOARD_ID] = [
      {
        id: "frame-gone",
        lastSyncedAt: "2026-08-04T12:00:00Z",
        items: [
          {
            itemId: "PVTI_gone",
            kind: "epic",
            title: "二要素認証",
            body: "囲みは消えているが GitHub には残っている",
            localId: "e1",
            action: "created",
            confirmed: true,
          },
        ],
      },
    ];
    await openBoardWithMock(page, mock);

    const section = page.locator(".panel-section").filter({
      has: page.getByRole("heading", { name: "キャンバスに無い絵" }),
    });
    await section.getByText("二要素認証").waitFor();
    await shot(page, "32-detached-annotations");
  });

  test("取り込み中で作成できない状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();

    // loadFromBlob が使う FileReader を止め、取り込み中の表示を撮れるようにする。
    await page.evaluate(() => {
      const readAsText = FileReader.prototype.readAsText;
      FileReader.prototype.readAsText = function (blob, encoding) {
        Reflect.set(window, "releaseImport", () => readAsText.call(this, blob, encoding));
      };
    });
    await page.getByLabel("取り込む .excalidraw ファイル").setInputFiles({
      name: "board.excalidraw",
      mimeType: "application/json",
      buffer: Buffer.from(
        JSON.stringify({
          type: "excalidraw",
          version: 2,
          source: "e2e",
          elements: [],
          appState: {},
          files: {},
        }),
      ),
    });

    await page.getByText("取り込みが終わるまで作成できません").waitFor();
    await shot(page, "33-create-blocked-while-importing");

    await page.evaluate(() => {
      const release = Reflect.get(window, "releaseImport") as unknown;
      if (typeof release === "function") release();
    });
  });
  // Excalidraw 自身の mermaid の入口を閉じた後の姿（ADR 0067）。メニューは
  // 項目と見出しが消えて詰まって見えるか、貼り付けは止めた理由が出るか。
  test("mermaid の入口を閉じた状態を撮る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await page.locator(".App-toolbar__extra-tools-trigger").click();
    await page.locator(".App-toolbar__extra-tools-dropdown").waitFor();
    await shot(page, "39-extra-tools-without-mermaid");

    await page.keyboard.press("Escape");
    await pasteOnCanvas(
      page,
      "gantt\n  title 計画\n  section A\n  作業 :a1, 2024-01-01, 30d",
    );
    await page.getByText("mermaid の図はキャンバスに直接貼れません").waitFor();
    await shot(page, "40-canvas-mermaid-paste-blocked");
  });

  // ダーク（ADR 0055）。変数を差し替えるだけなので、画面ごとに撮り分ける
  // 価値があるのは、色の種類がいちばん多く並ぶところ（3 状態・解釈結果・
  // 更新と取り残し）。
  test("ダークで主要な画面を撮る", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await installApi(page, matchedInterpretationMock());
    await page.setViewportSize({ width: 1440, height: 900 });

    await page.goto("/");
    await page.locator(".board-list").waitFor();
    await shot(page, "34-dark-board-list");

    await openBoard(page, BOARD_NAME);
    await shot(page, "34-dark-board-states");

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.locator(".left-behind").scrollIntoViewIfNeeded();
    await shot(page, "35-dark-update-and-left-behind");
  });
});

/**
 * 画面の幅ごとの置き方（#199、`web/src/board/layout.ts`）。上の
 * 「スクリーンショット」は 1440 × 900 に揃えてあるので、大きさを変えるものは
 * ここに分ける。並べる（1440 × 900）は上の撮影がそのまま見せている。
 */
test.describe("幅ごとのスクリーンショット", () => {
  test.describe("スマホ", () => {
    test.use({ viewport: { width: 375, height: 812 } });

    test("ボード・全面のパネル・詳細を撮る", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await drawRectangle(page);
      await page.getByText("未保存", { exact: true }).waitFor();
      await shot(page, "44-phone-board");

      await openPanelTab(page, "絵解いた");
      await shot(page, "45-phone-panel");

      // 未保存のまま絵解くと、保存してから読む（ADR 0077）。
      await interpret(annotationCard(page, "ログイン"));
      await annotationDetail(page, "ログイン")
        .getByRole("button", { name: "GitHub に作成する" })
        .waitFor();
      await shot(page, "46-phone-detail");
    });

    // 名前の変更中は、入力が上の帯の 1 段目を 1 行で取り、「絵解き」は次の行へ回る。
    test("名前の変更中を撮る", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await chooseFromMenu(page, "名前を変更");
      await page.getByLabel("ボードの名前").waitFor();
      await shot(page, "53-phone-rename");
    });

    test("一覧とログインを撮る", async ({ page }) => {
      const mock = authRequiredMock();
      await installApi(page, mock);
      await page.goto("/");
      await page.getByRole("button", { name: "GitHub でログイン" }).waitFor();
      await shot(page, "47-phone-login");

      mock.session = { status: 200, body: signedIn() };
      await page.reload();
      await page.locator(".board-list").waitFor();
      await shot(page, "48-phone-board-list");
    });
  });

  test.describe("スマホの横長", () => {
    test.use({ viewport: { width: 812, height: 375 } });

    test("ボードを撮る", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await shot(page, "49-phone-landscape-board");
    });

    // 横向きでは見出しも本文と一緒に流れ、下の帯だけが下端に残る（#517）。
    test("流した詳細を撮る", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await openPanelTab(page, "絵解いた");
      await interpret(annotationCard(page, "ログイン"));
      const detail = annotationDetail(page, "ログイン");
      await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();
      await detail.evaluate((el) => {
        el.scrollTop = el.scrollHeight / 2;
      });
      await shot(page, "68-phone-landscape-detail-scrolled");
    });
  });

  test.describe("重ねる", () => {
    test.use({ viewport: { width: 1024, height: 768 } });

    test("パネルを重ねたボードを撮る", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await shot(page, "50-overlay-board");

      await interpret(annotationCard(page, "ログイン"));
      await annotationDetail(page, "ログイン")
        .getByRole("button", { name: "GitHub に作成する" })
        .waitFor();
      await shot(page, "51-overlay-detail");

      await annotationDetail(page, "ログイン")
        .getByRole("button", { name: "閉じる" })
        .click();
      await page.getByRole("button", { name: "パネルを閉じる" }).click();
      await page.getByRole("navigation", { name: "パネル" }).waitFor();
      await shot(page, "52-overlay-collapsed");
    });

    // タブレット（#296）。未保存のあいだ、右上に「保存」が「絵解き」の隣に出る。
    // 押せない `⌘/Ctrl+S` の案内が出ていないかを画像で見る（ADR 0089）。
    test.describe("タッチの端末", () => {
      test.use({ hasTouch: true });

      test("未保存の右上を撮る", async ({ page }) => {
        await openBoardWithMock(page, baseMock());
        await drawRectangle(page);
        await page.getByText("未保存", { exact: true }).waitFor();
        await shot(page, "60-overlay-touch-unsaved");
      });
    });
  });
});
