import { expect, test } from "@playwright/test";

import type { SyncRun } from "../src/api/types";
import { annotationCard, openAnnotationDetail, openBoardWithMock } from "./helpers/board";
import { emptyScene } from "./helpers/boardData";
import {
  ANNOTATION_IDS,
  BOARD_ID,
  annotations,
  baseMock,
  board,
  historyRuns,
  mixedFramesMock,
  multiFrameMock,
} from "./helpers/fixtures";

test.describe("注釈の状態", () => {
  // 変更ありは作り直すかを決める材料なので、作成済みの下に埋もれさせない。
  // fixture は保存順に 未作成・作成済み・変更あり で返す。
  test("手を打つ必要があるものから並ぶ", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const cards = page.locator("li.annotation");
    await expect(cards).toHaveCount(3);
    await expect(cards.nth(0)).toContainText("セッション管理");
    await expect(cards.nth(1)).toContainText("ログイン");
    await expect(cards.nth(2)).toContainText("パスワード再設定");
  });

  test("3 状態がバッジとして出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await expect(annotationCard(page, "ログイン").getByText("未作成")).toBeVisible();
    await expect(
      annotationCard(page, "パスワード再設定").getByText("作成済み"),
    ).toBeVisible();
    await expect(
      annotationCard(page, "セッション管理").getByText("変更あり"),
    ).toBeVisible();
  });

  // カードは名前・状態・要約 1 行だけ（#201）。粒度と種別の選択、GitHub に
  // あるもの、実行の履歴、解釈の口は詳細にある。カードに並べていたころは、
  // 注釈が 3 つで右のパネルが埋まり、ほかの注釈の状態が読めなくなった。
  test("カードには名前・状態・要約だけが出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    // GitHub の件数は 1 件以上のときだけ添える。
    await expect(annotationCard(page, "ログイン")).toContainText(
      "粒度 未指定 · 種別 未指定",
    );
    await expect(annotationCard(page, "ログイン")).not.toContainText("GitHub に");
    await expect(annotationCard(page, "パスワード再設定")).toContainText(
      "粒度 epic · 種別 未指定 · GitHub に 2 件",
    );
    await expect(annotationCard(page, "セッション管理")).toContainText(
      "粒度 issue · 種別 シーケンス図 · GitHub に 1 件",
    );

    const card = annotationCard(page, "セッション管理");
    await expect(card.getByRole("combobox")).toHaveCount(0);
    await expect(card.getByRole("button")).toHaveCount(1);
  });

  test("粒度はサーバーが返した値が選ばれている", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    // 空文字は「指定なし」。粒度の判断を LLM に任せることを表す。
    for (const [name, value] of [
      ["ログイン", ""],
      ["パスワード再設定", "epic"],
      ["セッション管理", "issue"],
    ] as const) {
      const detail = await openAnnotationDetail(page, name);
      await expect(detail.getByLabel("粒度")).toHaveValue(value);
    }
  });

  // 何の図として読ませるかは人が選ぶ。**ひな形は絵を置くだけ**（ADR 0047）
  // なので、種別が載る先は注釈の詳細しかない。
  test("種別はサーバーが返した値が選ばれている", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const session = await openAnnotationDetail(page, "セッション管理");
    await expect(session.getByLabel("種別")).toHaveValue("sequence");
    // 選んでいない囲みは「指定なし」。空文字は DiagramKind に無い値なので、
    // シーンには載っていない（キーごと落ちている）。
    const login = await openAnnotationDetail(page, "ログイン");
    await expect(login.getByLabel("種別")).toHaveValue("");
  });

  // 種別は content_hash の入力なので、選び直せば「変更あり」になる。ここでは
  // 保存前なので、選んだことが未保存として現れることまでを見る。
  test("種別を選び直すと未保存になる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await expect(page.getByText("未保存の変更あり")).toBeHidden();

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByLabel("種別").selectOption("er");

    await expect(page.getByText("未保存の変更あり")).toBeVisible();
  });

  test("GitHub にある項目は畳まれていて、開くと中身が出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    const item = detail.getByText("再設定メールを送る");

    await expect(item).toBeHidden();
    await detail.getByRole("button", { name: "GitHub にある 2 件" }).click();
    await expect(item).toBeVisible();
  });

  // 逆方向同期は実装しないので、作成時に記録したものが唯一の手がかり
  // （ADR 0023）。
  test("GitHub にある項目の本文が読める", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: "GitHub にある 2 件" }).click();

    const item = detail.locator("li").filter({ hasText: "再設定メールを送る" }).last();
    await item.getByText("本文", { exact: true }).click();
    await expect(item.getByText("有効期限つきのリンクを送る")).toBeVisible();
  });

  // 記録を始める前に作った item は本文を持たない。GitHub からは取り直せない
  // ので、無いことをそのまま出す。
  test("本文を記録していない項目は、無いことが分かる", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "セッション管理");
    await detail.getByRole("button", { name: "GitHub にある 1 件" }).click();

    await expect(detail.getByText("本文なし")).toBeVisible();
  });

  // 名前を付けていない frame は Excalidraw 側も `Frame` としか描かないので、
  // 名前を頼りにすると全部同じ見出しで並ぶ（ADR 0022）。
  test("名前の無い注釈は一覧上の位置で採番して出す", async ({ page }) => {
    await openBoardWithMock(page, multiFrameMock());

    await expect(annotationCard(page, "絵2")).toBeVisible();
  });

  // 押す → updateScene → onChange → 選択の反映、の一周が実ブラウザで
  // 通ることを見る。ここが切れると、どのカードがどのフレームか分からない
  // という元の状態に戻る。**口は詳細の「キャンバスで見る」**（#201）。カードを
  // 押すと詳細が開く。
  test("「キャンバスで見る」でフレームが選ばれ、カードが強調される", async ({ page }) => {
    await openBoardWithMock(page, multiFrameMock());

    const card = annotationCard(page, "絵2");
    await expect(card).not.toHaveAttribute("aria-current", "true");

    const detail = await openAnnotationDetail(page, "絵2");
    await detail.getByRole("button", { name: "キャンバスで見る" }).click();

    // 詳細を閉じてから寄せる。開いたままだと、選んだ frame が詳細の裏に隠れる。
    await expect(detail).toBeHidden();
    await expect(card).toHaveAttribute("aria-current", "true");
    await expect(annotationCard(page, "ログイン")).not.toHaveAttribute(
      "aria-current",
      "true",
    );
    // 選択とスクロールは appState の話で、保存すべき変更ではない。
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // 注釈の frame とただの frame は混在するのが前提（ルートの CLAUDE.md）。
  // 見分ける手段が無いと、状態を見せるという中核思想 3 に届かない。
  test("注釈にした frame だけがキャンバス上で印を持つ", async ({ page }) => {
    await openBoardWithMock(page, mixedFramesMock());

    const marks = page.locator(".annotation-overlay-frame");
    await expect(marks).toHaveCount(2);
    // 粒度も見分けられる。パネルを開かないと epic か issue か分からない状態に
    // しない。札は一覧と同じ見出しを出す（#517）。
    await expect(marks.getByText("パスワード再設定 epic", { exact: true })).toBeVisible();
    await expect(marks.getByText("ログイン", { exact: true })).toBeVisible();
  });

  // #517: カードの「絵2」がキャンバスのどれかを、選ばずに見て分かる。番号は
  // 一覧の中の位置で振るので、札とカードで同じ注釈に同じ番号が出る（ADR 0022 の
  // 追記）。
  test("名前の無い注釈の札には、カードと同じ番号が出る", async ({ page }) => {
    await openBoardWithMock(page, multiFrameMock());

    await expect(annotationCard(page, "絵2")).toBeVisible();
    const marks = page.locator(".annotation-overlay-frame");
    await expect(marks.getByText("絵2", { exact: true })).toBeVisible();
    await expect(marks.getByText("ログイン", { exact: true })).toBeVisible();
  });

  // #517: 詳細で選び直した値はキャンバスに書かれ、印はそれを読む。カードだけ
  // 保存済みの値のまま残ると、保存するまで画面の場所によって違う値が出る。
  test("詳細で選び直した粒度・種別・名前は、保存しなくてもカードに出る", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());

    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByLabel("粒度").selectOption("epic");
    await detail.getByLabel("種別").selectOption("er");
    await detail.getByRole("button", { name: "ログイン" }).click();
    await detail.getByLabel("名前").fill("サインイン");
    await detail.getByLabel("名前").press("Enter");
    // 名前を変えると詳細の見出しも変わる。
    await page
      .getByRole("dialog", { name: "絵解き サインイン", exact: true })
      .getByRole("button", { name: "閉じる" })
      .click();

    await expect(page.getByText("未保存の変更あり")).toBeVisible();
    const card = annotationCard(page, "サインイン");
    await expect(card).toBeVisible();
    await expect(card.locator(".annotation-open-summary")).toHaveText(
      "粒度 epic · 種別 ER 図",
    );
    // 3 状態は保存済みの判定のまま。保存するまで「未作成」から動かない。
    await expect(card.locator(".badge")).toHaveText("未作成");
  });

  // 印はキャンバスの外に重ねているので、スクロールやズームに自分では追従
  // しない。Excalidraw の onChange で引き直している。ここが切れると、枠だけが
  // 元の位置に取り残される。
  test("キャンバスをスクロールすると印も一緒に動く", async ({ page }) => {
    await openBoardWithMock(page, mixedFramesMock());

    const mark = page.locator(".annotation-overlay-frame").first();
    const before = await mark.boundingBox();
    if (!before) throw new Error("印が出ていない");

    const canvas = page.locator(".excalidraw canvas").first();
    const box = await canvas.boundingBox();
    if (!box) throw new Error("キャンバスが表示されていない");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 200);

    await expect.poll(async () => (await mark.boundingBox())?.y).toBeLessThan(before.y);
  });

  // 印は重ねているだけで、frame そのものは変えていない。外した跡が残らない
  // ことも同じ理由で確かめる。
  test("注釈を外すと印も消える", async ({ page }) => {
    await openBoardWithMock(page, mixedFramesMock());

    // 「キャンバスで見る」でそのフレームが選ばれ、パネルに外す口が出る。
    const detail = await openAnnotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "キャンバスで見る" }).click();
    await page.getByRole("button", { name: /を絵から外す/ }).click();

    await expect(page.locator(".annotation-overlay-frame")).toHaveCount(1);
  });

  test("注釈が無いボードでは案内を出す", async ({ page }) => {
    const mock = baseMock();
    mock.details[BOARD_ID] = { ...board(), scene: emptyScene() };
    mock.annotations[BOARD_ID] = [];
    await openBoardWithMock(page, mock);

    await expect(page.getByText("保存済みの絵はありません。")).toBeVisible();
    await expect(page.getByText(/保存していない絵が/)).toBeHidden();
  });

  // #517: 絵にした直後は、保存するまで一覧に出ない（状態は保存済みシーンが
  // 基準）。「保存済みの絵はありません」のままにすると、絵にできたのかが
  // パネルから読めない。数と、並ぶ条件（保存）を言う。保存したら消える。
  test("絵にしたばかりの絵は、保存するまで数と案内が出る", async ({ page }) => {
    const mock = mixedFramesMock();
    await openBoardWithMock(page, mock);

    await expect(page.getByText(/保存していない絵が/)).toBeHidden();
    // 全部を選ぶと、ただの frame（メモ）が「絵にする」に並ぶ。
    await page
      .locator(".excalidraw canvas")
      .last()
      .click({ position: { x: 640, y: 120 } });
    await page.keyboard.press("ControlOrMeta+a");
    await page.getByRole("button", { name: /^メモ\s*を絵にする$/ }).click();

    await expect(
      page.getByText("保存していない絵が 1 件あります。保存するとここに並びます。"),
    ).toBeVisible();
    // 札は番号なしの「絵」。一覧に無いので番号を持たない。
    await expect(
      page.locator(".annotation-overlay-frame").getByText("絵", { exact: true }),
    ).toBeVisible();
  });
});

