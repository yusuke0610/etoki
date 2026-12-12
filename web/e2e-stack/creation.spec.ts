import type { Page } from "@playwright/test";

import {
  annotationCard,
  annotationDetail,
  importBoardFile,
  interpret,
  saveScene,
  waitForBoard,
} from "../e2e/helpers/board";
import {
  ANNOTATION_NAME,
  brainstormFile,
  expect,
  fakeItems,
  newBoard,
  test,
  uniqueWord,
  type FakeItem,
} from "./stack";

/**
 * 作成 → 変更あり → 更新（ADR 0097、ADR 0026）。
 *
 * **モックでは状態が動かない流れ。** モックの E2E は作成後に注釈の状態を書き換え
 * ないので、作ったあとに「作成済み」になり、直して保存すると「変更あり」になり、
 * 絵解き直すと前に作ったものの書き換えになる、という並びを画面で通したことが
 * 無かった（#139）。ここではサーバーが記録した run とハッシュから状態が決まり、
 * 偽の GitHub に実際に書かれたもので結果を見る。
 */
test("作って、文字を直して保存すると変更ありになり、絵解き直すと同じ draft issue を書き換える", async ({
  page,
  request,
}, testInfo) => {
  const word = uniqueWord(testInfo);
  await newBoard(page, `作成と更新 ${word}`);

  await importBoardFile(page, brainstormFile(`${word} 前`));
  await saveScene(page);
  await expect(page.getByText("未保存", { exact: true })).toBeHidden();

  const card = annotationCard(page, ANNOTATION_NAME);
  const detail = annotationDetail(page, ANNOTATION_NAME);
  await expect(card).toContainText("未作成");

  // 1 回目: 絵解いて作る。
  await interpret(card);
  await detail.getByRole("button", { name: "GitHub に作成する" }).click();
  await expect(detail.locator(".creation-result")).toContainText("3 件を作成しました");
  await expect(card).toContainText("作成済み");
  await expect(detail.locator(".draft-item .badge")).toHaveText([
    "作成した",
    "作成した",
    "作成した",
  ]);

  const created = await fakeItems(request, word);
  // 偽の LLM は epic 1 件とその子の issue 2 件を返す（`internal/fakeupstream/llm.go`）。
  expect(created.map((item) => item.kind)).toEqual(["epic", "issue", "issue"]);
  const epic = created[0] as FakeItem;
  // 偽の LLM は epic にも issue にも囲みの文字をタイトルに入れる。
  for (const item of created) {
    expect(item.title).toContain(`${word} 前`);
  }
  expect(epic.parent).toBe("");
  // 親は epic のタイトルで指す（ADR 0006）。
  expect(created.slice(1).map((item) => item.parent)).toEqual([epic.title, epic.title]);
  expect(created.map((item) => item.updates)).toEqual([0, 0, 0]);

  // 詳細はキャンバスを覆うので、閉じてから文字を直す。
  await detail.getByRole("button", { name: "閉じる" }).click();
  await editAnnotationText(page, `${word} 後`);
  await saveScene(page);
  await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  await expect(card).toContainText("変更あり");

  // 2 回目: 絵解き直すと、前に作ったものが更新の候補として出る（ADR 0026）。
  await interpret(card);
  await expect(detail.getByText("更新", { exact: true })).toHaveCount(3);
  // 書き換える前に GitHub のいまの内容を読んで、etoki が書いたものと比べる
  // （ADR 0125）。直していないので止まらない。偽の GitHub が返す本文と控えが
  // 本物どうしで食い違うと、ここで 409 になる。
  await detail.getByRole("button", { name: "GitHub で更新する" }).click();
  await expect(detail.locator(".creation-result")).toContainText("3 件を更新しました");
  await expect(card).toContainText("作成済み");
  // 下書きの印は、サーバーが返した action で決まる（#513）。モックは action を
  // 手で書くので、本物の応答で作ったか書き換えたかが分かれることはここでしか
  // 見られない（1 回目は上で「作成した」を見ている）。
  await expect(detail.locator(".draft-item .badge")).toHaveText([
    "更新した",
    "更新した",
    "更新した",
  ]);

  // **増えずに、同じ 3 件が書き換わっている。** 新しく作ると、消せない draft issue
  // が重複する（ADR 0009）。
  const updated = await fakeItems(request, word);
  expect(updated.map((item) => item.id)).toEqual(created.map((item) => item.id));
  expect(updated.map((item) => item.updates)).toEqual([1, 1, 1]);
  const newEpic = updated[0] as FakeItem;
  // **issue のタイトルも見る。** `updates` は書き込みの回数なので、古いタイトルを
  // 送り直しても増える。epic だけを見ると、子の書き換え漏れが通る。
  for (const item of updated) {
    expect(item.title).toContain(`${word} 後`);
    expect(item.title).not.toContain(`${word} 前`);
  }
  // 子の Parent も新しい epic のタイトルへ張り直される。
  expect(updated.slice(1).map((item) => item.parent)).toEqual([
    newEpic.title,
    newEpic.title,
  ]);
});

