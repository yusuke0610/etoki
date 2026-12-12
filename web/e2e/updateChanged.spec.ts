import { expect, test } from "@playwright/test";

import {
  annotationCard,
  annotationDetail,
  interpret,
  openBoardWithMock,
} from "./helpers/board";
import {
  editedOnGitHubConflict,
  matchedInterpretationMock,
  renamedEpicMock,
  unavailableConflict,
} from "./helpers/fixtures";

// 3 状態判定の changed には、これまで「重複を作るか、何もしないか」しか出口が
// 無かった（ADR 0026）。作る前に何が起きるのかを見せる。
test.describe("changed の注釈を更新する", () => {
  test("書き換える項目には更新の印が付く", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    // 更新は前の内容を消す。作成と同じ見た目にしない。
    //
    // **印だけに絞って引く。** 同じ行には切り替えの選択肢（「更新する」）も
    // 並ぶので、前方一致で引くと 2 つ見つかる。
    const updating = detail.locator(".draft-item").filter({
      has: page.getByLabel("1 件目のタイトル"),
    });
    await expect(updating.getByText("更新", { exact: true })).toBeVisible();

    const creating = detail.locator(".draft-item").filter({
      has: page.getByLabel("2 件目のタイトル"),
    });
    await expect(creating.getByText("更新", { exact: true })).toBeHidden();
  });

  // draft issue は削除できない。etoki にできるのは「残ります」と見せるところまで。
  test("今回書き換わらないものを取り残しとして出す", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    const leftBehind = detail.locator(".left-behind");
    await expect(leftBehind).toContainText("1 件");
    await expect(leftBehind).toContainText("触らないほう");
    // 書き換わるほうは取り残しではない。
    await expect(leftBehind).not.toContainText("セッションの有効期限");
  });

  // epic のタイトルを書き換えるときに子を外すと、子の Parent は前のタイトルを
  // 指したまま残り、親を失う（#298）。親を失うことは黙って起こさない（ADR 0024）。
  test("epic のタイトルが変わるときに子を外すと、Parent が前のタイトルを指して残ると言う", async ({
    page,
  }) => {
    await openBoardWithMock(page, renamedEpicMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    // 子も送るあいだは、親を失うものが無い。
    await expect(detail.locator(".left-behind")).toHaveCount(0);

    await detail.getByLabel("2 件目を作成する").uncheck();

    const leftBehind = detail.locator(".left-behind");
    await expect(leftBehind).toContainText("パスワード再設定");
    await expect(leftBehind).toContainText(
      "epic「ログイン基盤」のタイトルを「認証基盤」に書き換えます",
    );
    await expect(leftBehind).toContainText(
      "GitHub の Parent が「ログイン基盤」を指したまま残ります",
    );
  });

  // 外した項目は作られないので、その更新先は取り残しに戻る。押す前に見せる。
  test("更新する項目を外すと取り残しが増える", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    await detail.getByLabel("1 件目を作成する").uncheck();

    const leftBehind = detail.locator(".left-behind");
    await expect(leftBehind).toContainText("2 件");
    await expect(leftBehind).toContainText("セッションの有効期限");
  });

  // 対応づけを解釈させるのは LLM でも、決めるのは開発者（ADR 0026）。指す先が
  // GitHub から消えていると、更新のままでは作成が必ず 502 になり、解釈を
  // やり直しても同じところで止まりうる。ここが無いと出口が項目ごと外すことしか
  // 無くなる。
  test("更新をやめて新しく作るに切り替えられる", async ({ page }) => {
    const mock = await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    const updating = detail.locator(".draft-item").filter({
      has: page.getByLabel("1 件目のタイトル"),
    });
    await expect(updating.getByText("更新", { exact: true })).toBeVisible();

    await detail
      .getByLabel("1 件目を更新するか新しく作るか")
      .selectOption({ label: "新しく作る" });

    // 印は消える。LLM が言ったこととの差は残す。
    await expect(updating.getByText("更新", { exact: true })).toBeHidden();
    await expect(
      updating.getByText("絵解きの結果では、既存の draft issue の更新でした"),
    ).toBeVisible();

    // そこへは書かないので、更新先は取り残しに戻る（押す前に見せる）。
    const leftBehind = detail.locator(".left-behind");
    await expect(leftBehind).toContainText("2 件");
    await expect(leftBehind).toContainText("セッションの有効期限");

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("件を作成しました。")).toBeVisible();

    expect(mock.createRequests).toHaveLength(1);
    const sent = mock.createRequests[0]?.items ?? [];
    expect(sent.map((it) => [it.localId, it.previousItemId])).toEqual([
      ["i1", undefined],
      ["i2", undefined],
    ]);
  });

  // 押す直前に読むのは帯の文（#289）。項目ごとの印は本文が長いと見える範囲に
  // 入らないので、帯でも作るものと書き換えるものを分けて数える。**ボタンの説明
  // として引く。** 読み上げに届いていることまで一緒に見る（ADR 0039）。
  test("押す直前の帯が、作るものと書き換えるものを分けて言う", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    // ボタンの語も送るものに合わせて変わる（ADR 0125）。
    const create = detail.getByRole("button", { name: "GitHub に作成・更新する" });
    await expect(create).toHaveAccessibleDescription(
      "作成も更新も取り消せません。acme/web › #1 ロードマップ に 1 件を作り、1 件を書き換えます。" +
        "前回作った 1 件は書き換わりません。",
    );

    // 書き換えるものだけになったら、作るとは言わない。
    await detail.getByLabel("2 件目を作成する").uncheck();
    const update = detail.getByRole("button", { name: "GitHub で更新する" });
    await expect(update).toHaveAccessibleDescription(
      "更新は取り消せません。acme/web › #1 ロードマップ の draft issue 1 件を書き換えます。" +
        "前回作った 1 件は書き換わりません。",
    );

    // 新しく作るに倒すと、その項目は作るほうに数え、更新先は取り残しに戻る。
    await detail
      .getByLabel("1 件目を更新するか新しく作るか")
      .selectOption({ label: "新しく作る" });
    await expect(
      detail.getByRole("button", { name: "GitHub に作成する" }),
    ).toHaveAccessibleDescription(
      "作成は取り消せません。選んだ 1 件を acme/web › #1 ロードマップ に作ります。" +
        "前回作った 2 件は書き換わりません。",
    );
  });

  // LLM が「新しく作る」と答えた項目には指す先が無い。選ばせるものが無い。
  test("新規の項目には切り替えを出さない", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    await expect(detail.getByLabel("1 件目を更新するか新しく作るか")).toBeVisible();
    await expect(detail.getByLabel("2 件目を更新するか新しく作るか")).toBeHidden();
  });

  // 件数だけでは GitHub 側に何が増えたのか分からない。更新は増えない。
  test("作成結果に作成と更新の内訳が出る", async ({ page }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = {
      status: 201,
      body: {
        runId: 9,
        createdAt: "2026-08-05T12:00:00Z",
        items: [
          {
            itemId: "PVTI_old",
            kind: "issue",
            title: "セッションの有効期限を延ばす",
            body: "書き直した本文",
            localId: "i1",
            action: "updated",
            confirmed: true,
          },
          {
            itemId: "PVTI_new",
            kind: "issue",
            title: "新しく足す issue",
            body: "",
            localId: "i2",
            action: "created",
            confirmed: true,
          },
        ],
      },
    };

    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();

    const result = detail.locator(".creation-result");
    await expect(result).toContainText("1 件を作成し、1 件を更新しました");
    // 書き換えた行にだけ印が付く。
    await expect(
      result
        .locator("li")
        .filter({ hasText: "セッションの有効期限を延ばす" })
        .getByText("更新"),
    ).toBeVisible();

    // 下書きの印も、作ったか書き換えたかで分ける（#513）。書き換えたものを
    // 「作成した」と言うと、新しく作ったのか書き換えたのかを取り違える。**種類ごとに
    // 見る。** 片方だけ見ると、全部を同じ印にしても通る。
    const row = (ordinal: number) =>
      detail.locator(".draft-item").filter({
        has: page.getByLabel(`${ordinal} 件目のタイトル`),
      });
    await expect(row(1).locator(".badge")).toHaveText("更新した");
    await expect(
      row(1).getByText(
        "更新しました。選び直すと、同じ draft issue をもう一度書き換えます。",
      ),
    ).toBeVisible();
    await expect(row(2).locator(".badge")).toHaveText("作成した");
    await expect(
      row(2).getByText("作成しました。選び直すと、作成した draft issue を書き換えます。"),
    ).toBeVisible();
  });

  test("対応づけは作成リクエストにそのまま載る", async ({ page }) => {
    const mock = await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
    await expect(detail.getByText("件を作成しました。")).toBeVisible();

    expect(mock.createRequests).toHaveLength(1);
    const sent = mock.createRequests[0]?.items ?? [];
    expect(sent.map((it) => [it.localId, it.previousItemId])).toEqual([
      ["i1", "PVTI_old"],
      ["i2", undefined],
    ]);
  });
});

