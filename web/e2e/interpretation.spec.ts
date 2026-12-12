import { expect, test } from "@playwright/test";

import { emptyScene } from "./helpers/boardData";
import {
  annotationCard,
  annotationDetail,
  backToList,
  drawRectangle,
  interpret,
  openAnnotationDetail,
  openBoard,
  openBoardWithMock,
  openPremiseDialog,
} from "./helpers/board";
import {
  annotatedScene,
  baseMock,
  board,
  BOARD_ID,
  BOARD_NAME,
  createdRun,
  interpretation,
} from "./helpers/fixtures";

test.describe("解釈と作成", () => {
  // 解釈はサーバーのジョブとして走る（ADR 0085、#307）。画面を離れて戻っても止まらず、
  // 戻ったら「絵解き中」が続き、終わったら結果が出る。以前は戻ると画面だけが忘れ、
  // 押し直すと走っている解釈に当たって弾かれた。
  test("絵解きの最中にボード一覧へ戻って開き直しても、続きが見え、終わったら結果が出る", async ({
    page,
  }) => {
    const base = baseMock();
    base.interpretJobRunning = true;
    const mock = await openBoardWithMock(page, base);

    let detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "絵解く" }).click();
    await expect(detail.getByRole("button", { name: "絵解き中…" })).toBeVisible();

    await backToList(page);
    await openBoard(page, BOARD_NAME);

    detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByRole("button", { name: "絵解き中…" })).toBeVisible();
    // 戻ったあとに押し直したのではない。走っているジョブを引き直しただけ。
    expect(mock.interpretRequests).toHaveLength(1);

    mock.interpretJobRunning = false;
    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toBeVisible();
    // 受け取り終えたジョブは捨てる。
    await expect.poll(() => mock.jobDiscards.length).toBe(1);
  });

  // 走っている絵解きは、押した人が止められる（#330）。止めないと上限まで枠を
  // 握り、ほかの絵も押せない。止めたら失敗の帯は出さず、また押せる。
  test("走っている絵解きを取り消すと、サーバーのジョブを止め、また絵解ける", async ({
    page,
  }) => {
    const base = baseMock();
    base.interpretJobRunning = true;
    const mock = await openBoardWithMock(page, base);

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "絵解く" }).click();
    await expect(detail.getByRole("button", { name: "絵解き中…" })).toBeVisible();

    // 届いたかではなく、返事まで待つ。モックは返事の前にジョブを消すので、その
    // あいだに見に行くと 404 が返る。そこを越えたあとの画面を確かめたい。
    const discarded = page.waitForResponse(
      (r) =>
        r.request().method() === "DELETE" &&
        /^\/api\/boards\/[^/]+\/interpretation-jobs\/[^/]+$/.test(
          new URL(r.url()).pathname,
        ),
    );
    await detail.getByRole("button", { name: "絵解きを取り消す" }).click();
    await discarded;

    expect(mock.jobDiscards).toHaveLength(1);
    await expect(detail.getByRole("button", { name: "絵解く" })).toBeEnabled();
    await expect(detail.getByRole("button", { name: "絵解き中…" })).toHaveCount(0);
    // 取り消しは失敗ではない。
    await expect(detail.getByText(/絵解きできませんでした/)).toHaveCount(0);
  });

  test("絵解くまで作成のボタンは出ない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    // 中核思想 3。開くだけで GitHub に何かが起きる導線があってはならない。
    await expect(page.getByRole("button", { name: /^GitHub (に|で)/ })).toHaveCount(0);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toBeVisible();
  });

  // 解釈はテキストを保存済みシーンから、画像を画面から取る。揃っていないと
  // 1 回の解釈の入力が食い違う（ADR 0018）。**止めずに揃える。** 未保存なら、
  // 「絵解く」を押した操作の中で保存してから読む（#247）。
  test("未保存の変更があっても、絵解くと保存してから読み、結果を出す", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());

    // 詳細はキャンバスの中央を覆うので、描いてから開く。描いた図形の選択は、
    // 何も無いところを押して外す。選んだままだと Excalidraw の図形の設定欄が
    // 詳細の左端に重なり、帯のボタンを覆う。
    await drawRectangle(page);
    const box = await page.locator(".excalidraw canvas").first().boundingBox();
    if (!box) throw new Error("キャンバスが表示されていない");
    await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.9);
    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "絵解く" }).click();

    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toBeVisible();
    expect(mock.saveRequests).toHaveLength(1);
    expect(mock.interpretRequests).toHaveLength(1);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // 保存済みなら保存しない。保存は全部の注釈の引いた解釈を捨てるので、押すたびに
  // 保存すると、ほかの注釈の結果まで消える。
  test("保存済みなら、絵解いても保存しない", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "絵解く" }).click();

    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toBeVisible();
    expect(mock.interpretRequests).toHaveLength(1);
    expect(mock.saveRequests).toHaveLength(0);
  });

  test("解釈すると注釈範囲の画像を添えて送る", async ({ page }) => {
    const mock = baseMock();
    // 画像の書き出しには frame の実体が要る。
    mock.details[BOARD_ID] = { ...board(), scene: annotatedScene() };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await expect(
      detail.getByText("ログインの入口まわりを 1 つの epic として読みました。"),
    ).toBeVisible();

    // 配置やグルーピングはテキストに現れない。画像でしか渡せない（中核思想 2）。
    // 人がつないだ矢印の結び先だけは、サーバーが文字でも渡す（ADR 0096）。
    expect(mock.interpretRequests).toHaveLength(1);
    expect(mock.interpretRequests[0]?.image?.mediaType).toBe("image/png");
    expect(mock.interpretRequests[0]?.image?.data ?? "").not.toHaveLength(0);
  });

  // 画像は任意。frame が見つからなくても解釈そのものは止めない（ADR 0018）。
  test("frame が無くてもテキストだけで解釈できる", async ({ page }) => {
    // frame が無いことがこのテストの前提。既定のシーンには注釈の frame が
    // 入っているので、ここでは明示的に空のシーンで開く。
    const empty = baseMock();
    empty.details[BOARD_ID] = { ...board(), scene: emptyScene() };
    const mock = await openBoardWithMock(page, empty);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await expect(
      detail.getByText("ログインの入口まわりを 1 つの epic として読みました。"),
    ).toBeVisible();
    expect(mock.interpretRequests[0]?.image).toBeUndefined();
  });

  test("解釈すると summary と epic / issue の階層が出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    // summary は GitHub には作らない。どう読んだかを見せるためだけに出す。
    await expect(
      detail.getByText("ログインの入口まわりを 1 つの epic として読みました。"),
    ).toBeVisible();

    // タイトルは手直しできるので入力欄に出る（ADR 0024）。
    await expect(detail.getByLabel("1 件目の種別")).toHaveValue("epic");
    await expect(detail.getByLabel("1 件目のタイトル")).toHaveValue("ログイン基盤");
    await expect(detail.getByLabel("2 件目のタイトル")).toHaveValue(
      "メールとパスワードでログインする",
    );
    await expect(detail.getByLabel("3 件目のタイトル")).toHaveValue(
      "ログイン失敗を数える",
    );

    // 親子は epic の下に issue が入る形で出る（ADR 0006）。
    const epic = detail
      .locator("li")
      .filter({ has: page.getByLabel("1 件目のタイトル") });
    await expect(epic.getByLabel("2 件目のタイトル")).toBeVisible();
  });

  // 作成は取り消せない（ADR 0009）。押す前に本文が読めていなければならない。
  // **開いたまま出す**（#201）。畳んでいたのは狭いパネルで全体が追えなくなる
  // からで、詳細は広い面なのでその理由が無い。
  test("解釈結果の本文は開いたまま読める", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await expect(detail.getByLabel("1 件目の本文")).toBeVisible();
    await expect(detail.getByLabel("1 件目の本文")).toHaveValue("入口をまとめる");
    await expect(detail.getByLabel("2 件目の本文")).toBeVisible();
    await expect(detail.getByLabel("2 件目の本文")).toHaveValue("フォームと検証");
  });

  // 作るのか書き換えるのかは、どの項目でも押す前に読める（ADR 0026、#201）。
  // 印が「更新」にしか無いと、印の無い項目が何になるのかを読み手が補うことになる。
  test("新しく作る項目には「新規」の印が付く", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    const epic = detail
      .locator(".draft-item")
      .filter({ has: page.getByLabel("1 件目のタイトル") });
    await expect(epic.getByText("新規", { exact: true })).toBeVisible();
    await expect(detail.getByText("作るもの（3 件を選択中）")).toBeVisible();
  });

  // ここから下は「何を作るか」を開発者に選ばせる約束（ADR 0024）。
  // 見せるだけで LLM の決めたとおりに作らせるのは中核思想 3 に反する。
  test("外した項目は作成リクエストに載らない", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByLabel("3 件目を作成する").uncheck();
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    // モックの応答は固定なので、この件数は「作成が終わった」ことの目印。
    // 何を作らせたのかはリクエストボディにしか現れない。
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(1);
    expect(mock.createRequests[0]?.items.map((it) => it.localId)).toEqual(["e1", "i1"]);

    // 手直ししてもハッシュの照合は成立する。縛っているのは解釈の入力になった
    // 保存済みシーンであって、解釈結果ではない（ADR 0010）。
    expect(mock.createRequests[0]?.contentHash).toBe(interpretation().contentHash);
    expect(mock.createRequests[0]?.summary).toBe(interpretation().summary);
  });

  // 親だけ消えて子が残ると、選んだつもりのない親なしの issue が GitHub にできる。
  test("epic を外すと配下の issue も外れる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByLabel("1 件目を作成する").uncheck();

    await expect(detail.getByLabel("2 件目を作成する")).not.toBeChecked();
    await expect(detail.getByLabel("3 件目を作成する")).not.toBeChecked();
  });

  // 親を失ったことは黙って起こさない。作られるものが変わっている。
  test("epic を外して戻した issue は、親なしで作ると分かる形で送る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByLabel("1 件目を作成する").uncheck();
    await detail.getByLabel("2 件目を作成する").check();

    await expect(
      detail.getByText("epic に属さない issue として作られます。"),
    ).toBeVisible();

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    // ボディが積まれるのは応答が返ってから。押した直後に読むと、まだ空の
    // createRequests を見て通ることがある。件数は「作成が終わった」ことの
    // 目印で、送った件数ではない（モックの応答は固定）。
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();

    // parentLocalId を残すとサーバーが 400 で弾く。
    expect(mock.createRequests[0]?.items).toHaveLength(1);
    expect(mock.createRequests[0]?.items[0]?.localId).toBe("i1");
    expect(mock.createRequests[0]?.items[0]?.parentLocalId).toBeUndefined();
  });

  test("手直しした title と body が作成リクエストに載る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByLabel("2 件目のタイトル").fill("OAuth でログインする");
    await detail.getByLabel("2 件目の本文").fill("認可コードフローで受ける");

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    // 押した直後に読むと、まだ積まれていない createRequests を見て通ることが
    // ある。
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();

    const sent = mock.createRequests[0]?.items.find((it) => it.localId === "i1");
    expect(sent?.title).toBe("OAuth でログインする");
    expect(sent?.body).toBe("認可コードフローで受ける");
  });

  // LLM が取りこぼした項目を足し、つなぎ違えた親を直す（#436）。絵解き直さずに
  // 下書きで済ませ、送るものは画面に見えているとおりになる。
  test("足した項目と付け替えた親が作成リクエストに載る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    // epic を 1 件足す。足したらタイトルに焦点が入るので、そのまま打てる。
    await detail.getByRole("button", { name: "項目を足す" }).click();
    await expect(detail.getByLabel("4 件目のタイトル")).toBeFocused();
    await page.keyboard.type("通知");
    await detail.getByLabel("4 件目の種別").selectOption("epic");

    // その epic の下に issue を 1 件足す。
    await detail.getByRole("button", { name: "項目を足す" }).click();
    await detail.getByLabel("5 件目のタイトル").fill("ログインを知らせる");
    await detail
      .getByLabel("5 件目の親の epic")
      .selectOption({ label: "通知（4 件目）" });

    // 絵解いた issue を親から外す。
    await detail.getByLabel("3 件目の親の epic").selectOption({ label: "なし" });

    // 構造を変えたことがその場で見える。足した issue は足した epic の下に入る。
    const added = detail
      .locator("li")
      .filter({ has: page.getByLabel("4 件目のタイトル") });
    await expect(added.getByLabel("5 件目のタイトル")).toBeVisible();
    await expect(detail.getByText("作るもの（5 件を選択中）")).toBeVisible();

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    // 件数は作成が終わった目印（モックの応答は固定）。
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();

    const sent = mock.createRequests[0]?.items ?? [];
    expect(sent.find((it) => it.localId === "added-1")).toEqual({
      localId: "added-1",
      kind: "epic",
      title: "通知",
      body: "",
    });
    expect(sent.find((it) => it.localId === "added-2")).toEqual({
      localId: "added-2",
      kind: "issue",
      title: "ログインを知らせる",
      body: "",
      parentLocalId: "added-1",
    });
    const unparented = sent.find((it) => it.localId === "i2");
    expect(unparented).toBeDefined();
    expect(unparented?.parentLocalId).toBeUndefined();
    // 触っていない issue の親はそのまま。
    expect(sent.find((it) => it.localId === "i1")?.parentLocalId).toBe("e1");
  });

  // 取り除けるのは足した項目だけ（#436）。絵解いた項目は選択を外して薄く残す。
  test("足した項目は取り除けて、送らない。絵解いた項目には取り除く口が無い", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await expect(detail.getByRole("button", { name: /を取り除く$/ })).toHaveCount(0);

    await detail.getByRole("button", { name: "項目を足す" }).click();
    await detail.getByLabel("4 件目のタイトル").fill("要らなかった");
    await detail.getByRole("button", { name: "4 件目を取り除く" }).click();

    await expect(detail.getByLabel("4 件目のタイトル")).toHaveCount(0);
    await expect(detail.getByRole("button", { name: "項目を足す" })).toBeFocused();

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
    expect(mock.createRequests[0]?.items.map((it) => it.localId)).toEqual([
      "e1",
      "i1",
      "i2",
    ]);
  });

  // 作るものは無い、は LLM の読みとして正しい答え（ADR 0103）。失敗として扱わず、
  // 作成の口の代わりにそう読んだことを言う。読み直す口は残す。
  test("作るものは無いという答えなら、読みを出し、作成の口は出さない", async ({
    page,
  }) => {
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

    await expect(
      detail.getByText("感想のメモで、作るものは見当たりません。"),
    ).toBeVisible();
    await expect(
      detail.getByText(
        "この絵から作るものは無い、と読みました。描き足したり囲み直したりしてから、絵解き直せます。",
      ),
    ).toBeVisible();
    await expect(detail.getByRole("button", { name: /^GitHub (に|で)/ })).toHaveCount(0);
    await expect(detail.getByRole("button", { name: "絵解き直す" })).toBeEnabled();
    // 失敗ではない。失敗の見せ方（ErrorNotice）は出さない。
    await expect(detail.locator(".error")).toHaveCount(0);
  });

  test("1 件も選ばれていなければ作成させず、理由を出す", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    // epic を外すと配下も外れるので、これで 3 件とも外れる。
    await detail.getByLabel("1 件目を作成する").uncheck();

    await expect(
      detail.getByRole("button", { name: "GitHub に作成する" }),
    ).toBeDisabled();
    // 押せない理由は title に隠さない。disabled なボタンには理由が届かない。
    await expect(detail.getByText("作るものが 1 件も選ばれていません。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(0);
  });

  // 粒度に issue を指定した注釈では epic を 1 件も作れない（サーバーが弾く）。
  // 選ばせておいて必ず断るより、選ばせないほうがよい。
  test("粒度が issue の注釈では種別を変えさせない", async ({ page }) => {
    const mock = baseMock();
    // 粒度 issue の注釈に返るのは issue だけ。epic が混ざった結果は返らない。
    mock.interpret = {
      status: 200,
      body: {
        ...interpretation(),
        items: [
          { localId: "i1", kind: "issue", title: "期限切れを弾く", body: "TTL の確認" },
        ],
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "セッション管理");
    const detail = annotationDetail(page, "セッション管理");
    await interpret(card);

    await expect(detail.getByLabel("1 件目のタイトル")).toHaveValue("期限切れを弾く");
    await expect(detail.getByLabel("1 件目の種別")).toHaveCount(0);
  });

  // 解釈をやり直したら、前の結果に対する手直しは捨てる。残すと、いま画面に
  // 出ている解釈とは別のものに対する編集が混ざる。
  test("解釈し直すと手直しは捨てられる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByLabel("2 件目のタイトル").fill("書き換えたタイトル");
    await detail.getByLabel("3 件目を作成する").uncheck();

    await interpret(card);

    await expect(detail.getByLabel("2 件目のタイトル")).toHaveValue(
      "メールとパスワードでログインする",
    );
    await expect(detail.getByLabel("3 件目を作成する")).toBeChecked();
  });

  // LLM の出力は同じ入力でも揺れる。引き直した結果が前より悪かったときに
  // 戻せないと、引き直しは「賭け」になる。
  test("解釈し直すと 2 件が並び、前のものを選び直せる", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    const first = "ログインの入口まわりを 1 つの epic として読みました。";

    await interpret(card);
    await expect(detail.getByText(first)).toBeVisible();

    mock.interpret = {
      status: 200,
      body: { ...interpretation(), summary: "2 回目の読み解き" },
    };
    await interpret(card);
    await expect(detail.getByText("2 回目の読み解き")).toBeVisible();

    // 並ぶのは 2 件。引き直した直後は新しいほうが出ている。
    const history = detail.getByLabel("絵解きの結果");
    await expect(history.locator("option")).toHaveCount(2);

    // 選び直すと前の結果に戻る。
    await history.selectOption({ index: 1 });
    await expect(detail.getByText(first)).toBeVisible();
    await expect(detail.getByText("2 回目の読み解き")).toBeHidden();
  });

  // 1 件しか無いうちは選ばせない。選択肢が 1 つだけ並ぶと、選ぶ余地があるように
  // 見えて読むものが増える。
  test("解釈が 1 件のうちは選択欄を出さない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await expect(detail.getByText("ログインの入口")).toBeVisible();

    await expect(detail.getByLabel("絵解きの結果")).toHaveCount(0);
  });

  test("作成すると件数が出て、状態が作成済みに変わる", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await expect(card.getByText("未作成")).toBeVisible();

    await interpret(card);

    // 作成後の再取得で返る状態を先に差し替えておく。
    mock.annotations[BOARD_ID] = [
      {
        id: "frame-uncreated",
        name: "ログイン",
        granularity: "",
        interpretationInput: "input-frame-uncreated",
        state: "created",
        lastSyncedAt: "2026-08-05T10:00:00Z",
        items: createdRun().items,
      },
    ];

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
    await expect(card.getByText("作成済み")).toBeVisible();
  });

  // 作成は取り消せない（ADR 0009）。押した直後に何が起きたかが見えないと、確かめ
  // ないまま次に進む（#513）。帯は下端に固定してあり、押すときは下書きを読み進めた
  // 位置にいることが多い。**下書きの下まで進めてから押す。** 上から押すと、結果を
  // 寄せなくても見えてしまう。
  test("作成の結果は、下書きを読み進めた位置で押しても見える範囲に出る", async ({
    page,
  }) => {
    // 既定の 3 件では下書きが面にほぼ収まり、読み進める余地が無い。下書きの長さで
    // 起きる問題なので、項目を足して面より長くする。
    const mock = baseMock();
    const base = interpretation();
    mock.interpret = {
      status: 200,
      body: {
        ...base,
        items: [
          ...base.items,
          ...["パスワードを忘れたとき", "ログイン状態を保つ", "ログアウトする"].map(
            (title, i) => ({
              localId: `i${i + 3}`,
              kind: "issue" as const,
              title,
              body: `${title}の本文`,
              parentLocalId: "e1",
            }),
          ),
        ],
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    const summary = detail.getByText(
      "ログインの入口まわりを 1 つの epic として読みました。",
    );
    await interpret(card);

    await detail.getByLabel("6 件目の本文").scrollIntoViewIfNeeded();
    // 前提: 下書きの上端は見える範囲の外にある。ここが崩れると、結果を寄せて
    // いなくても通る。
    await expect(summary).not.toBeInViewport();

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const result = detail.locator(".creation-result");
    await expect(result.getByText("3 件を作成しました。")).toBeInViewport();
    // 作ったものへ辿る口も一緒に見えている（ADR 0057）。
    await expect(
      result.getByRole("link", { name: "「ログイン基盤」を GitHub で開く" }),
    ).toBeInViewport();
    // 結果は下書きより上に出る。
    const resultBox = await result.boundingBox();
    const summaryBox = await summary.boundingBox();
    expect(resultBox?.y ?? Infinity).toBeLessThan(summaryBox?.y ?? -Infinity);
  });

  // 作ったものが多いと、結果そのものが見える範囲より長くなる。いちばん近い端に
  // 寄せると下端が合い、件数と先頭の項目が外に残る。**結果は見える範囲より長くする。**
  // 短い結果では、どちらの端に寄せても件数が見えてしまう。
  test("作成の結果が見える範囲より長くても、件数と先頭の項目が見える", async ({
    page,
  }) => {
    const mock = baseMock();
    const base = interpretation();
    mock.interpret = {
      status: 200,
      body: {
        ...base,
        items: [
          ...base.items,
          ...["パスワードを忘れたとき", "ログイン状態を保つ", "ログアウトする"].map(
            (title, i) => ({
              localId: `i${i + 3}`,
              kind: "issue" as const,
              title,
              body: `${title}の本文`,
              parentLocalId: "e1",
            }),
          ),
        ],
      },
    };
    const run = createdRun();
    const [first] = run.items;
    if (first === undefined) throw new Error("fixture");
    const items = [
      first,
      ...Array.from({ length: 40 }, (_, i) => ({
        ...first,
        itemId: `PVTI_X${i}`,
        itemDatabaseId: 300 + i,
        kind: "issue" as const,
        title: `作った項目 ${i + 1}`,
        body: `作った項目 ${i + 1} の本文`,
        localId: `x${i}`,
        parentLocalId: "e1",
      })),
    ];
    mock.createItems = { status: 201, body: { ...run, items } };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await detail.getByLabel("6 件目の本文").scrollIntoViewIfNeeded();
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const result = detail.locator(".creation-result");
    await expect(result.getByText(`${items.length} 件を作成しました。`)).toBeInViewport();
    await expect(
      result.getByRole("link", { name: "「ログイン基盤」を GitHub で開く" }),
    ).toBeInViewport();
    // 前提: 結果は見える範囲より長い。ここが崩れると、下端に寄せても通る。
    await expect(
      result.getByRole("link", {
        name: `「作った項目 ${items.length - 1}」を GitHub で開く`,
      }),
    ).not.toBeInViewport();
  });

  test("途中で失敗した run は、作れた件数と理由を両方出す", async ({ page }) => {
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

    // 何も作られていないと誤解させると、再実行で draft issue が重複する。
    const result = detail.locator(".creation-result");
    await expect(result.getByText("途中で失敗しました（1 件は作成済み）")).toBeVisible();
    // 理由は既定で畳む。捨てはしない（#86）。開けば読める。
    await expect(result.getByText("github: rate limited")).toBeHidden();
    await result.locator(".error-detail > summary").click();
    await expect(result.getByText("github: rate limited")).toBeVisible();
    // 解釈結果にも同じタイトルが並ぶので、作成結果の側だけを見る。
    await expect(result.getByText("ログイン基盤")).toBeVisible();
    await expect(result.getByText("ログイン失敗を数える")).toHaveCount(0);
  });

  // 止まった理由が待つ長さを名乗っていれば、件数のあとに言う（#443、ADR 0130）。
  // 部分失敗は 201 の本文で届き、失敗の応答の経路（ApiError）を通らない。
  test("途中で止まった理由が待ち時間を名乗れば、主文で言う", async ({ page }) => {
    const mock = baseMock();
    mock.createItems = {
      status: 201,
      body: {
        ...createdRun(),
        items: createdRun().items.slice(0, 1),
        incomplete: true,
        error: "github api: 403: You have exceeded a secondary rate limit",
        retryAfterSeconds: 90,
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const result = detail.locator(".creation-result");
    await expect(
      result.getByText(
        "途中で失敗しました（1 件は作成済み）。2 分ほど待ってから試してください。",
        { exact: true },
      ),
    ).toBeVisible();
  });

  // GitHub が受理したあとで応答だけを失うと、作った ID が分からない（ADR 0056、
  // #170）。**「失敗した」とは出さない。** 作られているかもしれないので、もう一度
  // 押させるほうが危ない。
  test("届いたか分からない項目は、作れた件数に数えず、押し直させない", async ({
    page,
  }) => {
    const mock = baseMock();
    // 1 件目は確定、2 件目は応答を失った（item ID が無い）。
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
    const installed = await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    const result = detail.locator(".creation-result");
    // **件数には数えない。** 数えると「2 件は作成済み」が嘘になる。
    await expect(result.getByText("途中で失敗しました（1 件は作成済み）")).toBeVisible();

    // 畳まずに出す。開かないと気づけない場所に置くと、確かめないまま押し直す。
    const unconfirmed = result.locator(".unconfirmed-items");
    await expect(
      unconfirmed.getByText("1 件は、GitHub に届いたか確認できていません", {
        exact: false,
      }),
    ).toBeVisible();
    await expect(unconfirmed.getByText("メールとパスワードでログインする")).toBeVisible();

    // 下書き側でも、その項目は選び直せない。送り先の ID が分からないので、
    // もう一度送ると重複する。
    const checkbox = detail.getByLabel("2 件目を作成する");
    await expect(checkbox).not.toBeChecked();
    await expect(checkbox).toBeDisabled();
    // 押せない理由は本文に出す（ADR 0039）。title に隠さない。
    await expect(
      detail.getByText("この下書きからは送り直せません", { exact: false }),
    ).toBeVisible();

    // 確定した 1 件のほうは、これまでどおり「作成した」。バッジで引く。同じ
    // 語が案内の本文にも出るので、文字だけで引くと 2 つに当たる。
    await expect(detail.locator(".badge-created")).toHaveText("作成した");

    // 送り直していないことまで見る。画面の文言だけでは、押せてしまう実装でも
    // 「押していない」ことを確かめられない。
    expect(installed.createRequests).toHaveLength(1);
  });

  // draft issue は削除できない（ADR 0009）。作ったあとも同じ解釈のまま押せると、
  // 「反応が無かった気がする」もう 1 回で重複する（ADR 0052、#139）。
  test("作成が済んだら、同じ解釈から押し直しても作らない", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();

    const button = detail.getByRole("button", { name: "GitHub に作成する" });
    await expect(button).toBeDisabled();
    // 押せない理由は送り終えたこと（#513）。「選ばれていません」は失敗の言い方で、
    // 送り終えた状態に当てると押し直したくなる。
    await expect(
      detail.getByText("選んだものは GitHub に送り終えました。"),
    ).toBeVisible();
    await expect(detail.getByText("作るものが 1 件も選ばれていません。")).toHaveCount(0);
    for (const n of [1, 2, 3]) {
      await expect(detail.getByLabel(`${n} 件目を作成する`)).not.toBeChecked();
    }
    expect(mock.createRequests).toHaveLength(1);
  });

  // 解釈を選び直すと下書きは作り直される。戻ってきたときに作成済みが全部
  // 選ばれていると、押し直しで重複する。
  test("別の解釈を見てから戻っても、作った項目は選ばれていない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();

    await interpret(card);
    const history = detail.getByLabel("絵解きの結果");
    await expect(history.locator("option")).toHaveCount(2);
    // 引き直した解釈は別の下書き。こちらから作ったものは無い。
    await expect(detail.getByLabel("1 件目を作成する")).toBeChecked();

    await history.selectOption({ index: 1 });
    for (const n of [1, 2, 3]) {
      await expect(detail.getByLabel(`${n} 件目を作成する`)).not.toBeChecked();
    }
  });

  // 部分失敗のいちばん多い形。epic が先に作られるので、epic だけ作れて子が残る。
  // 残りを作るつもりの押し直しで、作れていた epic を重複させない。epic を
  // 選び直せば、作った ID の書き換えとして一緒に送られ、子に親が付く。
  test("途中で失敗したあと、残りの子は作った epic の下に作れる", async ({ page }) => {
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
    await expect(detail.getByText("途中で失敗しました（1 件は作成済み）")).toBeVisible();

    await expect(detail.getByLabel("1 件目を作成する")).not.toBeChecked();
    await expect(detail.getByLabel("2 件目を作成する")).toBeChecked();
    await expect(detail.getByLabel("3 件目を作成する")).toBeChecked();
    // epic が外れたままなら、子は作った epic を書き換えずにその子として作られる
    // ことを先に見せる（ADR 0134）。
    const underCreated = detail.getByText(
      "作成済みの epic「ログイン基盤」の子として作られます。epic は書き換えません。",
    );
    await expect(underCreated).toHaveCount(2);
    await expect(
      detail.getByText("epic に属さない issue として作られます。"),
    ).toHaveCount(0);

    await detail.getByLabel("1 件目を作成する").check();
    await expect(detail.getByText("作成した draft issue を書き換えます。")).toBeVisible();
    await expect(underCreated).toHaveCount(0);

    mock.createItems = { status: 201, body: createdRun() };
    await detail.getByRole("button", { name: "GitHub に作成・更新する" }).click();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(2);

    const second = mock.createRequests[1];
    const byId = new Map((second?.items ?? []).map((it) => [it.localId, it]));
    expect(byId.get("e1")?.previousItemId).toBe("PVTI_1");
    expect(byId.get("i1")?.previousItemId).toBeUndefined();
    expect(byId.get("i1")?.parentLocalId).toBe("e1");
    expect(byId.get("i2")?.previousItemId).toBeUndefined();
    expect(byId.get("i2")?.parentLocalId).toBe("e1");
  });

  // epic を選び直さずに残りを送ると、epic は送らず、子は作った epic を itemId で
  // 指す（ADR 0134）。サーバーが GitHub でいまのタイトルを読んで Parent に書く。
  test("途中で失敗したあと、epic を書き換えずに残りの子を作れる", async ({ page }) => {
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
    await expect(detail.getByText("途中で失敗しました（1 件は作成済み）")).toBeVisible();

    mock.createItems = {
      status: 201,
      body: { ...createdRun(), items: createdRun().items.slice(1) },
    };
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("2 件を作成しました。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(2);

    const second = mock.createRequests[1];
    expect(second?.items.map((it) => it.localId)).toEqual(["i1", "i2"]);
    for (const it of second?.items ?? []) {
      expect(it.parentItemId).toBe("PVTI_1");
      expect(it.parentLocalId).toBeUndefined();
      expect(it.previousItemId).toBeUndefined();
    }
  });

  test("LLM が未設定なら、その注釈の中だけにエラーを出す", async ({ page }) => {
    const mock = baseMock();
    mock.interpret = {
      status: 503,
      body: {
        code: "llm_not_configured",
        error: "llm is not configured: set ETOKI_LLM_API_KEY or ETOKI_LLM_BASE_URL",
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    // 出すのは code から引いた打ち手。サーバーの内部文言は前に出さない（#86）。
    await expect(detail.getByText("LLM が未設定です", { exact: false })).toBeVisible();
    await expect(
      detail.getByText("llm is not configured", { exact: false }),
    ).toBeHidden();
    // 何という変数を設定するかは、配線が組んだ本文として「詳細」で読める
    // （ADR 0083）。画面の文言は名前を持たない。
    await detail.getByText("詳細", { exact: true }).click();
    await expect(
      detail.getByText("set ETOKI_LLM_API_KEY or ETOKI_LLM_BASE_URL", { exact: false }),
    ).toBeVisible();
    // 画面全体の通知に流すと、どの注釈で起きたか分からなくなる（ADR 0058）。
    await expect(page.locator(".notifications .notification")).toHaveCount(0);
  });

  // 実行の上限はプロセス全体で、解釈と図の生成が 1 つの枠を共有する（ADR 0044 / 0124）。
  // **429 は「設定が足りない」でも「送った内容が悪い」でもない。** 打ち手が
  // 「時間をおく」なので、そう読める文言を出す。
  test("実行の上限に当たったら、時間をおけばよいと読める文言を出す", async ({ page }) => {
    const mock = baseMock();
    mock.interpret = {
      status: 429,
      body: {
        code: "rate_limited",
        error: "etoki: llm call rate limit reached: 5 calls within 1h0m0s, limit is 5",
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await expect(detail.getByText("上限に達しました", { exact: false })).toBeVisible();
    // 内部文言は前に出さない（#86）。畳んだ側にだけ置く。
    await expect(
      detail.getByText("llm call rate limit reached", { exact: false }),
    ).toBeHidden();
    await expect(page.locator(".notifications .notification")).toHaveCount(0);
  });

  // LLM の呼び出しの失敗は打ち手で分ける（#291、ADR 0087）。打ち切りは鍵の
  // 問題ではないので、「API キーを確かめて」と言わない。ローカル LLM の既定の
  // コンテキスト長で起きる（README「ローカル LLM を使う」）。
  test("応答が打ち切られたら、鍵ではなくコンテキスト長を案内する", async ({ page }) => {
    const mock = baseMock();
    mock.interpret = {
      status: 502,
      body: {
        code: "llm_truncated",
        error:
          "etoki: llm output was truncated (attempt 2): etoki: llm response truncated: " +
          "stopped at 1504 output tokens, before our limit of 16000",
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    await expect(
      detail.getByText("途中で打ち切られました", { exact: false }),
    ).toBeVisible();
    await expect(detail.getByText("コンテキスト長", { exact: false })).toBeVisible();
    await expect(detail.getByText("API キー", { exact: false })).toHaveCount(0);
    // 誰が切ったかの手掛かりは畳んだ側にだけ置く（#86）。
    await expect(detail.getByText("before our limit", { exact: false })).toBeHidden();
    await detail.getByText("詳細", { exact: true }).click();
    await expect(detail.getByText("before our limit", { exact: false })).toBeVisible();
  });

  // 1 回の呼び出しを待つ上限に当たった時間切れも、鍵の問題ではない（#444）。
  // 主文は「起動する側で待つ上限を延ばす」と言葉で言い、何という設定かは畳んだ
  // 詳細にだけ置く（ADR 0083）。
  test("時間切れなら、鍵ではなく待つ上限を延ばすよう案内し、設定の名前は詳細に置く", async ({
    page,
  }) => {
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

    await expect(
      detail.getByText("待ちきれませんでした", { exact: false }),
    ).toBeVisible();
    await expect(detail.getByText("待つ上限を延ばす", { exact: false })).toBeVisible();
    await expect(detail.getByText("API キー", { exact: false })).toHaveCount(0);
    await expect(detail.getByText("ETOKI_LLM_TIMEOUT", { exact: false })).toBeHidden();
    await detail.getByText("詳細", { exact: true }).click();
    await expect(detail.getByText("ETOKI_LLM_TIMEOUT", { exact: false })).toBeVisible();
  });

  test("解釈時点とシーンが食い違うと、作成は 409 で止まる", async ({ page }) => {
    const mock = baseMock();
    mock.createItems = {
      status: 409,
      body: { code: "content_hash_mismatch", error: "etoki: content hash mismatch" },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();

    // 解釈のやり直しは開発者が決める。ここで勝手に解釈し直して作成を続けない。
    // 409 は 6 つの原因が同居するので、打ち手は code から引いて出す（#86）。
    await expect(
      detail.getByText("絵解きのあとにボードが変わりました", { exact: false }),
    ).toBeVisible();
    await expect(card.getByText("未作成")).toBeVisible();
  });

  // 切れると: いちばん手間をかけたあとで「フィールドがありません」とだけ出て、
  // 何を作ればよいかを英文から読み解くことになる（#292）。名前は設定で変わる
  // ので前に出さず、サーバーの本文として詳細に残す（ADR 0034 / 0083）。
  test("Project にフィールドが足りないと、何を作るかを前に出し、名前は詳細に置く", async ({
    page,
  }) => {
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
    await expect(alert).toContainText("作成できませんでした");
    await expect(alert).toContainText("種別を表す単一選択のフィールド");
    await expect(alert).toContainText("選択肢 epic と issue");
    await expect(alert).toContainText("親を表すテキストのフィールド");
    await expect(alert).toContainText("押し直せば");
    // 名前は畳んだ側にだけ置く。前に出すと、名前を変えた構成で嘘になる。
    const message = alert.locator(".error-message");
    await expect(message).not.toContainText("Kind");
    await expect(message).not.toContainText("Parent");
    const body = alert.getByText('single select "Kind"', { exact: false });
    await expect(body).toBeHidden();
    await alert.getByText("詳細", { exact: true }).click();
    await expect(body).toBeVisible();
    // 作らずに止まる。種別も親子も無い draft issue を並べない（ADR 0006）。
    await expect(card.getByText("未作成")).toBeVisible();
  });
});

// ボードの背景（ADR 0093）。押す前に見せるのは背景だけで、結果には何を添えたかを
// 載せる。黙って材料を足すと、出力がなぜそうなったかを読めない（中核思想 3）。
test.describe("絵の外から添えるもの", () => {
  test("背景を書いてあれば、押す前に添えることを見せる", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), premise: "acme/web のフロントエンド" };
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "ログイン");
    const preview = detail.getByText("ボードの背景も添えて読みます");
    await expect(preview).toBeVisible();
    await preview.click();
    await expect(detail.getByText("acme/web のフロントエンド")).toBeVisible();
  });

  // 空でも催促しない（中核思想 1）。
  test("背景が空なら、押す前に何も言わない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByRole("button", { name: "絵解く" })).toBeVisible();
    await expect(detail.getByText(/ボードの背景/)).toHaveCount(0);
  });

  // 打ち切った件数も黙らない（ADR 0054 と同じ形）。開かなくても「何を何件」が読める。
  test("結果には、添えた背景と別の絵から作ったものを件数ごと見せる", async ({ page }) => {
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

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);

    const added = detail.getByText(
      "絵の外から添えたもの：ボードの背景・別の絵から作ったもの 2 件（上限を超えた 3 件は添えていません）",
    );
    await expect(added).toBeVisible();
    await added.click();
    await expect(detail.getByText("決済", { exact: true })).toBeVisible();
    await expect(detail.getByText("カードを登録する", { exact: true })).toBeVisible();
    // 結果を選んでいるあいだは、押す前の見せ方を重ねない。
    await expect(detail.getByText("ボードの背景も添えて読みます")).toHaveCount(0);
  });

  // 背景を書き換えても、引いた解釈は捨てない（ADR 0093）。捨てると背景を一言
  // 直すたびに課金した結果が消える。代わりに、古い背景で読んだと見分けられる
  // ようにする。
  test("背景を書き換えても結果は残り、違う背景で読んだものだと言う", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), premise: "前の背景" };
    mock.interpret = {
      status: 200,
      body: {
        ...interpretation(),
        context: { premise: "前の背景", otherItems: [], omittedOtherItems: 0 },
      },
    };
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toBeVisible();
    await expect(detail.getByText(/違うボードの背景/)).toHaveCount(0);
    await detail.getByRole("button", { name: "閉じる", exact: true }).click();

    const dialog = await openPremiseDialog(page);
    await dialog
      .getByRole("textbox", { name: "ボードの背景", exact: true })
      .fill("新しい背景");
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await expect(dialog).toBeHidden();

    const reopened = await openAnnotationDetail(page, "ログイン");
    await expect(
      reopened.getByRole("button", { name: "GitHub に作成する" }),
    ).toBeVisible();
    await expect(
      reopened.getByText(/この結果は、いまとは違うボードの背景で読んだものです/),
    ).toBeVisible();
  });
});
