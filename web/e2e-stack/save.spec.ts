import {
  annotationCard,
  drawRectangle,
  importBoardFile,
  saveScene,
  waitForBoard,
} from "../e2e/helpers/board";
import {
  ANNOTATION_NAME,
  IMAGE_DATA_URL,
  brainstormFile,
  expect,
  exportScene,
  newBoard,
  test,
  uniqueWord,
} from "./stack";

/**
 * 保存の往復（ADR 0097）。ブラウザが送る本物のシーンを Go が読み、保存し、開き
 * 直したときに同じものとして返せるか。
 *
 * モックの E2E は保存の本文を記録するだけで、読むのは書いた人の想定したモック。
 * Go のテストは実 SQLite だが、ブラウザが作る本文を通らない。どちらでも、
 * 片方だけ形を変えたら緑のまま壊れる。
 */
test("描いて保存し、描き足してもう一度保存すると、開き直しても画像ごと残る", async ({
  page,
}, testInfo) => {
  const word = uniqueWord(testInfo);
  const name = `保存の往復 ${word}`;

  // 保存の応答を記録する。**2 回目も 200 で通ることを見る。** 応答の版を次の
  // 基準に差し替え損ねると、2 回目が必ず 409 になる（ADR 0020）。
  const saves: number[] = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (
      response.request().method() === "PUT" &&
      /^\/api\/boards\/[^/]+\/scene$/.test(pathname)
    ) {
      saves.push(response.status());
    }
  });

  // キャンバスのフォントを自分の配信元から取れたか（#114）。**外へ出ていないことは
  // `test` の土台が見る**が、それだけでは「1 つも取りに行っていない」でも通る。
  const fonts: number[] = [];
  page.on("response", (response) => {
    if (new URL(response.url()).pathname.startsWith("/excalidraw-assets/fonts/")) {
      fonts.push(response.status());
    }
  });

  await newBoard(page, name);
  const unsaved = page.getByText("未保存", { exact: true });

  await importBoardFile(page, brainstormFile(`${word} 保存`));
  await expect(unsaved).toBeVisible();
  await saveScene(page);
  await expect(unsaved).toBeHidden();

  // 描き足して、もう一度保存する。画像はサーバーがもう持っているので、2 回目は
  // 送らない（ADR 0074）。送らなくても消えないことを、開き直して確かめる。
  await drawRectangle(page);
  await expect(unsaved).toBeVisible();
  await saveScene(page);
  await expect(unsaved).toBeHidden();
  await expect(page.getByText("別のタブか端末で先に保存されました")).toBeHidden();
  expect(saves).toEqual([200, 200]);

  // 開き直す。手元に残っているものではなく、サーバーが返したものを見る。
  await page.reload();
  await waitForBoard(page, name);
  await expect(annotationCard(page, ANNOTATION_NAME)).toContainText("未作成");

  const scene = await exportScene(page);
  const frame = scene.elements.find((element) => element.type === "frame");
  const text = scene.elements.find((element) => element.type === "text");
  const image = scene.elements.find((element) => element.type === "image");

  // 注釈のメタデータは Go 側が `json.RawMessage` で受けて要素ごとに読む。
  // 往復で落ちると、開き直したときに注釈でなくなる。
  expect(frame?.customData?.etoki?.granularity).toBe("epic");
  expect(text?.text).toBe(`${word} 保存`);
  expect(text?.frameId).toBe(frame?.id);
  // 画像は要素と実体に分かれて往復する。**両方を見る。** 要素だけ戻っても
  // 実体が欠けていれば、開いたときに画像が描けない。
  expect(image?.frameId).toBe(frame?.id);
  expect(scene.files?.[image?.fileId ?? ""]?.dataURL).toBe(IMAGE_DATA_URL);
  expect(scene.elements.filter((element) => element.type === "rectangle")).toHaveLength(
    1,
  );

  await expect.poll(() => fonts.length).toBeGreaterThan(0);
  // 開き直したあとはブラウザが手元の写しを確かめに来るので、304 も返りうる。
  // 落とすのは取れなかったときだけ。
  expect(fonts.filter((status) => status >= 400)).toEqual([]);
});

