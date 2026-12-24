import {
  annotationCard,
  annotationDetail,
  importBoardFile,
  interpret,
  openAnnotationDetail,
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
} from "./stack";

/**
 * 絵解いたあとに再読込しても、結果が残って作成まで進める（ADR 0148、#611）。
 *
 * **本物どうしでしか起きない食い違いを見る。** 読んだ画像の要約はサーバーが、
 * いまの画像の要約は画面が計算する。貼った画像と配った書体の入った絵を、読み込み
 * 直して書き出しても同じ要約になることは、モックでは確かめられない。使えない結果
 * （`outdated`）かどうかも、サーバーが保存済みのシーンと run から決める。
 */
test("絵解いたあとに再読込しても結果が残り、作成できる。作成した結果は戻らない", async ({
  page,
  request,
}, testInfo) => {
  const word = uniqueWord(testInfo);
  const name = `開き直し ${word}`;
  await newBoard(page, name);
  await importBoardFile(page, brainstormFile(word));
  await saveScene(page);
  await expect(page.getByText("未保存", { exact: true })).toBeHidden();

  const card = annotationCard(page, ANNOTATION_NAME);
  await interpret(card);
  const create = annotationDetail(page, ANNOTATION_NAME).getByRole("button", {
    name: "GitHub に作成する",
  });
  await expect(create).toBeVisible();

  await page.reload();
  await waitForBoard(page, name);
  await expect(card).toContainText("絵解いた結果があります。");
  let detail = await openAnnotationDetail(page, ANNOTATION_NAME);
  await expect(create).toBeEnabled();
  await expect(detail.getByText(/いまの絵と違うかもしれません/)).toHaveCount(0);

  await create.click();
  await expect(detail.locator(".creation-result")).toContainText("3 件を作成しました");
  expect(await fakeItems(request, word)).toHaveLength(3);

  // 作成した結果を戻すと、押せるように見えて必ず 409 になる（ADR 0122）。
  const listed = page.waitForResponse((r) =>
    new URL(r.url()).pathname.endsWith("/interpretation-jobs"),
  );
  await page.reload();
  expect(await (await listed).json()).toEqual([]);
  detail = await openAnnotationDetail(page, ANNOTATION_NAME);
  await expect(detail.getByRole("button", { name: "絵解く", exact: true })).toBeVisible();
});
