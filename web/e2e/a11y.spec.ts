import { expect, test, type Locator, type Page } from "@playwright/test";

import { expectBlockedReason, expectNoAxeViolations } from "./helpers/a11y";
import { holdCreate, holdPremise, holdSave, installApi } from "./helpers/api";
import {
  annotationCard,
  annotationDetail,
  chooseFromMenu,
  drawRectangle,
  interpret,
  newBoardDialog,
  openAnnotationDetail,
  openBoard,
  openBoardMenu,
  openBoardWithMock,
  openMermaidPaste,
  openPanelTab,
  picker,
  saveButton,
  saveScene,
  ekidokiButton,
  openPremiseDialog,
  openUsageGuide,
} from "./helpers/board";
import {
  ANNOTATION_IDS,
  BOARD_ID,
  BOARD_NAME,
  CONSENT_PATH,
  annotations,
  authRequiredMock,
  baseMock,
  board,
  createdRun,
  editedOnGitHubConflict,
  historyRuns,
  interpretation,
  matchedInterpretationMock,
  signedIn,
  unavailableConflict,
  withConnections,
} from "./helpers/fixtures";

/**
 * アクセシビリティの判断が壊れたことに気づくための spec（#80、ADR 0039）。
 *
 * **形の規約は eslint（jsx-a11y）が見る。ここが見るのは判断の規約。**
 * 「押せない理由を `title` に隠さず本文として出し、ボタンから
 * `aria-describedby` で指す」は etoki 固有の判断なので、既製のルールでは
 * 検知できない。**そしてこちらのほうが重い。**
 *
 * **押せないボタンは 1 箇所ずつ数える。** ここに並んでいないボタンは守られて
 * いない。押せないボタンを足したら、ここにも足す。
 */