// 書き換えは前の内容を丸ごと置き換え、取り消せない（ADR 0125）。押す前に
// 何を書き換えるかを見せ、GitHub で直されていたら上書きを選ぶまで送らない。
test.describe("書き換える前に差分を見せる", () => {
  test("前回 etoki が書いた内容との差分を、項目ごとに畳んで出す", async ({ page }) => {
    await openBoardWithMock(page, matchedInterpretationMock());

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    const updating = detail.locator(".draft-item").filter({
      has: page.getByLabel("1 件目のタイトル"),
    });
    const diff = updating.locator("details.update-diff");
    await expect(diff).not.toHaveAttribute("open");
    await diff.getByText("前回 etoki が書いた内容 → 今回送る内容").click();

    const title = diff.getByRole("list", { name: "タイトルの差分" });
    await expect(title.locator(".diff-removed")).toHaveText(/セッションの有効期限$/);
    await expect(title.locator(".diff-added")).toHaveText(
      /セッションの有効期限を延ばす$/,
    );
    await expect(
      diff.getByRole("list", { name: "本文の差分" }).locator(".diff-added"),
    ).toHaveText(/書き直した本文$/);

    // 新しく作る項目には比べる相手が無い。
    const creating = detail.locator(".draft-item").filter({
      has: page.getByLabel("2 件目のタイトル"),
    });
    await expect(creating.locator("details.update-diff")).toHaveCount(0);
  });

  test("GitHub で直されていたら、いまの内容を見せ、上書きを選んでから送る", async ({
    page,
  }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: editedOnGitHubConflict() };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();

    const updating = detail.locator(".draft-item").filter({
      has: page.getByLabel("1 件目のタイトル"),
    });
    await expect(updating.getByText(/GitHub で直されています/)).toBeVisible();
    const edited = updating.locator(".github-edited details");
    await expect(edited).toHaveAttribute("open");
    await expect(
      edited.getByRole("list", { name: "本文の差分" }).locator(".diff-removed"),
    ).toHaveText(/GitHub で足した受け入れ条件$/);

    // 上書きを選ぶまで押させない。理由は本文で出す。
    const button = detail.getByRole("button", { name: "GitHub に作成・更新する" });
    await expect(button).toBeDisabled();
    await expect(
      detail.getByText(
        "GitHub で直された項目があります。上書きするか、選択を外してください。",
      ),
    ).toBeVisible();

    await updating.getByLabel("1 件目は GitHub の内容を上書きする").check();
    await expect(button).toBeEnabled();

    mock.createItems = {
      status: 201,
      body: {
        runId: 9,
        createdAt: "2026-08-05T12:00:00Z",
        items: [
          {
            itemId: "PVTI_old",
            kind: "issue",
            title: "セッションの有効期限を延ばす",
            body: "書き直した本文",
            localId: "i1",
            action: "updated",
            confirmed: true,
          },
          {
            itemId: "PVTI_new",
            kind: "issue",
            title: "新しく足す issue",
            body: "",
            localId: "i2",
            action: "created",
            confirmed: true,
          },
        ],
      },
    };
    await button.click();
    await expect(detail.getByText("1 件を作成し、1 件を更新しました")).toBeVisible();

    // 1 回目は版を載せず、2 回目は見せた版だけを載せる。
    expect(mock.createRequests).toHaveLength(2);
    const versions = (n: number) =>
      (mock.createRequests[n]?.items ?? []).map((it) => [
        it.localId,
        it.overwriteVersion,
      ]);
    expect(versions(0)).toEqual([
      ["i1", undefined],
      ["i2", undefined],
    ]);
    expect(versions(1)).toEqual([
      ["i1", "v-github-1"],
      ["i2", undefined],
    ]);
  });

  test("上書きせずに選択を外せば、残りだけを送れる", async ({ page }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: editedOnGitHubConflict() };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
    await expect(detail.getByText(/GitHub で直されています/)).toBeVisible();

    await detail.getByLabel("1 件目を作成する").uncheck();
    await expect(
      detail.getByText("選択を外したので送りません。GitHub の内容はそのまま残ります。"),
    ).toBeVisible();
    await expect(detail.getByLabel("1 件目は GitHub の内容を上書きする")).toHaveCount(0);
    const button = detail.getByRole("button", { name: "GitHub に作成する" });
    await expect(button).toBeEnabled();

    mock.createItems = {
      status: 201,
      body: {
        runId: 9,
        createdAt: "2026-08-05T12:00:00Z",
        items: [
          {
            itemId: "PVTI_new",
            kind: "issue",
            title: "新しく足す issue",
            body: "",
            localId: "i2",
            action: "created",
            confirmed: true,
          },
        ],
      },
    };
    await button.click();
    await expect(detail.getByText("1 件を作成しました。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(2);
    expect((mock.createRequests[1]?.items ?? []).map((it) => it.localId)).toEqual(["i2"]);
  });
});

