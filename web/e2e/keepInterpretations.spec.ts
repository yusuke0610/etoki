import { expect, test, type Page } from "@playwright/test";

import { holdSave } from "./helpers/api";
import {
  annotationCard,
  annotationDetail,
  drawRectangle,
  interpret,
  openAnnotationDetail,
  openBoardWithMock,
  saveScene,
} from "./helpers/board";
import { ANNOTATION_IDS, baseMock } from "./helpers/fixtures";

/**
 * 保存のあと、入力が変わった絵の解釈だけを捨てる（ADR 0123、#510）。
 *
 * 文字側の入力はサーバーが返す要約で比べ、モックでは `changeInterpretationInput`
 * で表す（`editedDrafts.spec.ts`）。**ここで見るのは画像の側。** 送った画像と、
 * 保存の直後にキャンバスから書き出した画像を比べる。書き出しは canvas が要るので
 * 単体テストでは本物を通せない（`web/e2e/CLAUDE.md`「E2E テスト」）。
 *
 * 切れると: 書き出すたびに画像が変わる（同じ絵でも要約が揃わない）なら、変えて
 * いない絵の解釈まで捨てて、この spec の「残る」側が落ちる。比べずに全部残すなら、
 * 描き足した絵の解釈が残って「捨てる」側が落ちる。
 */

/** 結果の 1 件目のタイトル。解釈が出ているかをこれで見る。 */
const FIRST_TITLE = "1 件目のタイトル";

/**
 * 詳細の「キャンバスで見る」で寄せた frame の中に、矩形を 1 つ描く。
 *
 * 寄せるとその frame がキャンバスの真ん中に来る。印（`.annotation-overlay-frame`）
 * は frame の上に重ねて描いてあるので、寄せ終わって動かなくなった、真ん中を含む
 * 印の中に描けば frame の中に入る。入ったかは保存したシーンで確かめる。
 */