test.describe("押せない理由が本文として読める", () => {
  // 未保存は押せない理由にならない。「絵解く」は押した操作の中で保存してから
  // 読む（#247）。止めていた頃の理由（ADR 0018）は、保存を挟むことで満たす。
  // LLM が未設定の構成（ADR 0030）。理由は詳細の帯に出して、ボタンがそこを指す。
  // パネルの上の文を指さないのは、パネルが畳まれていることがあるから（#202）。
  test("絵解く：LLM が未設定のとき", async ({ page }) => {
    const mock = baseMock();
    mock.capabilities = {
      status: 200,
      body: {
        interpretation: false,
        diagramDraft: false,
        creation: true,
        mcpConnections: false,
      },
    };
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "ログイン");
    await expectBlockedReason(
      detail.getByRole("button", { name: "絵解く" }),
      "LLM が未設定です。",
    );
  });

  // 図のドラフトも同じ LLM の設定で決まるが、答えている問いは解釈と別
  // （ADR 0041）。**diagramChat.spec.ts は id の値を見ている。** こちらが見るのは、
  // その先が実在して読めること。
  test("生成する：LLM が未設定のとき", async ({ page }) => {
    const mock = baseMock();
    mock.capabilities = {
      status: 200,
      body: {
        interpretation: false,
        diagramDraft: false,
        creation: true,
        mcpConnections: false,
      },
    };
    await openBoardWithMock(page, mock);
    await openPanelTab(page, "etoki AI");

    await expectBlockedReason(
      page.getByRole("button", { name: "生成", exact: true }),
      "LLM が未設定です。",
    );
  });

  // 置いた図がキャンバスに残っているあいだは、同じ図を置き直させない（ADR 0040 の
  // 追記）。**消せばまた置けることまで読めないと、置き直すには「直す」で往復を
  // 使うしかないと読める。**
  test("キャンバスに置く：置いた図が残っているとき", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await openPanelTab(page, "etoki AI");
    await page.getByLabel("図への指示").fill("注文から出荷までの流れ");
    await page.getByRole("button", { name: "生成", exact: true }).click();
    const place = page.getByRole("button", { name: "キャンバスに置く" });
    // 理由は押したあとに出るので、知らせる箱は押す前から描いておく（#412）。
    // 箱ごと出し入れすると、読み上げは中身が出たことを拾わない。
    await expect(page.locator(".diagram-chat [role='status']")).not.toHaveCount(0);
    await place.click();

    const reason =
      "この図はキャンバスに置いてあるので、置き直せません。置いた図を消すと、また置けます。";
    await expectBlockedReason(place, reason);
    await expect(page.getByRole("status").filter({ hasText: reason })).toHaveCount(1);
  });

  // 作成は取り消せない（ADR 0009）。何が足りなくて押せないのかが読めないと、
  // 開発者は選び直しようがない。
  test("GitHub に作成する：作るものが 1 件も無いとき", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();

    // epic を外すと、それを親に持つ issue も一緒に外れる。3 件とも外れる。
    await detail.getByLabel("1 件目を作成する").uncheck();

    await expectBlockedReason(
      detail.getByRole("button", { name: "GitHub に作成する" }),
      "作るものが 1 件も選ばれていません。",
    );
  });

  // 送れた項目は選択が外れる（ADR 0052）ので、送り終えた直後も押せない。理由が
  // 「選ばれていません」だと失敗に読めて押し直したくなる（#513）。
  test("GitHub に作成する：選んだものを送り終えたとき", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await detail.getByText("3 件を作成しました。").waitFor();

    await expectBlockedReason(
      detail.getByRole("button", { name: "GitHub に作成する" }),
      "選んだものは GitHub に送り終えました。",
    );
  });

  // GitHub で直されていた項目（ADR 0125）。上書きするか選択を外すまで押させない。
  test("GitHub に作成・更新する：GitHub で直された項目があるとき", async ({ page }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: editedOnGitHubConflict() };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    const button = detail.getByRole("button", { name: "GitHub に作成・更新する" });
    await button.click();
    await detail.locator(".github-edited").waitFor();

    await expectBlockedReason(
      button,
      "GitHub で直された項目があります。上書きするか、選択を外してください。",
    );
  });

  // 更新先が GitHub で issue に変換されていた（#434）。選択を外すか新しく作るに
  // 倒すまで押させない。
  test("GitHub に作成・更新する：更新先が draft issue でなくなっていたとき", async ({
    page,
  }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: unavailableConflict() };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    const button = detail.getByRole("button", { name: "GitHub に作成・更新する" });
    await button.click();
    await detail.locator(".github-gone").waitFor();

    await expectBlockedReason(
      button,
      "GitHub で issue に変換されたか消された項目があります。選択を外すか、「新しく作る」に切り替えてください。",
    );
  });

  // MCP の接続は認証を設定した構成でしか扱えない（ADR 0076）。項目を消さずに
  // 押せない理由を出す（ADR 0030）。既定の fixture は扱えない構成。
  test("MCP の接続：扱えない構成のとき", async ({ page }) => {
    const mock = baseMock();
    mock.session = { status: 200, body: signedIn() };
    await installApi(page, mock);
    await page.goto("/");
    await page.getByRole("button", { name: "Octo Cat" }).click();

    await expectBlockedReason(
      page.getByRole("button", { name: "MCP の接続" }),
      "MCP のクライアントへの接続には認証の設定が必要です。",
    );
  });

  // 選択画面に移るとキャンバスごと外れ、未保存の編集は失われる（ADR 0021）。
  test("作成先を変更：未保存のとき", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);

    // メニューの中の理由も本文で読める（ADR 0066）。開かないと DOM に無い。
    const menu = await openBoardMenu(page);
    await expectBlockedReason(
      menu.getByRole("button", { name: "作成先を変更" }),
      "保存してから作成先を変更できます",
    );
  });

  // 取り込みはキャンバスを置き換える（ADR 0044）。作成中に置き換えると、作られた
  // 内容と記録されるハッシュが食い違いうるので、保存と同じ理由で止める。
  test("取り込み：作成中のとき", async ({ page }) => {
    await installApi(page, baseMock());
    // **応答を返さない。** 作成中の画面はこうしないと作れない。`installApi` の
    // あとに登録して、こちらを先に当てる。
    await page.route(
      (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/items$/.test(url.pathname),
      (route) => {
        // 契約のメソッド以外は捕まえない。何でも受けると、フロントが違う
        // メソッドで叩いていても作成中の画面になる（`.claude/rules/e2e-mocks.md`）。
        if (route.request().method() !== "POST") {
          void route.fallback();
        }
        // POST は応答しないまま握る。それがこのテストの入力。
      },
    );

    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const menu = await openBoardMenu(page);
    await expectBlockedReason(
      menu.getByRole("button", { name: "取り込み", exact: true }),
      "作成が終わるまで取り込めません",
    );
  });

  // 状態は保存済みシーンが基準なので、未保存で消したフレームの注釈が一覧に
  // 残る（ADR 0022）。寄せる先が無い。**カードは押せる**（詳細で GitHub に
  // あるものを読むため）ので、押せないのは詳細の「キャンバスで見る」（#201）。
  test("キャンバスで見る：フレームがキャンバスに無いとき", async ({ page }) => {
    const mock = baseMock();
    mock.annotations[BOARD_ID] = [
      ...annotations(),
      // シーンにこの ID の frame は無い。保存前に消したフレームの注釈。
      {
        id: "frame-gone",
        name: "消したフレーム",
        granularity: "",
        interpretationInput: "input-frame-gone",
        state: "uncreated",
      },
    ];
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "消したフレーム");
    await expectBlockedReason(
      detail.getByRole("button", { name: "キャンバスで見る" }),
      "このフレームはキャンバスにありません。",
    );
  });

  // 取り消せない操作と保存は相互に排他する（`.claude/rules/async-ui.md`）。
  // **一時的でも押せない理由。** 待てば押せるようになることは、待てると分かって
  // いる人にしか分からない。
  test("GitHub に作成する：保存中のとき", async ({ page }) => {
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

    // 解釈してからでないと作成ボタンが出ない。保存は解釈結果を捨てうるが、
    // 捨てるのは応答が返ってからなので、止めているあいだは並んでいる。
    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();

    await saveScene(page);

    await expectBlockedReason(
      detail.getByRole("button", { name: "GitHub に作成する" }),
      "保存が終わるまで作成できません",
    );

    // **理由が消えることまで見る。** 出しっぱなしの文でも上の検査は通る。
    release();
    await expect(page.getByText("保存が終わるまで作成できません")).toBeHidden();
  });

  // 下書きは保存中も作成中も直させない（#436）。項目を足す・取り除くボタンも
  // 止まるので、理由を本文に出す。保存は解釈ごと捨てるので、ここで直した手間は
  // 残らない。
  test("項目を足す・取り除く：保存中のとき", async ({ page }) => {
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
    await detail.getByRole("button", { name: "項目を足す" }).click();

    // 足した項目は手直しなので、保存の前に捨ててよいかを訊かれる（#432）。
    page.once("dialog", (dialog) => {
      void dialog.accept();
    });
    await saveScene(page);

    const reason = "保存が終わるまで下書きは直せません。";
    await expectBlockedReason(detail.getByRole("button", { name: "項目を足す" }), reason);
    await expectBlockedReason(
      detail.getByRole("button", { name: "4 件目を取り除く" }),
      reason,
    );

    release();
    await expect(page.getByText(reason)).toBeHidden();
  });

  test("項目を足す：作成中のとき", async ({ page }) => {
    await installApi(page, baseMock());
    let release = () => {};
    await holdCreate(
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
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const reason = "作成が終わるまで下書きは直せません。";
    await expectBlockedReason(detail.getByRole("button", { name: "項目を足す" }), reason);

    release();
    await expect(page.getByText(reason)).toBeHidden();
  });

  // 「作成先を変更」は未保存でも保存中でも押せない。**未保存のほうだけ
  // 見ていると、変更なしで保存を押したあいだが空く。** ボタンは押せないのに
  // 理由が消える、という状態が残る。
  test("作成先を変更：保存中のとき", async ({ page }) => {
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

    // **描かない。** 描くと未保存の理由のほうが出て、保存中の経路を通らない。
    await saveScene(page);

    // **保存を押してから開く。** 開いてから外を押すと、メニューは閉じる。
    const menu = await openBoardMenu(page);
    const change = menu.getByRole("button", { name: "作成先を変更" });
    await expectBlockedReason(change, "保存が終わるまで作成先を変更できません");

    // 開いたまま待つ。閉じた後に見ると、理由が消えていなくても通る。
    release();
    await expect(change).toBeEnabled();
  });

  test("取り込み：保存中のとき", async ({ page }) => {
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
    await saveScene(page);

    const menu = await openBoardMenu(page);
    const importButton = menu.getByRole("button", { name: "取り込み", exact: true });
    await expectBlockedReason(importButton, "保存が終わるまで取り込めません");

    // 開いたまま待つ。閉じた後に見ると、理由が消えていなくても通る。
    release();
    await expect(importButton).toBeEnabled();
    await expect(menu.getByText("保存が終わるまで取り込めません")).toBeHidden();
  });

  // ボードの背景（ADR 0093）。保存しているあいだは閉じる・捨てるを止める。
  test("ボードの背景：保存中のとき", async ({ page }) => {
    const mock = baseMock();
    // **断らせる。** 保存できるとダイアログごと閉じるので、理由が消えたことを
    // 開いたまま見られない。
    mock.premiseError = {
      status: 500,
      body: { code: "internal", error: "internal error" },
    };
    await openBoardWithMock(page, mock);
    let release = () => {};
    await holdPremise(
      page,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );

    const dialog = await openPremiseDialog(page);
    await dialog
      .getByRole("textbox", { name: "ボードの背景", exact: true })
      .fill("新しい背景");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();

    const reason = "保存が終わるまで、閉じることも書きかけを捨てることもできません。";
    const close = dialog.getByRole("button", { name: "閉じる", exact: true });
    const discard = dialog.getByRole("button", { name: "書きかけを捨てる" });
    await expectBlockedReason(close, reason);
    await expectBlockedReason(discard, reason);

    // 開いたまま待つ。閉じた後に見ると、理由が消えていなくても通る。
    release();
    await expect(dialog.getByRole("alert")).toBeVisible();
    await expect(close).toBeEnabled();
    await expect(discard).toBeEnabled();
    await expect(dialog.getByText(reason)).toBeHidden();
  });

  // 「保存」と「絵解き」は同じ式で止まり、1 つの理由を両方から指す（ADR 0089）。
  // **「保存」は未保存のあいだしか出ない**ので、描いてから取り込む。描かずに
  // 見ると、「保存」が理由を指していなくても通る。
  test("保存と絵解き：取り込み中のとき", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);

    // loadFromBlob が使う FileReader を止め、ファイルを読んでいる状態を作る。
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

    const reason = "取り込みが終わるまで保存も絵解きもできません";
    await expectBlockedReason(saveButton(page), reason);
    await expectBlockedReason(ekidokiButton(page), reason);

    await page.evaluate(() => {
      const release = Reflect.get(window, "releaseImport") as unknown;
      if (typeof release === "function") release();
    });
    await expect(page.getByText(reason)).toBeHidden();
  });

  test("GitHub に作成する：取り込み中のとき", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    const createButton = detail.getByRole("button", { name: "GitHub に作成する" });
    await createButton.waitFor();

    // loadFromBlob が使う FileReader を止め、ファイルを読んでいる状態を作る。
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

    await expectBlockedReason(createButton, "取り込みが終わるまで作成できません");

    // disabled は表示の約束。DOM を直接操作されても処理の入口で拒否する。
    await createButton.evaluate((button: HTMLButtonElement) => {
      button.disabled = false;
      button.click();
    });

    await page.evaluate(() => {
      const release = Reflect.get(window, "releaseImport") as unknown;
      if (typeof release === "function") release();
    });
    await expect(page.getByText("取り込みが終わるまで作成できません")).toBeHidden();
    expect(mock.createRequests).toHaveLength(0);
  });

  // 逆向き。作成中は保存させない。**押せない理由を `title` に置くと、この
  // テストが落ちる。** `disabled` なボタンはフォーカスも当たらないので、
  // ホバーできない利用者には届かない。
  //
  // 「保存」は未保存のあいだしか出ないので、作成を待つあいだに詳細を閉じて
  // 描き足す。作成中も描くことは止めていない。
  test("保存と絵解き：作成中のとき", async ({ page }) => {
    await installApi(page, baseMock());
    let release = () => {};
    await holdCreate(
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
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const reason = "作成が終わるまで保存も絵解きもできません";
    await expectBlockedReason(ekidokiButton(page), reason);

    await detail.getByRole("button", { name: "閉じる" }).click();
    await drawRectangle(page);
    await expectBlockedReason(saveButton(page), reason);

    release();
    await expect(page.getByText(reason)).toBeHidden();
  });

  // 理由を出す側が壊れたら落ちること自体を確かめる。**ここが落ちなければ、
  // 上のどれも何も守っていない。**
  // 届いたか分からない項目は選び直させない（ADR 0056、#170）。受理されていた
  // 場合、もう一度送ると消せない draft issue が重複する。
  //
  // **止めているのはチェックボックス。** ボタンと同じで、押せない理由が画面に
  // 無い状態は許されない。
  test("作成する：届いたか分からない項目のとき", async ({ page }) => {
    const mock = baseMock();
    const [confirmed, lost] = createdRun().items.slice(0, 2);
    if (confirmed === undefined || lost === undefined) throw new Error("fixture");
    mock.createItems = {
      status: 201,
      body: {
        ...createdRun(),
        items: [confirmed, { ...lost, itemId: "", confirmed: false }],
        incomplete: true,
        error: "Post ...: EOF",
      },
    };
    await installApi(page, mock);

    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await detail.locator(".unconfirmed-items").waitFor();

    await expectBlockedReason(
      detail.getByLabel("2 件目を作成する"),
      /この下書きからは送り直せません/,
    );
  });

  // 届いたか分からない作成を「あった」と記録するには、見つけた item の URL が
  // 要る（ADR 0126）。**貼るまで押せない理由を出し、貼ったら消す。**
  test("あった：URL を貼っていないとき", async ({ page }) => {
    const mock = baseMock();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            unconfirmedItems: [
              {
                itemId: "",
                kind: "issue" as const,
                title: "確認できていないほう",
                body: "",
                localId: "i9",
                action: "created" as const,
                confirmed: false,
                recordId: 9,
              },
            ],
          }
        : a,
    );
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    const present = detail.getByRole("button", {
      name: "あった （確認できていないほう）",
    });
    const reason = "URL を貼るまで「あった」は押せません。";
    await expectBlockedReason(present, reason);

    await detail
      .getByLabel("見つけた draft issue の URL（確認できていないほう）")
      .fill("https://github.com/users/acme/projects/1?itemId=42");
    await expect(present).toBeEnabled();
    await expect(detail.getByText(reason)).toBeHidden();
  });

  test("理由の要素が消えたら落ちる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);

    const menu = await openBoardMenu(page);
    const button = menu.getByRole("button", { name: "作成先を変更" });
    await expectBlockedReason(button, "保存してから作成先を変更できます");

    // 理由の本文だけを消す。ボタンは押せないまま、指す先が無くなる。
    await page.locator("#target-change-blocked").evaluate((el) => el.remove());

    await expect(
      expectBlockedReason(button, "保存してから作成先を変更できます"),
    ).rejects.toThrow();
  });
});