/** 保存の口へのリクエストか。 */
const isSave = (method: string, url: string) =>
  method === "PUT" && /^\/api\/boards\/[^/]+\/scene$/.test(new URL(url).pathname);

/**
 * 大きな画像を 2 枚載せた `.excalidraw` の中身。1 枚は 1 回ぶんの目安
 * （`SAVE_BATCH_CHARS`）に収まるが、2 枚では超える大きさにする。
 *
 * 中身は大きなコメントを入れた SVG。**画像として描けることは見ない。** 見るのは、
 * 分けて送った実体がサーバーにそろうことだけ。Excalidraw は SVG を読み込むときに
 * 整える（`viewBox` を足す）ので、送るものは取り込んだものと同じとは限らない。
 */
function largeImagesFile(): string {
  const ids = ["file-large-a", "file-large-b"];
  const dataURLs: Record<string, string> = {};
  for (const id of ids) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><!--${id}${"x".repeat(2_300_000)}--><rect width="8" height="8" fill="#888"/></svg>`;
    dataURLs[id] = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  }

  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "e2e-stack",
    elements: ids.map((id, index) => ({
      id: `image-${id}`,
      type: "image",
      x: index * 100,
      y: 0,
      width: 80,
      height: 80,
      fileId: id,
      status: "saved",
    })),
    appState: { viewBackgroundColor: "#ffffff" },
    files: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          id,
          mimeType: "image/svg+xml",
          dataURL: dataURLs[id],
          created: 1700000000000,
          lastRetrieved: 1700000000000,
        },
      ]),
    ),
  });
}

// 1 回の要求を載せた先の基盤の上限の内側に収めやすくするため、画面は添える画像を
// 何回かのリクエストに分ける（ADR 0120）。**本物のサーバーが分けた保存を受け、
// 開き直したときに全部の画像を返せるか**を見る。参照しているのにまだ送っていない
// 画像をサーバーが弾くように変わると、1 回目で落ちる。
test("1 回に収まらない画像は分けて送り、開き直すと全部残る", async ({
  page,
}, testInfo) => {
  const name = `分けて保存 ${uniqueWord(testInfo)}`;

  // 保存の各回に添えた画像（ID → 送った dataURL）と、各回の応答。
  const sent: Record<string, string>[] = [];
  const saves: number[] = [];
  page.on("request", (request) => {
    if (!isSave(request.method(), request.url())) return;
    const body = request.postDataJSON() as { files: Record<string, string> };
    sent.push(
      Object.fromEntries(
        Object.entries(body.files).map(([id, data]) => [
          id,
          (JSON.parse(data) as { dataURL: string }).dataURL,
        ]),
      ),
    );
  });
  page.on("response", (response) => {
    if (!isSave(response.request().method(), response.url())) return;
    saves.push(response.status());
  });

  await newBoard(page, name);
  const unsaved = page.getByText("未保存", { exact: true });
  await importBoardFile(page, largeImagesFile());
  await expect(unsaved).toBeVisible();
  await saveScene(page);
  await expect(unsaved).toBeHidden();

  // 押した保存は 1 回で、リクエストは 2 回。画像は 1 枚ずつ。
  expect(sent.map((files) => Object.keys(files))).toEqual([
    ["file-large-a"],
    ["file-large-b"],
  ]);
  expect(saves).toEqual([200, 200]);

  // 開き直す。手元に残っているものではなく、サーバーが返したものを見る。**別々の
  // 回で送った 2 枚が、どちらも送ったとおりに返る**ことを見る。
  await page.reload();
  await waitForBoard(page, name);
  const scene = await exportScene(page);
  for (const [index, id] of ["file-large-a", "file-large-b"].entries()) {
    expect(sent[index]?.[id]).toMatch(/^data:image\/svg\+xml;base64,/);
  }
  expect(scene.files?.["file-large-a"]?.dataURL).toBe(sent[0]?.["file-large-a"]);
  expect(scene.files?.["file-large-b"]?.dataURL).toBe(sent[1]?.["file-large-b"]);
});