async function drawInsideShownFrame(page: Page): Promise<void> {
  const canvasBox = await page.locator(".excalidraw canvas").first().boundingBox();
  if (!canvasBox) throw new Error("キャンバスが表示されていない");

  // 寄せるのは動きを付けてあるので、印が止まるまで待つ。
  let last: string | null = null;
  await expect
    .poll(async () => {
      const boxes = await page.locator(".annotation-overlay-frame").evaluateAll((els) =>
        els.map((el) => {
          const r = el.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        }),
      );
      const cx = canvasBox.x + canvasBox.width / 2;
      const cy = canvasBox.y + canvasBox.height / 2;
      const shown = boxes.find(
        (b) => b.x < cx && cx < b.x + b.width && b.y < cy && cy < b.y + b.height,
      );
      const key = shown ? JSON.stringify(shown) : null;
      const settled = key !== null && key === last;
      last = key;
      return settled;
    })
    .toBe(true);
  const frame = JSON.parse(last ?? "null") as {
    x: number;
    y: number;
    width: number;
    height: number;
  };

  // 図形ツールはショートカットで選ぶ（`drawRectangle` と同じ）。キャンバスに焦点を
  // 移すために frame の中の何も無いところを押してから選ぶ。
  await page.mouse.click(frame.x + frame.width * 0.2, frame.y + frame.height * 0.8);
  await page.keyboard.press("Escape");
  await page.keyboard.press("r");
  await page.mouse.move(frame.x + frame.width * 0.4, frame.y + frame.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(frame.x + frame.width * 0.6, frame.y + frame.height * 0.6, {
    steps: 10,
  });
  await page.mouse.up();
  await expect(page.getByRole("button", { name: "元に戻す" })).toBeEnabled();
}

test.describe("保存のあとに残す解釈", () => {
  test("描き足した絵の解釈だけを捨て、変えていない絵の解釈は残す", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    // 2 つの絵を絵解く。
    await interpret(annotationCard(page, "ログイン"));
    const login = annotationDetail(page, "ログイン");
    await expect(login.getByLabel(FIRST_TITLE)).toBeVisible();
    await login.getByRole("button", { name: "閉じる" }).click();

    await interpret(annotationCard(page, "セッション管理"));
    const session = annotationDetail(page, "セッション管理");
    await expect(session.getByLabel(FIRST_TITLE)).toBeVisible();

    // 片方の絵にだけ描き足して保存する。文字側の入力（モックの一覧）は変えない。
    await session.getByRole("button", { name: "キャンバスで見る" }).click();
    await expect(session).toBeHidden();
    await drawInsideShownFrame(page);
    const saved = page.waitForRequest(
      (req) => req.method() === "PUT" && new URL(req.url()).pathname.endsWith("/scene"),
    );
    await saveScene(page);
    await saved;

    // 描き足した矩形がセッション管理の frame に入ったこと。入っていなければ、
    // 画像が変わったのは別の絵で、この spec は何も確かめていない。
    expect(mock.saveRequests).toHaveLength(1);
    const elements = (
      JSON.parse(mock.saveRequests[0]?.scene ?? "{}") as {
        elements?: { type: string; frameId?: string | null }[];
      }
    ).elements;
    expect(elements?.filter((el) => el.type === "rectangle")).toEqual([
      expect.objectContaining({ frameId: ANNOTATION_IDS.changed }),
    ]);

    // 描き足した絵の解釈は捨てる。先にこちらを見る。どちらの絵も同じ保存のあとに
    // 1 度に決まるので、捨てたのが見えたら、残す側も決まっている。
    const reopenedSession = await openAnnotationDetail(page, "セッション管理");
    // 結果が無ければ帯の口は「絵解き直す」ではなく「絵解く」に戻る。結果が無いときの
    // 本文は状態で変わる（「変更あり」には「まだ」と言わない）ので、口で見る。
    await expect(
      reopenedSession.getByRole("button", { name: "絵解く", exact: true }),
    ).toBeVisible();
    await reopenedSession.getByRole("button", { name: "閉じる" }).click();

    // 変えていない絵の解釈は残る。絵解き直してもいない。
    const reopenedLogin = await openAnnotationDetail(page, "ログイン");
    await expect(reopenedLogin.getByLabel(FIRST_TITLE)).toBeVisible();
    expect(mock.interpretRequests).toHaveLength(2);
  });

  // 比べる画像は、保存したシーンがキャンバスに残っているあいだに書き出す。保存を
  // 待つあいだに描き足されたら、いまのキャンバスは保存したシーンではないので比べ
  // られない。同じと読まずに全部捨てる。
  //
  // 切れると: 描き足したあとのキャンバスと比べ、描き足していない絵の解釈を残す。
  // 保存したシーンでは変わっていたかもしれない絵でも残しうる。
  test("保存を待つあいだに描き足したら、比べずに全部捨てる", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());
    await interpret(annotationCard(page, "セッション管理"));
    const session = annotationDetail(page, "セッション管理");
    await expect(session.getByLabel(FIRST_TITLE)).toBeVisible();
    await session.getByRole("button", { name: "閉じる" }).click();

    let release = () => {};
    await holdSave(
      page,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const sent = page.waitForRequest(
      (req) => req.method() === "PUT" && new URL(req.url()).pathname.endsWith("/scene"),
    );
    await saveScene(page);
    await sent;
    await drawRectangle(page);
    release();

    const reopened = await openAnnotationDetail(page, "セッション管理");
    await expect(
      reopened.getByRole("button", { name: "絵解く", exact: true }),
    ).toBeVisible();
    await reopened.getByRole("button", { name: "閉じる" }).click();

    // 描き足した矩形はセッション管理の絵の外にある。中にあれば、画像が変わったから
    // 捨てただけかもしれず、この spec は何も確かめていない。
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await saveScene(page);
    await expect.poll(() => mock.saveRequests.length).toBe(2);
    const elements = (
      JSON.parse(mock.saveRequests[1]?.scene ?? "{}") as {
        elements?: { type: string; frameId?: string | null }[];
      }
    ).elements;
    const rectangles = elements?.filter((el) => el.type === "rectangle") ?? [];
    expect(rectangles).toHaveLength(1);
    expect(rectangles[0]?.frameId).not.toBe(ANNOTATION_IDS.changed);
  });
});