/**
 * 形の規約のうち、静的解析では見えないもの。
 *
 * **jsx-a11y と重ならない。** あちらは JSX の属性しか見ないので、実際に描いた
 * 色のコントラストは見えない。入れた時点で `.hint` が 4.48:1（AA は 4.5:1）で
 * 落ちていた。**押せない理由を出しているのが、その `.hint` だった。**
 *
 * **ライトとダークの両方で掛ける**（ADR 0055）。色は変数を差し替えるだけなので、
 * 片方で通っても、もう片方の文字色が AA を切っていることは見えない。
 */
/*
 * キャンバスのメニューの入口（≡）の名前（#299）。入口は Excalidraw が描く
 * アイコンだけのボタンで、名前は etoki が外から付けている（`useMenuTriggerName`）。
 * 「ボード一覧へ戻る」の口はこのメニューの中にしか無い。
 *
 * **置き方を切り替えても名前が残ることを見る。** Excalidraw は広い画面と
 * スマホで入口を作り直すので、開いた時点の 1 つにだけ付ける形だと、切り替えた
 * あとの入口が名前を失う。axe は開いた時点の置き方でしか掛けていない。
 */
test.describe("メニューの入口の名前", () => {
  test("広い画面からスマホの幅に変えても、入口は名前を持つ", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    const trigger = page.getByRole("button", { name: "メニュー", exact: true });
    await expect(trigger).toBeVisible();

    await page.setViewportSize({ width: 375, height: 812 });
    await expect(page.locator(".board")).toHaveAttribute("data-layout", "phone");
    await expect(trigger).toBeVisible();

    // 名前で引いた入口が、本当にメニューを開く入口であること。
    await trigger.click();
    await expect(
      page.getByRole("button", { name: "ボード一覧へ戻る", exact: true }),
    ).toBeVisible();
  });
});