/**
 * 実行の履歴（ADR 0007）。
 *
 * **「GitHub にある N 件」とは別物。** あちらは run 履歴を畳んだ「いま在るもの」で、
 * こちらは 1 回ずつの記録。答えている問いが違う（ADR 0026）。
 */
test.describe("実行の履歴", () => {
  /** `historyRuns` を返すボード。runs の中身を差し替えたいときは引数で渡す。 */
  function withRuns(runs: SyncRun[] = historyRuns()) {
    const mock = baseMock();
    mock.runs = { [ANNOTATION_IDS.created]: { status: 200, body: runs } };
    return mock;
  }

  // **押されるまで引かない**（中核思想 3）。開いただけで引くと、注釈の数だけ
  // 問い合わせが増える。
  test("履歴は押したときだけ引かれる", async ({ page }) => {
    let requests = 0;
    page.on("request", (req) => {
      if (new URL(req.url()).pathname.endsWith("/runs")) requests += 1;
    });

    await openBoardWithMock(page, withRuns());

    // 詳細を開いただけでは引かない。**件数は読み込んだあとだけ添える。** 開く
    // 前は件数を知らない。
    const detail = await openAnnotationDetail(page, "パスワード再設定");
    const toggle = detail.getByRole("button", { name: /^実行の履歴/ });
    await expect(toggle).toHaveAccessibleName("実行の履歴");
    expect(requests).toBe(0);

    await toggle.click();
    await detail.getByRole("button", { name: "履歴を読み込む" }).click();

    // 畳み込み（「GitHub にある N 件」）にも同じタイトルが並ぶので、履歴の中に
    // 絞って見る。**同じ文字列を別の問いに対する答えとして出している**ことが
    // ここで分かる（ADR 0026）。
    const history = detail.locator(".run-history");
    await expect(history.getByText("再設定メールを送る")).toBeVisible();
    await expect(history.getByText("パスワード再設定")).toBeVisible();
    await expect(toggle).toHaveAccessibleName("実行の履歴 2 件");
    expect(requests).toBe(1);
  });

  // 一度失敗しても、その場で読み直せる（#105 のレビュー指摘）。
  //
  // **失敗した状態はキーとして残る。** 読み直す口を出さないと、通信が 1 度
  // 失敗しただけで、ボードを開き直すまでその注釈の履歴を読めない。
  test("履歴の読み込みに失敗しても、その場で読み直せる", async ({ page }) => {
    const mock = withRuns();
    const succeeds = mock.runs?.[ANNOTATION_IDS.created];
    if (!succeeds) throw new Error("前提が崩れている: 履歴のモックが無い");

    mock.runs = {
      [ANNOTATION_IDS.created]: {
        status: 500,
        body: { code: "internal", error: "boom" },
      },
    };
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: /^実行の履歴/ }).click();
    await detail.getByRole("button", { name: "履歴を読み込む" }).click();
    await expect(detail.getByText("履歴を読み込めませんでした")).toBeVisible();

    // 直ったら、開き直さずに読める。
    mock.runs = { [ANNOTATION_IDS.created]: succeeds };
    await detail.getByRole("button", { name: "履歴を読み込み直す" }).click();

    await expect(
      detail.locator(".run-history").getByText("再設定メールを送る"),
    ).toBeVisible();
  });

  // 途中失敗の手掛かりが応答 1 回ぶんしか生きていないと、翌日戻ってきた開発者
  // には「作れた件数が少ない run」にしか見えない（ADR 0043）。開き直したあとに
  // 何が見えるかを固定する。ここが切れると #110 に戻る。
  test("途中で失敗した run は、開き直したあとも履歴からそれと分かる", async ({
    page,
  }) => {
    // 途中で失敗したのは新しいほうの run。古いほうは完走している。
    const mock = withRuns(
      historyRuns().map((run, i) =>
        i === 0
          ? {
              ...run,
              outcome: "incomplete" as const,
              error: "github graphql: rate limited",
            }
          : { ...run, outcome: "complete" as const },
      ),
    );
    // 一覧にも出る。履歴を開かないと気づけないのでは、見せたことにならない。
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created ? { ...a, lastRunOutcome: "incomplete" } : a,
    );
    await openBoardWithMock(page, mock);

    const card = annotationCard(page, "パスワード再設定");
    await expect(
      card.getByText("前回の実行は途中で失敗しました", { exact: false }),
    ).toBeVisible();
    // 状態そのものは変えない。作れたぶんは記録されている（ADR 0009）。
    await expect(card.getByText("作成済み")).toBeVisible();

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: /^実行の履歴/ }).click();
    await detail.getByRole("button", { name: "履歴を読み込む" }).click();

    const history = detail.locator(".run-history");
    await expect(history.getByText("途中で失敗しました（1 件は作成済み）")).toBeVisible();
    // 理由は畳んで残す。利用者向けの文言ではない（ADR 0034）。
    await expect(history.getByText("github graphql: rate limited")).toBeHidden();
    await history.locator(".error-detail > summary").click();
    await expect(history.getByText("github graphql: rate limited")).toBeVisible();

    // 完走した run には何も出さない。全部に印が付くと、印が意味を失う。
    await expect(history.locator(".error")).toHaveCount(1);
  });

  // 届いたか分からない書き込みは、開き直したあとも出し続ける（ADR 0056、#170）。
  //
  // **打ち手は「GitHub を見る」しかない。** 確かめるまで消えないので、開かないと
  // 気づけない場所（details）には入れない。
  test("届いたか分からない書き込みは、開き直しても畳まずに出る", async ({ page }) => {
    const mock = withRuns();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            unconfirmedItems: [
              {
                // 応答を失った作成なので item ID は無い。
                itemId: "",
                kind: "issue" as const,
                title: "確認できていないほう",
                body: "",
                localId: "i9",
                action: "created" as const,
                confirmed: false,
              },
            ],
          }
        : a,
    );
    await openBoardWithMock(page, mock);

    // カードには件数を畳まずに出す。詳細を開かなくても気づける。
    await expect(annotationCard(page, "パスワード再設定")).toContainText(
      "届いたか分からない書き込みが 1 件あります。",
    );

    // 詳細でも畳まない。開閉の操作をしないまま一覧が読める。
    const detail = await openAnnotationDetail(page, "パスワード再設定");
    const unconfirmed = detail.locator(".unconfirmed-items");
    await expect(unconfirmed.getByText("確認できていないほう")).toBeVisible();
    await expect(
      unconfirmed.getByText("GitHub に届いたか確認できていません", { exact: false }),
    ).toBeVisible();

    // **「GitHub にある N 件」には数えない。** 畳み込み（ADR 0026）の 2 件のまま
    // で、3 件にはならない。数えると在る件数が嘘になる。
    await expect(
      detail.getByRole("button", { name: "GitHub にある 2 件" }),
    ).toBeVisible();
  });

  // 種別と親を設定できていない項目は、カードの件数と「GitHub にある」の項目の
  // 印で見せる（ADR 0139、#441）。**記録していない項目（省略）と設定し終えた
  // 項目には出さない。** 切れると: 種別の無い draft issue がビューから漏れても、
  // 画面はふつうの「作成済み」のまま。
  test("種別と親を設定できていない項目は、カードで数え、GitHub にあるの項目に印を出す", async ({
    page,
  }) => {
    const mock = withRuns();
    const created = annotations().find((a) => a.id === ANNOTATION_IDS.created);
    const [stopped, other] = created?.items ?? [];
    if (stopped === undefined || other === undefined) {
      throw new Error("fixture: 作成済みの注釈に項目が 2 件ない");
    }
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            items: [
              { ...stopped, fieldsSet: false },
              // 記録していない項目（省略）。印も件数も出さない。
              other,
            ],
          }
        : a,
    );
    await openBoardWithMock(page, mock);

    await expect(annotationCard(page, "パスワード再設定")).toContainText(
      "種別と親を設定できていない項目が 1 件あります。",
    );

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    await detail.getByRole("button", { name: "GitHub にある 2 件" }).click();
    const hint =
      "種別と親を設定できていません。GitHub の Project で直接設定するか、絵解き直して更新すると張り直されます。";
    const rows = detail.locator(".annotation-detail-region .plain-list > li");
    await expect(rows.filter({ hasText: stopped.title })).toContainText(hint);
    await expect(rows.filter({ hasText: other.title })).not.toContainText(hint);
  });

  // 見た結果を記録する（ADR 0126）。**GitHub には何も書かない。** 在った作成は
  // 「GitHub にある」に入り、ほかは未確定の一覧から外れるだけ。
  test("見た結果を記録すると、未確定の一覧から外れ、在った作成は GitHub にあるに入る", async ({
    page,
  }) => {
    const mock = withRuns();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            unconfirmedItems: [
              {
                itemId: "",
                kind: "issue" as const,
                title: "確認できていない作成",
                body: "",
                localId: "i9",
                action: "created" as const,
                confirmed: false,
                recordId: 9,
              },
              {
                itemId: "PVTI_x",
                kind: "issue" as const,
                title: "確認できていない更新",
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
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    const unconfirmed = detail.locator(".unconfirmed-items");
    // 行ごとの名前は見えない題名を添えたもの。ブラウザは間に空白を挟む。
    const url = "https://github.com/users/acme/projects/1?itemId=42";
    await detail
      .getByLabel("見つけた draft issue の URL（確認できていない作成）")
      .fill(url);

    // 契約のメソッドとパスで飛ぶこと（`.claude/rules/e2e-mocks.md`）。
    const sent = page.waitForRequest(
      (req) =>
        req.method() === "POST" &&
        new URL(req.url()).pathname ===
          `/api/boards/${BOARD_ID}/annotations/${ANNOTATION_IDS.created}/unconfirmed/9/resolution`,
    );
    await detail.getByRole("button", { name: "あった （確認できていない作成）" }).click();
    await sent;

    // 取り直した一覧で、作成は「GitHub にある」に入り、未確定に残るのは更新だけ。
    await expect(
      detail.getByRole("button", { name: "GitHub にある 3 件" }),
    ).toBeVisible();
    await expect(unconfirmed.getByText("確認できていない作成")).toHaveCount(0);
    await expect(unconfirmed).toContainText(
      "1 件は、GitHub に届いたか確認できていません。",
    );

    await detail
      .getByRole("button", { name: "届いていなかった （確認できていない更新）" })
      .click();
    // 全部外れたら節ごと消え、カードの知らせも消える。
    await expect(unconfirmed).toHaveCount(0);
    await expect(annotationCard(page, "パスワード再設定")).not.toContainText(
      "届いたか分からない書き込み",
    );
    // 「GitHub にある」は増えない（無かったものを在ることにしない）。
    await expect(
      detail.getByRole("button", { name: "GitHub にある 3 件" }),
    ).toBeVisible();

    expect(mock.resolutionRequests).toEqual([
      {
        annotationId: ANNOTATION_IDS.created,
        recordId: 9,
        body: { resolution: "present", itemUrl: url },
      },
      {
        annotationId: ANNOTATION_IDS.created,
        recordId: 10,
        body: { resolution: "absent" },
      },
    ]);
  });

  // 断られたら、その行に理由を出して何も外さない。**貼った URL も残す。** 直して
  // 押し直せるように。
  test("記録を断られたら、その行に理由を出して一覧から外さない", async ({ page }) => {
    const mock = withRuns();
    mock.annotations[BOARD_ID] = annotations().map((a) =>
      a.id === ANNOTATION_IDS.created
        ? {
            ...a,
            unconfirmedItems: [
              {
                itemId: "",
                kind: "issue" as const,
                title: "確認できていない作成",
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
    mock.resolveUnconfirmedError = {
      status: 422,
      body: { code: "item_not_in_project", error: "item not in project" },
    };
    await openBoardWithMock(page, mock);

    const detail = await openAnnotationDetail(page, "パスワード再設定");
    const field = detail.getByLabel(
      "見つけた draft issue の URL（確認できていない作成）",
    );
    await field.fill("https://github.com/users/acme/projects/9?itemId=42");
    await detail.getByRole("button", { name: "あった （確認できていない作成）" }).click();

    const row = detail.locator(".unconfirmed-resolve");
    await expect(row.getByText("記録できませんでした", { exact: false })).toBeVisible();
    await expect(field).toHaveValue("https://github.com/users/acme/projects/9?itemId=42");
    await expect(
      detail.locator(".unconfirmed-list > li", { hasText: "確認できていない作成" }),
    ).toHaveCount(1);
    await expect(
      detail.getByRole("button", { name: "GitHub にある 2 件" }),
    ).toBeVisible();
  });

  // 一度も実行していない注釈に履歴の枠を出さない。常に出すと、空の枠が
  // 注釈の数だけ並ぶ。
  test("未実行の注釈には履歴を出さない", async ({ page }) => {
    await openBoardWithMock(page, withRuns());

    const detail = await openAnnotationDetail(page, "ログイン");
    await expect(detail.getByRole("button", { name: /^実行の履歴/ })).toHaveCount(0);
  });
});
