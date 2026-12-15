import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import {
  holdCreate,
  holdSave,
  installApi,
  rejectSaveBeforeEtoki,
  type ApiMock,
} from "./helpers/api";
import { summarize } from "./helpers/boardData";
import {
  annotationCard,
  annotationDetail,
  backToList,
  chooseFromMenu,
  drawRectangle,
  interpret,
  openAnnotationDetail,
  openBoard,
  openBoardWithMock,
  saveButton,
  saveScene,
  waitForBoard,
} from "./helpers/board";
import { BOARD_ID, BOARD_NAME, baseMock, board } from "./helpers/fixtures";

const OTHER_NAME = "課金まわりのブレスト";
const OTHER_ID = "board-other";

/** 切り替え先のあるボード一覧。離脱の確認は 2 枚ないと確かめられない。 */
function twoBoards(): ApiMock {
  const mock = baseMock();
  const other = { ...board(), id: OTHER_ID, name: OTHER_NAME };

  mock.boards = [...mock.boards, summarize(other)];
  mock.details[other.id] = other;
  mock.annotations[other.id] = [];

  return mock;
}

test.describe("シーンの保存", () => {
  // Excalidraw はマウント時にも onChange を発火する。それを編集として扱うと、
  // 開いただけで未保存になり、表示が信用できなくなる。
  test("開いた直後は未保存にならない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByText("未保存の変更あり")).toBeHidden();
  });

  // 選択やスクロールでも onChange は発火する。見ただけで未保存になってはならない。
  test("キャンバスを触っただけでは未保存にならない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const canvas = page.locator(".excalidraw canvas").first();
    const box = await canvas.boundingBox();
    if (!box) throw new Error("キャンバスが表示されていない");

    // 何も無いところをクリックし、選択矩形をドラッグする。要素は増えない。
    await page.mouse.click(box.x + 200, box.y + 200);
    await page.mouse.move(box.x + 150, box.y + 150);
    await page.mouse.down();
    await page.mouse.move(box.x + 400, box.y + 320, { steps: 8 });
    await page.mouse.up();

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // **背景色は要素に現れない。** `appState` にあり、保存はそれを含めてシーン
  // 全体を書く（ADR 0044）。署名が要素しか見ていないと、色を変えただけの
  // キャンバスが「未保存ではない」と出て、確認も出ないまま離れられる。
  // ここは要素が 1 つも変わらない編集なので、`drawRectangle` では代われない。
  test("キャンバスの背景色を変えると未保存になる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    // 背景色の見本はライブラリのメニューの中にある。**キャンバスは 830px を
    // 下回るので Excalidraw は携帯向けの並びになり**、見本は左の島ではなく
    // ここに出る。見本のボタンは色の値そのものを `title` に持つ。
    await page.locator('[data-testid="main-menu-trigger"]').click();
    await page.locator(".excalidraw .dropdown-menu button[title='#f5faff']").click();

    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  });

  test("編集すると未保存が出て、保存すると消える", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    await drawRectangle(page);

    // 3 状態の判定は保存済みシーンが基準。編集中の内容は反映されないので、
    // 反映されていないことが画面から分かる必要がある。
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await expect(page.getByText("未保存の変更あり")).toBeVisible();

    await saveScene(page);

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByText("未保存の変更あり")).toBeHidden();
  });

  // ブレストは最初のフェーズなので、ここで失うと後段が全部やり直しになる。
  // 保存が明示操作である以上、押し忘れは構造的に起きる。
  //
  // 別のボードへ移る導線は「一覧へ戻る」を必ず通る（ADR 0064）ので、確認を
  // 出すのはそこ。
  test("未保存のまま一覧へ戻ろうとすると、確認が出て残る", async ({ page }) => {
    await openBoardWithMock(page, twoBoards());
    await drawRectangle(page);

    const messages: string[] = [];
    // 断る側。confirm を出しただけで移動していては止めたことにならない。
    page.on("dialog", (dialog) => {
      messages.push(dialog.message());
      void dialog.dismiss();
    });
    await chooseFromMenu(page, "ボード一覧へ戻る");

    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0]).toContain("未保存の変更があります");

    await expect(page.getByRole("heading", { name: BOARD_NAME, level: 1 })).toBeVisible();
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    // URL もボードのまま。一覧の URL を積んでから断ると、アドレスバーだけが
    // 一覧を指して残る。
    expect(new URL(page.url()).search).toBe(`?board=${BOARD_ID}`);
  });

  // リロードとタブを閉じる操作はアプリ側で止められない。beforeunload を登録して
  // ブラウザに確認させる。**登録漏れは画面の見た目に出ない**ので、ここで固定する。
  test("未保存のままタブを閉じようとすると、ブラウザの確認が出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await drawRectangle(page);

    const types: string[] = [];
    page.on("dialog", (dialog) => {
      types.push(dialog.type());
      void dialog.dismiss();
    });

    // runBeforeUnload を付けないとハンドラごと飛ばして閉じる。閉じ終わるのは
    // 待たないので、確認が出たかどうかは後から見る。
    await page.close({ runBeforeUnload: true });
    await expect.poll(() => types).toContain("beforeunload");
  });

  // 解釈は保存を要求するので、作成を押す時点ではふつう保存済み。未保存だけを
  // 見ていると、作成中にタブを閉じても何も訊かれず、作成はそこで止まる
  // （ADR 0051、#140）。
  test("作成中にタブを閉じようとすると、ブラウザの確認が出る", async ({ page }) => {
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
    await expect(detail.getByRole("button", { name: "作成中…" })).toBeVisible();
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    const types: string[] = [];
    page.on("dialog", (dialog) => {
      types.push(dialog.type());
      void dialog.dismiss();
    });

    await page.close({ runBeforeUnload: true });
    await expect.poll(() => types).toContain("beforeunload");
    release();
  });

  // 止めるのは「知らせずに捨てる」ことだけ。捨てると決めたなら通す（中核思想 3）。
  test("確認を承諾すれば、一覧へ戻って別のボードを開ける", async ({ page }) => {
    await openBoardWithMock(page, twoBoards());
    await drawRectangle(page);

    page.on("dialog", (dialog) => void dialog.accept());
    await backToList(page);
    await openBoard(page, OTHER_NAME);

    // 開いた先は未保存ではない。持ち越すと、開いただけで止められる。
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // 保存済みなら黙って戻れる。毎回確認を出すと、確認そのものが読まれなくなる。
  test("保存してあれば、確認なしで一覧へ戻る", async ({ page }) => {
    await openBoardWithMock(page, twoBoards());
    await drawRectangle(page);
    await saveScene(page);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    // 出た確認は控えておく。Playwright は既定で dialog を閉じるので、拾わずに
    // おくと「出たが自動で閉じられた」と「出なかった」を取り違える。
    const messages: string[] = [];
    page.on("dialog", (dialog) => {
      messages.push(dialog.message());
      void dialog.dismiss();
    });
    await backToList(page);

    expect(messages).toEqual([]);
  });

  // 保存のたびに基準の版を取り直す。取りこぼすと 2 回目が必ず衝突する
  // （ADR 0020）。モックが版を照合しているので、ここが落ちれば基準の更新漏れ。
  test("続けて 2 回保存できる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    for (let i = 0; i < 2; i++) {
      await drawRectangle(page);
      await expect(page.getByText("未保存", { exact: true })).toBeVisible();
      await saveScene(page);
      await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    }

    await expect(page.getByText("別のタブか端末で先に保存されました")).toBeHidden();
  });

  // 同じボードを 2 つのタブや端末で開いて描くのは普通に起きる。後勝ちで
  // 上書きすると、消えるのは相手の作業すべてになる（ADR 0020）。
  test("別のタブで先に保存されていると、上書きせずに知らせる", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    // こちらが開いた後に、別のタブで保存した状況。版が進むので基準は古くなる。
    mock.details[BOARD_ID] = { ...board(), updatedAt: "2026-08-05T09:45:00Z" };

    await drawRectangle(page);
    await saveScene(page);

    await expect(page.getByText("別のタブか端末で先に保存されました")).toBeVisible();
    // 未保存のまま残す。ここが消えると、保存できたと誤解したまま閉じられる。
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    // 相手のシーンはそのまま。上書きしていないことをモック側でも確かめる。
    expect(mock.details[BOARD_ID]?.scene).toBe(board().scene);
  });

  // 衝突の帯は「控えてから開き直して」と言う。**控える手段の場所まで言い、
  // 言ったとおりにすると、弾かれた描き足しが手元に残る**（#244 の追記）。
  // 手段を言わないと、ここで止まる人が出る。
  test("衝突の帯が言うとおりに書き出すと、弾かれた描き足しが残る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    const saved = (JSON.parse(board().scene) as { elements: unknown[] }).elements.length;
    mock.details[BOARD_ID] = { ...board(), updatedAt: "2026-08-05T09:45:00Z" };

    await drawRectangle(page);
    await saveScene(page);

    await expect(page.locator(".conflict")).toContainText(
      "いまの内容をメニュー（≡）の「書き出し」で控えてから、開き直してください。",
    );
    // **控えを戻したときに何が起きるかまで言う**（#508）。戻す手段は取り込みしか
    // 無く、取り込んだ絵は未作成から始まる。言わないと、勧めたとおりに進んで作り
    // 直し、消せない draft issue が重複する。句ごとに見る。
    await expect(page.locator(".conflict")).toContainText(
      "控えを「取り込み」で戻すと、開き直した内容は置き換わり、作成済みの絵も未作成から始まります。",
    );
    await expect(page.locator(".conflict")).toContainText(
      "作成し直すと GitHub の draft issue が重複します。",
    );
    // 「≡」は目で探す人のための添え書きで、読み上げには入れない。入口の名前は
    // 「メニュー」で、記号まで読むと名前と食い違う。
    await expect(page.locator('.conflict [aria-hidden="true"]')).toHaveText("（≡）");

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);
    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      elements: unknown[];
    };
    expect(scene.elements.length).toBe(saved + 1);
  });

  // 上限を超えたシーンは保存できない（ADR 0038）。**描いたものは失われない**
  // ので、そのことと、何をすれば保存できるのかが画面から分かる必要がある。
  test("大きすぎて保存できないときは、貼った画像を減らすよう案内する", async ({
    page,
  }) => {
    const mock = baseMock();
    mock.saveSceneError = {
      status: 413,
      body: { code: "scene_too_large", error: "etoki: board scene is too large" },
    };
    await openBoardWithMock(page, mock);
    await drawRectangle(page);
    await saveScene(page);

    // 打ち手まで言う。「大きすぎます」だけでは、描いた量を減らせと読める。
    await expect(page.getByText("貼った画像が大きすぎて保存できません")).toBeVisible();
    // 押し直しても同じ答えが返るので、再試行は出さない（ADR 0058）。
    await expect(
      page.getByRole("alert").getByRole("button", { name: "再試行" }),
    ).toHaveCount(0);
    // 拒まれたのは保存だけ。描いたものはキャンバスに残り、続けて編集できる。
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  });

  // 1 回の要求を断るのが etoki の手前（載せた先の基盤）のこともある（ADR 0120）。
  // 基盤の 413 は JSON でなく code を持たないので、読み方を決めないと「内部
  // エラー」と出て、何を減らせばよいかも、断ったのが etoki でないことも読めない。
  test("etoki の手前が大きすぎるとして断ったときも、そう言って未保存のまま残す", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await rejectSaveBeforeEtoki(page);
    await drawRectangle(page);
    await saveScene(page);

    // 誰が断ったかと、打ち手の 2 つを句ごとに見る。通知の主文
    // （`.notification-message`）で見る。畳んだ詳細には基盤の HTML が入っている。
    const message = page.getByRole("alert").locator(".notification-message");
    await expect(message).toContainText(
      "etoki の手前（載せている基盤やプロキシ）が、1 回に送る量が大きすぎるとして断りました",
    );
    await expect(message).toContainText("大きな画像を小さいものに貼り替える");
    await expect(message).toContainText("基盤の側で受けられる大きさを確かめてください");
    await expect(message).not.toContainText("etoki の内部でエラーが起きました");
    // 押し直しても同じ答えが返るので、再試行は出さない（ADR 0058）。
    await expect(
      page.getByRole("alert").getByRole("button", { name: "再試行" }),
    ).toHaveCount(0);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    // 断ったのは手前で、モックの保存（etoki の代わり）には届いていない。
    expect(mock.saveRequests).toHaveLength(0);
  });

  // 上限を導入する前に保存された(と想定する)大きいボードは、開いた時点で
  // 保存できないと分かる（issue #103）。押してから 413 で気づくのでは遅い。
  test("上限を超えたまま保存されているボードは、開いた時点で分かる", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), sceneOverLimit: true };
    await installApi(page, mock);

    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await expect(
      page.getByText("このボードは保存できる上限を超えています"),
    ).toBeVisible();
  });

  // 保存が成功した = サーバーの上限を満たした、という事実で警告を下ろす。
  // フロントは上限の数値を知らないので、この推論でしか消せない（ADR 0038）。
  test("保存に成功すると、上限超過の警告が消える", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), sceneOverLimit: true };
    await installApi(page, mock);

    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await expect(
      page.getByText("このボードは保存できる上限を超えています"),
    ).toBeVisible();

    await drawRectangle(page);
    await saveScene(page);

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(page.getByText("このボードは保存できる上限を超えています")).toBeHidden();

    // 開き直しても出ない。サーバーが返す sceneOverLimit で出し直すので、
    // 画面上で消えただけで開き直すと戻るなら、警告の出どころがずれている。
    // 読み込み直すと URL のボードがそのまま開く（ADR 0059）。
    await page.reload();
    await waitForBoard(page, BOARD_NAME);
    await expect(page.getByText("このボードは保存できる上限を超えています")).toBeHidden();
  });

  // 押す前に、いまどれくらいの大きさかが見えている（中核思想 3）。
  // **上限との比は出さない**（ADR 0018 / 0038）ので、ここで見るのは大きさだけ。
  test("保存する前にシーンの大きさが出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await expect(page.locator(".badge-size")).toHaveText(/^[\d.]+ (B|KiB|MiB)$/);
  });

  // 未保存でも絵解ける（#247）。押すと保存が入り、保存はほかの注釈の結果も
  // 捨てるので、押す前にそれを言う。
  test("未保存のまま詳細を開くと、絵解くと保存されることを案内する", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await drawRectangle(page);

    const detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByRole("button", { name: "絵解く" })).toBeEnabled();
    await expect(
      detail.getByText("押すと保存してから読みます", { exact: false }),
    ).toBeVisible();
  });

  // 保存は明示操作だけ（ADR 0021）なので、押すまでの手数の少なさがそのまま
  // 値打ちになる。**誰も拾わないと既定の動作（ブラウザの「ページを保存」）に
  // 落ちる。** Excalidraw 側の Ctrl+S は `UIOptions` から外してある（ADR 0045）
  // ので、押しても何も起きず preventDefault もされない（issue #145）。
  test("Ctrl / Cmd + S で保存できる", async ({ page }) => {
    await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await drawRectangle(page);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();

    const saved = page.waitForRequest(
      (req) => req.method() === "PUT" && new URL(req.url()).pathname.endsWith("/scene"),
    );
    await page.locator(".excalidraw canvas").first().press("ControlOrMeta+s");
    await saved;

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // 切れると: 非ラテン配列（ロシア語など）では物理の S を押しても `e.key` が
  // "s" にならないので誰も拾わず、**ブラウザの「ページを保存」が開く。**
  // Ctrl+S の習慣はキーの位置で覚えているので、`e.code` も見る。
  //
  // Playwright の `press` は配列を差し替えられないので、`key` と `code` が
  // 食い違うイベントを直に投げる。**ハンドラは window で聴いている**ので届く。
  test("非ラテン配列でも Ctrl / Cmd + S で保存できる", async ({ page }) => {
    await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);

    await drawRectangle(page);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();

    const saved = page.waitForRequest(
      (req) => req.method() === "PUT" && new URL(req.url()).pathname.endsWith("/scene"),
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "\u044B", // ロシア語配列で物理の S が返す文字
          code: "KeyS",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await saved;

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // キーボードの無い端末でも保存だけができる（#296、ADR 0089）。**未保存の
  // あいだだけ出す。** 保存済みで出すと、押しても書くものの無いボタンが
  // 「絵解き」の隣に残る。
  //
  // 押しても絵解きの面を開かないことは `BoardStatus.test.tsx` が見る。ここで
  // 「開いていない」を見ても、「絵解き」が開くのは保存のあとの取り直しを
  // 待ってからなので、取り違えた配線でも見るのが先なら通ってしまう。
  test("「保存」は未保存のあいだだけ出て、押すと保存する", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    const save = saveButton(page);
    await expect(save).toHaveCount(0);

    await drawRectangle(page);
    await expect(save).toBeVisible();
    // ショートカットは見える文にせず、読み上げにだけ伝える（ADR 0089）。
    // キーボードの無い端末で、押せない口を案内しないため。
    await expect(save).toHaveAttribute("aria-keyshortcuts", "Control+S Meta+S");
    await save.click();

    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
    await expect(save).toHaveCount(0);
    expect(mock.saveRequests).toHaveLength(1);
  });

  // **押せないときも既定の動作は止める。** 「保存できなかった」の代わりに
  // ブラウザの保存ダイアログが出るのは、押せない理由を見せるどころではない。
  // 押せないあいだ（保存中）に押して確かめる。
  //
  // **修飾キーはブラウザが名乗るプラットフォームで選ぶ**（#584）。macOS では
  // Excalidraw が ⌘ を修飾キーと読み、Ctrl+S は修飾なしの `s` として拾って伝播を
  // 止めるので、Ctrl で投げると保存にもここの見張りにも届かない。**Mac を名乗る
  // ブラウザでも回す。** CI は Linux なので、そうしないと Ctrl に戻されても緑の
  // まま、macOS の手元でだけ落ちる。
  for (const mac of [false, true]) {
    test(`押せないあいだに押しても、ブラウザの既定に落とさない${mac ? "（Mac を名乗るブラウザ）" : ""}`, async ({
      page,
    }) => {
      if (mac) {
        // Excalidraw は読み込んだ時点の `navigator.platform` で修飾キーを決める
        // ので、ページの script より先に差し替える。
        await page.addInitScript(() => {
          Object.defineProperty(Navigator.prototype, "platform", {
            get: () => "MacIntel",
          });
        });
      }
      await installApi(page, baseMock());
      await page.goto("/");
      await openBoard(page, BOARD_NAME);
      await drawRectangle(page);
      // 手元の macOS では差し替えなくても Mac を名乗る。
      const meta = await page.evaluate(() => /Mac/.test(navigator.platform));
      expect(meta).toBe(mac || process.platform === "darwin");

      let release = (): void => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await holdSave(page, held);

      const requests: string[] = [];
      page.on("request", (req) => {
        if (req.method() === "PUT") requests.push(req.url());
      });

      await page
        .locator(".excalidraw canvas")
        .first()
        .press(meta ? "Meta+s" : "Control+s");
      // 保存しているあいだ、右上の「絵解き」は「準備中…」と名乗る（#247）。
      await expect(page.getByRole("button", { name: "準備中…" })).toBeVisible();

      // 既定の動作が止まったかは、押した側で見るしかない。ブラウザの保存
      // ダイアログは Playwright からは観測できない。
      const prevented = await page.evaluate(async (meta) => {
        let seen = false;
        const watch = (e: KeyboardEvent) => {
          if (e.key === "s") seen = e.defaultPrevented;
        };
        // **`keydown` の最後に見る。** 先に登録すると、保存側が
        // preventDefault する前に読むことになる。
        window.addEventListener("keydown", watch);
        document.querySelector("canvas")?.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "s",
            ctrlKey: !meta,
            metaKey: meta,
            bubbles: true,
            cancelable: true,
          }),
        );
        window.removeEventListener("keydown", watch);
        return seen;
      }, meta);

      expect(prevented).toBe(true);
      release();
      await expect(page.getByText("未保存", { exact: true })).toBeHidden();
      // 押せないあいだの 1 回は保存を重ねない。
      expect(requests).toHaveLength(1);
    });
  }

  // 保存中にもう一度押しても、2 本目を投げない（issue #145）。
  //
  // **同じ tick に 2 回押す。** `saving` は state なので、次の描画までは 2 回目が
  // まだ false を読む。ボタンだけなら押し間違いの二度押しで済んだが、
  // Ctrl / Cmd + S には**キーの自動リピート**があり、押しっぱなしで keydown が
  // 連続する。押した時点で弾く ref を外すと、ここが 2 本目を数える。
  //
  // 押す間隔を空けると、そのあいだに再描画が入って state だけでも通ってしまう。
  // dispatchEvent で 2 つ続けて投げているのはそのため。
  test("保存中に押しても、保存を重ねない", async ({ page }) => {
    await installApi(page, baseMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await drawRectangle(page);

    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await holdSave(page, held);

    const saves: string[] = [];
    page.on("request", (req) => {
      if (req.method() === "PUT" && new URL(req.url()).pathname.endsWith("/scene")) {
        saves.push(req.url());
      }
    });

    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key: "s",
            ctrlKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      }
    });

    // 保存しているあいだ、右上の「絵解き」は「準備中…」と名乗る（#247）。
    await expect(page.getByRole("button", { name: "準備中…" })).toBeVisible();

    // 再描画を挟んだあとの 1 回も通さない。こちらはボタンの disabled と同じ式が
    // 効いていることを見る。
    await page.locator(".excalidraw canvas").first().press("ControlOrMeta+s");
    await expect(page.getByRole("button", { name: "準備中…" })).toBeVisible();

    release();
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    expect(saves).toHaveLength(1);
  });

  test("保存すると、それまでの解釈結果は捨てられる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const card = annotationCard(page, "ログイン");
    const detail = annotationDetail(page, "ログイン");
    await interpret(card);
    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toBeVisible();

    // 描くには詳細を閉じてキャンバスを空ける。描いたら開き直し、**開いたまま**
    // 保存する。閉じてから保存すると、見えない詳細の中を確かめることになる。
    await detail.getByRole("button", { name: "閉じる" }).click();
    await drawRectangle(page);
    await card.locator(".annotation-open").click();
    await saveScene(page);

    // 解釈は保存済みシーンに対する結果。保存したら対象が変わっているので、
    // 古い結果のまま作成させてはならない。
    await expect(
      detail.getByText("まだ絵解きしていません", { exact: false }),
    ).toBeVisible();
    await expect(detail.getByRole("button", { name: "GitHub に作成する" })).toHaveCount(
      0,
    );
    // 引いた解釈も捨てるので、帯は「絵解き直す」ではなく「絵解く」に戻る。
    // 「絵解き直す」のままだと、捨てた結果がまだどこかにあるように読める。
    await expect(detail.getByRole("button", { name: "絵解く" })).toBeEnabled();
  });
});