for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`axe（etoki が書いた DOM・${colorScheme}）`, () => {
    test.use({ colorScheme });

    /*
     * ログイン画面。**ボードを開く経路からは一度も通らない**ので、他の検査に
     * ついでに掛かることがない。主となる操作のボタン（`button.primary`）と、
     * 絵に添えた説明が出るのもこの画面だけ。
     */
    test("ログイン画面", async ({ page }) => {
      await installApi(page, authRequiredMock());

      await page.goto("/");
      await page.getByRole("button", { name: "GitHub でログイン" }).waitFor();

      await expectNoAxeViolations(page);
    });

    // 取り消して戻ってきたときの知らせ（#515）。**印を付けて戻らないと DOM に
    // 出ない。** 失敗の帯とは別の色を使うので、ここで描いて確かめる。
    test("ログイン画面で、取り消したことを出している状態", async ({ page }) => {
      await installApi(page, authRequiredMock());

      await page.goto("/?login=cancelled");
      await page.getByText("GitHub でのログインを取り消しました。").waitFor();

      await expectNoAxeViolations(page);
    });

    /*
     * キャンバスのメニュー（ADR 0065）。**開かないと DOM に出ない**ので、他の
     * 検査では一度も掛かっていない。etoki の項目と、押せない理由の文
     * （ADR 0066）が両方出る状態にして掛ける。未保存にしておけば「作成先を変更」
     * が押せなくなり、理由の文がメニューの中に出る。
     */
    test("メニューを開いた状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await drawRectangle(page);
      const menu = await openBoardMenu(page);
      await menu.getByText("保存してから作成先を変更できます").waitFor();

      await expectNoAxeViolations(page);
    });

    test("ボードの一覧", async ({ page }) => {
      await installApi(page, baseMock());

      await page.goto("/");
      await page.locator(".board-list").waitFor();

      await expectNoAxeViolations(page);
    });

    // カードに出す、作成が途中で止まった知らせ（#442）。**作成がこけたボードが
    // 無いと DOM に出ない**ので、上の一覧の検査には掛かっていない。色と、
    // `aria-describedby` の指す先を描いて確かめる。
    test("ボードの一覧で、作成が途中で止まった知らせが出ている状態", async ({ page }) => {
      const mock = baseMock();
      mock.annotations[BOARD_ID] = annotations().map((a) =>
        a.id === ANNOTATION_IDS.created
          ? {
              ...a,
              lastRunOutcome: "incomplete" as const,
              unconfirmedItems: [
                {
                  itemId: "",
                  kind: "issue" as const,
                  title: "確認できていないほう",
                  body: "本文",
                  localId: "i9",
                  action: "created" as const,
                  confirmed: false,
                },
              ],
            }
          : a,
      );
      await installApi(page, mock);

      await page.goto("/");
      const warnings = page.locator(".board-card-warnings > *");
      await expect(warnings).toHaveCount(2);

      await expectNoAxeViolations(page);
    });

    /*
     * 新しいボードのダイアログと、利用者のメニュー（#200）。**どちらも開かないと
     * 見えない**ので、一覧の検査には中身が掛かっていない。メニューはログインした
     * 構成にしか出ない。
     */
    test("新しいボードのダイアログを開いた状態", async ({ page }) => {
      await installApi(page, baseMock());
      await page.goto("/");
      await newBoardDialog(page);

      await expectNoAxeViolations(page);
    });

    // GitHub が未設定の構成では、作成先を選ばずに作ることをダイアログで言う
    // （ADR 0090）。**その構成でしか出ない文**なので、上の検査には掛かっていない。
    test("新しいボードのダイアログを開いた状態（GitHub が未設定）", async ({ page }) => {
      const mock = baseMock();
      mock.capabilities = {
        status: 200,
        body: {
          interpretation: true,
          diagramDraft: true,
          creation: false,
          mcpConnections: false,
        },
      };
      await installApi(page, mock);
      await page.goto("/");
      const dialog = await newBoardDialog(page);
      await dialog.getByText("作成先は選ばずに作ります", { exact: false }).waitFor();

      await expectNoAxeViolations(page);
    });

    /*
     * 作成先の Project を選んで、足りないフィールドが出た状態（ADR 0088）。
     * **選ぶまで DOM に出ない**ので、ほかの検査には掛かっていない。注意の色の
     * コントラストはここでしか測れない。
     */
    test("作成先の Project を選び、足りないフィールドが出た状態", async ({ page }) => {
      const mock = baseMock();
      mock.projectFields = {
        PVT_1: {
          status: 200,
          body: { projectId: "PVT_1", status: "missing", missingFields: ["parent"] },
        },
      };
      await openBoardWithMock(page, mock);
      await chooseFromMenu(page, "作成先を変更");
      await picker(page)
        .getByRole("button", { name: /acme\/web/ })
        .click();
      await picker(page).getByRole("button", { name: "#1 ロードマップ" }).click();
      await picker(page).getByText("がありません", { exact: false }).waitFor();

      await expectNoAxeViolations(page);
    });

    test("利用者のメニューを開いた状態", async ({ page }) => {
      const mock = baseMock();
      mock.session = { status: 200, body: signedIn() };
      await installApi(page, mock);
      await page.goto("/");
      await page.getByRole("button", { name: "Octo Cat" }).click();
      await page.getByRole("button", { name: "ログアウト" }).waitFor();

      await expectNoAxeViolations(page);
    });

    /*
     * MCP のクライアントへの許可（ADR 0076）。同意の画面は `/oauth/authorize` から
     * 転送されたときにしか出ず、接続のダイアログは開かないと DOM に出ない。
     */
    test("同意の画面", async ({ page }) => {
      await installApi(page, withConnections(baseMock()));
      await page.goto(CONSENT_PATH);
      await page.getByRole("button", { name: "許可する" }).waitFor();

      await expectNoAxeViolations(page);
    });

    test("MCP の接続のダイアログを開いた状態", async ({ page }) => {
      await installApi(page, withConnections(baseMock()));
      await page.goto("/");
      await page.getByRole("button", { name: "Octo Cat" }).click();
      await page.getByRole("button", { name: "MCP の接続" }).click();
      await page.getByRole("button", { name: "Claude Code の接続を取り消す" }).waitFor();

      await expectNoAxeViolations(page);
    });

    test("ボードを開いた状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());

      await expectNoAxeViolations(page);
    });

    // 図のドラフトのチャットは、右のパネルのタブの 1 つ（ADR 0065）。
    // **開かないと DOM に出ない**ので、上の 2 つでは一度も掛かっていない。
    // 生成結果を出したところまで開けて、`.diagram-mermaid` と
    // 「ここまでのやりとり」まで含めて見る。
    test("図のドラフトを生成した状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());

      await openPanelTab(page, "etoki AI");
      await page.getByLabel("図への指示").fill("注文から出荷までの流れ");
      await page.getByRole("button", { name: "生成", exact: true }).click();
      await page.locator(".diagram-mermaid").waitFor();

      await expectNoAxeViolations(page);
    });

    // 置き直せない理由は、置いたあとにしか DOM に出ない（ADR 0040 の追記）。
    // 上の「生成した状態」では一度も掛かっていない。
    test("図のドラフトを置いた状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());

      await openPanelTab(page, "etoki AI");
      await page.getByLabel("図への指示").fill("注文から出荷までの流れ");
      await page.getByRole("button", { name: "生成", exact: true }).click();
      await page.getByRole("button", { name: "キャンバスに置く" }).click();
      await page.locator("#diagram-placed").waitFor();

      await expectNoAxeViolations(page);
    });

    // mermaid の貼り付けは、図のドラフトのタブの中で切り替えて出す（ADR 0062、
    // `DiagramTab`）。**開かないと DOM に出ない。** 構文エラーまで出して、失敗の
    // 帯と畳んだ本文を含めて見る。
    test("mermaid の貼り付けで構文エラーを出した状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());

      await openMermaidPaste(page);
      await page.getByLabel("貼る mermaid").fill("flowchart TD\n  A[[[[ -->");
      await page.getByRole("button", { name: "キャンバスに置く" }).click();
      await page.locator(".mermaid-paste .error").waitFor();

      await expectNoAxeViolations(page);
    });

    // 作った項目の説明は、選択の外れた（薄く描く）行の中に出る（ADR 0052）。
    // **作成が済まないと DOM に出ない**ので、上の 2 つでは一度も掛かっていない。
    test("作成が済んだ下書き", async ({ page }) => {
      await installApi(page, baseMock());

      await page.goto("/");
      await openBoard(page, BOARD_NAME);

      const card = annotationCard(page, "ログイン");
      const detail = annotationDetail(page, "ログイン");
      await interpret(card);
      await detail.getByRole("button", { name: "GitHub に作成する" }).click();
      await detail.getByText("3 件を作成しました。").waitFor();
      // 検査したいのは作成済みの印が付いた下書き。完了の文言は作成結果だけで
      // 出るので、下書きへの反映まで待たないと通常の下書きを検査して通る。
      await expect(detail.locator(".badge-created", { hasText: "作成した" })).toHaveCount(
        3,
      );
      await expect(
        detail.getByText(
          "作成しました。選び直すと、作成した draft issue を書き換えます。",
        ),
      ).toHaveCount(3);

      await expectNoAxeViolations(page);
    });

    // 作れた epic を書き換えずに親にする子の説明（ADR 0134）。**作成が途中で
    // 止まらないと DOM に出ない**ので、上の検査では一度も掛かっていない。
    test("作れた epic の子を、epic を書き換えずに送る下書き", async ({ page }) => {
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
      await installApi(page, mock);

      await page.goto("/");
      await openBoard(page, BOARD_NAME);

      const card = annotationCard(page, "ログイン");
      const detail = annotationDetail(page, "ログイン");
      await interpret(card);
      await detail.getByRole("button", { name: "GitHub に作成する" }).click();
      await expect(
        detail.getByText(
          "作成済みの epic「ログイン基盤」の子として作られます。epic は書き換えません。",
        ),
      ).toHaveCount(2);

      await expectNoAxeViolations(page);
    });

    // 届いたか分からない書き込みの帯（ADR 0056）。**「作れた」とも「失敗した」とも
    // 見えない色**に寄せてあるので、コントラストは描いて測るしかない。
    // **作成がこけないと DOM に出ない**ので、上の検査では一度も掛かっていない。
    test("届いたか分からない書き込みが出ている状態", async ({ page }) => {
      const mock = baseMock();
      mock.annotations[BOARD_ID] = annotations().map((a) =>
        a.id === ANNOTATION_IDS.created
          ? {
              ...a,
              unconfirmedItems: [
                {
                  itemId: "",
                  kind: "issue" as const,
                  title: "確認できていないほう",
                  body: "本文",
                  localId: "i9",
                  action: "created" as const,
                  confirmed: false,
                  // 見た結果を記録する口（ADR 0126）も描かれた状態で掛ける。
                  recordId: 9,
                },
              ],
            }
          : a,
      );
      await installApi(page, mock);

      await page.goto("/");
      await openBoard(page, BOARD_NAME);
      // カードには件数を、詳細には一覧を出す（#201）。両方が描かれた状態で掛ける。
      await annotationCard(page, "パスワード再設定")
        .locator(".annotation-warning")
        .waitFor();
      const detail = await openAnnotationDetail(page, "パスワード再設定");
      await detail.locator(".unconfirmed-items").waitFor();

      await expectNoAxeViolations(page);
    });

    // 削除の確認は etoki が自前で `role` を書いている唯一の場所（ADR 0042）。
    // **開かないと DOM に出ない**ので、上の 2 つでは一度も掛かっていない。
    test("削除の確認を開いた状態", async ({ page }) => {
      const mock = baseMock();
      // 件数は文言そのもの。0 件だと分岐の片方しか描かれない。
      mock.deletion = {
        [BOARD_ID]: {
          status: 200,
          body: { recordedItemCount: 3, unconfirmedWriteCount: 0 },
        },
      };
      await openBoardWithMock(page, mock);

      await chooseFromMenu(page, "ボードを削除");
      await page.getByRole("alertdialog").waitFor();

      await expectNoAxeViolations(page);
    });

    // 右のパネルを畳んだ帯（#202）。開くまで DOM に出ない。件数を添えた縦書きの
    // ボタンが並ぶ唯一の場所。
    test("右のパネルを畳んだ状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());

      await page.getByRole("button", { name: "パネルを閉じる" }).click();
      await page.getByRole("navigation", { name: "パネル" }).waitFor();

      await expectNoAxeViolations(page);
    });

    // 注釈の詳細（#201）。**GitHub にあるものと実行の履歴は押すまで DOM の上で
    // 隠れていて**、解釈の検査ではどちらも開かない。両方を開き、詳細を開いた
    // 直後の焦点（面そのもの）も含めて掛ける。
    test("注釈の詳細で GitHub にあるものと実行の履歴を開いた状態", async ({ page }) => {
      const mock = baseMock();
      mock.runs = { [ANNOTATION_IDS.created]: { status: 200, body: historyRuns() } };
      await openBoardWithMock(page, mock);

      const detail = await openAnnotationDetail(page, "パスワード再設定");
      await detail.getByRole("button", { name: "GitHub にある 2 件" }).click();
      await detail.getByRole("button", { name: "実行の履歴" }).click();
      await detail.getByRole("button", { name: "履歴を読み込む" }).click();
      await detail.locator(".run-history").getByText("再設定メールを送る").waitFor();

      await expectNoAxeViolations(page);
    });

    // 使い方のダイアログ（ADR 0094）も開くまで DOM に出ない。見出し・リスト・
    // 用語の並びがあり、文字の色のコントラストもここで見る。
    test("使い方のダイアログを開いた状態", async ({ page }) => {
      await openBoardWithMock(page, baseMock());

      await openUsageGuide(page);

      await expectNoAxeViolations(page);
    });

    // ボードの背景のダイアログ（ADR 0093）も、開くまで DOM に出ない。先に
    // 書き換えられていた状態にして、書きかけ・理由・いまの背景が全部出た形で掛ける。
    test("ボードの背景のダイアログで、先に書き換えられていたと出た状態", async ({
      page,
    }) => {
      const mock = baseMock();
      await openBoardWithMock(page, mock);

      const dialog = await openPremiseDialog(page);
      await dialog
        .getByRole("textbox", { name: "ボードの背景", exact: true })
        .fill("自分の背景");
      mock.details[BOARD_ID] = { ...board(), premise: "ほかの人の背景" };
      await dialog.getByRole("button", { name: "保存", exact: true }).click();
      await dialog.getByRole("region", { name: "いまの背景" }).waitFor();

      await expectNoAxeViolations(page);
    });

    // 解釈結果は画面の中でいちばん要素が多い。作る前に読ませる場所なので
    // （ADR 0024）、読めないものが混じっていないかをここで見る。
    test("解釈結果を出した状態", async ({ page }) => {
      const mock = baseMock();
      // 絵の外から添えたもの（ADR 0093）も載せる。種別の印と背景の本文が並ぶ。
      mock.details[BOARD_ID] = { ...board(), premise: "acme/web のフロントエンド" };
      mock.interpret = {
        status: 200,
        body: {
          ...interpretation(),
          context: {
            premise: "acme/web のフロントエンド",
            otherItems: [{ kind: "epic", title: "決済" }],
            omittedOtherItems: 1,
          },
        },
      };
      await openBoardWithMock(page, mock);

      const card = annotationCard(page, "ログイン");
      const detail = annotationDetail(page, "ログイン");
      await interpret(card);
      await detail.getByRole("button", { name: "GitHub に作成する" }).waitFor();
      // 畳んだままでは中を見られない。作成前に読ませる本文まで含めて掛ける。
      for (const summary of await detail.getByText("本文", { exact: true }).all()) {
        await summary.click();
      }
      await detail.getByText(/^絵の外から添えたもの/).click();
      await detail.getByText("決済", { exact: true }).waitFor();
      // 足した項目（#436）も並べる。取り除くボタンは足した項目にしか出ない。
      await detail.getByRole("button", { name: "項目を足す" }).click();
      await detail.getByRole("button", { name: "4 件目を取り除く" }).waitFor();

      await expectNoAxeViolations(page);
    });

    // 書き換える前の差分と、GitHub で直されていた項目（ADR 0125）。差分の行の地は
    // 危険と成功の地の変数で、**開かないと DOM に出ない**（畳んだ差分は開いてから
    // 見る）。直された項目の帯は作成が 409 で止まらないと出ない。
    test("GitHub で直されていた項目と差分を開いた状態", async ({ page }) => {
      const mock = matchedInterpretationMock();
      mock.createItems = { status: 409, body: editedOnGitHubConflict() };
      await openBoardWithMock(page, mock);

      const card = annotationCard(page, "セッション管理");
      const detail = annotationDetail(page, "セッション管理");
      await interpret(card);
      await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
      await detail.locator(".github-edited").waitFor();
      await detail.getByText("前回 etoki が書いた内容 → 今回送る内容").click();
      await detail.locator("details.update-diff[open] .line-diff").first().waitFor();

      await expectNoAxeViolations(page);
    });

    // 更新先が issue に変換されていた項目（#434）。作成が 409 で止まらないと出ず、
    // 新しく作るに倒すと「もう 1 つできる」の文が出る。両方を見る。
    test("issue に変換されていた更新先を、新しく作るに倒した状態", async ({ page }) => {
      const mock = matchedInterpretationMock();
      mock.createItems = { status: 409, body: unavailableConflict() };
      await openBoardWithMock(page, mock);

      const card = annotationCard(page, "セッション管理");
      const detail = annotationDetail(page, "セッション管理");
      await interpret(card);
      await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
      await detail.locator(".github-gone").waitFor();
      await expectNoAxeViolations(page);

      await detail.getByLabel("1 件目を更新するか新しく作るか").selectOption("create");
      await detail
        .getByText("変換された issue とは別に、draft issue をもう 1 つ作ります。")
        .waitFor();
      await expectNoAxeViolations(page);
    });

    // 作るものは無い、という答え（ADR 0103）。下書きの代わりに読みの文が出る。
    test("作るものは無いという答えを出した状態", async ({ page }) => {
      const mock = baseMock();
      mock.interpret = {
        status: 200,
        body: {
          ...interpretation(),
          summary: "感想のメモで、作るものは見当たりません。",
          items: [],
        },
      };
      await openBoardWithMock(page, mock);

      const card = annotationCard(page, "ログイン");
      const detail = annotationDetail(page, "ログイン");
      await interpret(card);
      await detail.getByText(/作るものは無い、と読みました/).waitFor();

      await expectNoAxeViolations(page);
    });

    /*
     * スマホの置き方（#199）。右上と下の帯の中身は Excalidraw の外の帯に移り、
     * パネルと詳細は全面に開く。**どれも広い画面の検査には一度も掛からない。**
     * 帯は拡張点の外なので、`ETOKI_INSIDE_CANVAS` に足さなくても検査に入る。
     */
    test.describe("スマホの大きさ", () => {
      test.use({ viewport: { width: 375, height: 812 } });

      test("ボード", async ({ page }) => {
        await openBoardWithMock(page, baseMock());
        await drawRectangle(page);
        await page.locator(".board-bar-status .dirty").waitFor();

        await expectNoAxeViolations(page);
      });

      test("全面のパネルと詳細", async ({ page }) => {
        await openBoardWithMock(page, baseMock());
        await openPanelTab(page, "絵解いた");

        await expectNoAxeViolations(page);

        await interpret(annotationCard(page, "ログイン"));
        await annotationDetail(page, "ログイン")
          .getByRole("button", { name: "GitHub に作成する" })
          .waitFor();

        await expectNoAxeViolations(page);
      });
    });

    // 通知は**失敗しないと DOM に出ない**（ADR 0058）。出ている状態で axe を
    // 通さないと、role や名前が崩れても気づく経路が無い。通知には「再試行」と
    // 「閉じる」が並ぶので、名前の衝突もここで見る。
    test("通知が出ている状態で違反が無い", async ({ page }) => {
      const mock = baseMock();
      mock.saveSceneError = {
        status: 500,
        body: { code: "internal", error: "internal error" },
      };
      await openBoardWithMock(page, mock);
      await drawRectangle(page);
      await saveScene(page);
      await expect(page.getByRole("alert")).toContainText("保存できませんでした");

      await expectNoAxeViolations(page);
    });
  });
}