// 更新先が GitHub で issue に変換されたか消されていたら、押したときに止める
// （#434）。etoki は draft issue でないものを書き換えない。
test.describe("draft issue でなくなっていた更新先", () => {
  const blocked =
    "GitHub で issue に変換されたか消された項目があります。選択を外すか、「新しく作る」に切り替えてください。";

  test("issue に変換されていたら止め、新しく作るに倒すと、もう 1 つできると言ってから送る", async ({
    page,
  }) => {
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
    await expect(
      updating.getByText(
        "GitHub で issue に変換されています。etoki は issue を書き換えません。",
      ),
    ).toBeVisible();
    await expect(
      updating.getByText("選択を外すか、「新しく作る」に切り替えてください。"),
    ).toBeVisible();
    // 書く相手が無いので、差分は出さない。
    await expect(updating.locator("details.update-diff")).toHaveCount(0);

    const button = detail.getByRole("button", { name: "GitHub に作成・更新する" });
    await expect(button).toBeDisabled();
    await expect(detail.getByText(blocked)).toBeVisible();

    await updating.getByLabel("1 件目を更新するか新しく作るか").selectOption("create");
    await expect(
      updating.getByText("変換された issue とは別に、draft issue をもう 1 つ作ります。"),
    ).toBeVisible();
    await expect(detail.getByText(blocked)).toHaveCount(0);

    mock.createItems = {
      status: 201,
      body: {
        runId: 9,
        createdAt: "2026-08-05T12:00:00Z",
        items: [
          {
            itemId: "PVTI_again",
            kind: "issue",
            title: "セッションの有効期限を延ばす",
            body: "書き直した本文",
            localId: "i1",
            action: "created",
            confirmed: true,
          },
          {
            itemId: "PVTI_new",
            kind: "issue",
            title: "新しく足す issue",
            body: "",
            localId: "i2",
            action: "created",
            confirmed: true,
          },
        ],
      },
    };
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("2 件を作成しました。")).toBeVisible();

    // 1 回目は変換された item を更新先に載せ、2 回目は載せない。
    expect(mock.createRequests).toHaveLength(2);
    const targets = (n: number) =>
      (mock.createRequests[n]?.items ?? []).map((it) => [it.localId, it.previousItemId]);
    expect(targets(0)).toEqual([
      ["i1", "PVTI_old"],
      ["i2", undefined],
    ]);
    expect(targets(1)).toEqual([
      ["i1", undefined],
      ["i2", undefined],
    ]);
  });

  test("消えていたら止め、選択を外せば残りだけを送れる", async ({ page }) => {
    const mock = matchedInterpretationMock();
    mock.createItems = { status: 409, body: unavailableConflict("deleted") };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
    await expect(detail.getByText("GitHub から消えています。")).toBeVisible();
    await expect(detail.getByText(blocked)).toBeVisible();

    await detail.getByLabel("1 件目を作成する").uncheck();
    await expect(detail.getByText("選択を外したので送りません。")).toBeVisible();
    const button = detail.getByRole("button", { name: "GitHub に作成する" });
    await expect(button).toBeEnabled();

    mock.createItems = {
      status: 201,
      body: {
        runId: 9,
        createdAt: "2026-08-05T12:00:00Z",
        items: [
          {
            itemId: "PVTI_new",
            kind: "issue",
            title: "新しく足す issue",
            body: "",
            localId: "i2",
            action: "created",
            confirmed: true,
          },
        ],
      },
    };
    await button.click();
    await expect(detail.getByText("1 件を作成しました。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(2);
    expect((mock.createRequests[1]?.items ?? []).map((it) => it.localId)).toEqual(["i2"]);
  });
});
