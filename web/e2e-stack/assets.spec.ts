import { expect, newBoard, test, uniqueWord } from "./stack";

/**
 * 画面の資産の配り方（#618）。
 *
 * 縮めた写しを置くのは web のビルド（`web/build/precompress.ts`）で、選んで返すのは
 * Go（`internal/httpapi/webui.go`）。**置き場所か名前が片方だけ変わっても、縮まずに
 * 配られるだけで画面は動く。** 単体テストはどちらも緑のまま。
 */
test("JS と CSS は縮めて配り、長くキャッシュさせる", async ({ page }, testInfo) => {
  const assets: { path: string; headers: Record<string, string> }[] = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (/^\/assets\/index-.*\.(js|css)$/.test(pathname)) {
      assets.push({ path: pathname, headers: response.headers() });
    }
  });

  // 縮めたものをブラウザが戻せて、画面が動くところまで見る。
  await newBoard(page, `資産の配り方 ${uniqueWord(testInfo)}`);

  expect(assets.some((a) => a.path.endsWith(".js"))).toBe(true);
  expect(assets.some((a) => a.path.endsWith(".css"))).toBe(true);
  for (const { path, headers } of assets) {
    expect(headers["content-encoding"], path).toBe("gzip");
    expect(headers["cache-control"], path).toBe("public, max-age=31536000, immutable");
  }
});