/**
 * キャンバスの中に置いた etoki の部品が、etoki の色を読んでいるか（ADR 0065）。
 *
 * **axe では見えない。** ライブラリの層に重なっていて背景が決まらないので、
 * 色の検査は違反ではなく判定不能になる（`helpers/a11y.ts`）。一方でライブラリは
 * `.excalidraw` に `--color-warning` などを自前で持っていて、中に置いた部品は
 * そちらの薄い色を読む。実際に、右上の「未保存」がほぼ読めない色になっていた。
 *
 * **値ではなく、外で同じ変数を読んだ色と比べる。** 値を書き写すと、配色を
 * 変えた日にここだけが古くなる。
 */
for (const colorScheme of ["light", "dark"] as const) {
  test.describe(`キャンバスの中の etoki の部品（${colorScheme}）`, () => {
    test.use({ colorScheme });

    test("ライブラリと名前がぶつかる色も、外と同じ色で読む", async ({ page }) => {
      await openBoardWithMock(page, baseMock());
      await drawRectangle(page);

      // 右上の「未保存」は --color-warning を読む。
      const dirty = page.locator(".excalidraw .board-status .dirty");
      await expect(dirty).toBeVisible();
      expect(await colorOf(dirty)).toBe(
        await colorOutsideCanvas(page, "--color-warning"),
      );

      // メニューの「ボードを削除」は --color-danger を読む。
      const menu = await openBoardMenu(page);
      const deleteItem = menu.getByRole("button", { name: "ボードを削除" });
      expect(await colorOf(deleteItem)).toBe(
        await colorOutsideCanvas(page, "--color-danger"),
      );
    });
  });
}

async function colorOf(locator: Locator): Promise<string> {
  return locator.evaluate((el) => getComputedStyle(el).color);
}

/** キャンバスの外（body 直下）で、その変数を文字色に使ったときの色。 */
async function colorOutsideCanvas(page: Page, variable: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement("span");
    probe.style.color = `var(${name})`;
    document.body.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  }, variable);
}