/**
 * 2 つのタブで同じ注釈を絵解き、両方で作る（ADR 0122、#506）。
 *
 * 同じ下書きからの押し直しは、作成の応答を受けた画面が塞いでいる（ADR 0052）。
 * **応答を受けなかったタブは塞がれない。** 作成してもシーンは変わらないので、
 * ハッシュの照合（ADR 0010）も通る。ここで見るのは、解釈が持ち帰った前提の run を
 * 画面が送り返し、サーバーがいまの最新と比べて止めること。どちらかがずれると、
 * 後のタブが同じ 3 件をもう一度作り、消せない draft issue が重複する。
 */
test("2 つのタブで絵解いて両方で作ると、後から作った側は作らずに止まる", async ({
  page,
  context,
  request,
}, testInfo) => {
  const word = uniqueWord(testInfo);
  const name = `二重作成 ${word}`;
  await newBoard(page, name);
  await importBoardFile(page, brainstormFile(word));
  await saveScene(page);
  await expect(page.getByText("未保存", { exact: true })).toBeHidden();

  // 保存したあとに、もう 1 つのタブで同じボードを開く（ADR 0059）。
  const other = await context.newPage();
  await other.goto(page.url());
  await waitForBoard(other, name);

  // 両方で、作る前に絵解く。
  const card = annotationCard(page, ANNOTATION_NAME);
  const detail = annotationDetail(page, ANNOTATION_NAME);
  const otherCard = annotationCard(other, ANNOTATION_NAME);
  const otherDetail = annotationDetail(other, ANNOTATION_NAME);
  await interpret(card);
  await interpret(otherCard);
  await expect(
    otherDetail.getByRole("button", { name: "GitHub に作成する" }),
  ).toBeEnabled();

  // 先のタブで作る。
  await detail.getByRole("button", { name: "GitHub に作成する" }).click();
  await expect(detail.locator(".creation-result")).toContainText("3 件を作成しました");

  // 後のタブは先の作成を知らない。押せるが、作らずに止まる。
  await otherDetail.getByRole("button", { name: "GitHub に作成する" }).click();
  await expect(
    otherDetail.getByText(/別のタブか端末、または応答の届かなかった作成/),
  ).toBeVisible();
  // 取り直したので、後のタブのカードも作成済みになる。
  await expect(otherCard).toContainText("作成済み");

  // **偽の GitHub には 3 件だけ。** 画面の文だけでは、作ったうえで失敗を出す実装
  // でも通る。
  const items = await fakeItems(request, word);
  expect(items).toHaveLength(3);
  expect(items.map((item) => item.updates)).toEqual([0, 0, 0]);
});

/**
 * 注釈の frame の中の文字を書き換える。
 *
 * 取り込んだ文字は frame の中央を横切っている（`brainstormFile`）。印
 * （`.annotation-overlay-frame`）は frame に重ねてあるので、その中央を
 * ダブルクリックすると文字の編集に入る。
 */
async function editAnnotationText(page: Page, text: string): Promise<void> {
  const box = await page.locator(".annotation-overlay-frame").first().boundingBox();
  if (!box) throw new Error("注釈の印が表示されていない");
  await page.mouse.dblclick(box.x + box.width / 2, box.y + box.height / 2);
  const editor = page.locator("textarea.excalidraw-wysiwyg");
  await expect(editor).toBeVisible();
  await editor.fill(text);
  await page.keyboard.press("Escape");
  await expect(editor).toBeHidden();
}
