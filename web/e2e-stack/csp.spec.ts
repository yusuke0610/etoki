import { importBoardFile } from "../e2e/helpers/board";
import { expect, newBoard, test, uniqueWord } from "./stack";

/**
 * 取り込んだファイルに入っていた HTML のスクリプトが動かず、フォームも外へ送れない
 * こと（ADR 0144）。
 *
 * Excalidraw は `iframe` の要素が持つ HTML を、そのまま iframe の中に描く。
 * **ここでしか確かめられない。** 止めるのは etoki が画面に付ける CSP で、モックの
 * E2E が相手にする Vite の dev サーバーには付いていない。
 */
test.use({ blockedByCSP: ["form-action", "script-src"] });

test("取り込んだ HTML は描かれるが、スクリプトは動かず、フォームも送れない", async ({
  page,
}, testInfo) => {
  await newBoard(page, `CSP ${uniqueWord(testInfo)}`);

  await importBoardFile(
    page,
    JSON.stringify({
      type: "excalidraw",
      version: 2,
      source: "e2e-stack",
      elements: [
        {
          id: "iframe-stack",
          type: "iframe",
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          customData: {
            generationData: {
              status: "done",
              html: `<p id="before">前</p>
                <script>document.getElementById("before").textContent = "動いた";</script>
                <p id="after">後</p>
                <form action="https://example.invalid/collect"><button>送る</button></form>`,
            },
          },
        },
      ],
      appState: {},
      files: {},
    }),
  );

  const frame = page.frameLocator("iframe.excalidraw__embeddable");
  // スクリプトより後ろが出ていれば、スクリプトは走り終えたか、止められたか。
  await expect(frame.locator("#after")).toHaveText("後");
  await expect(frame.locator("#before")).toHaveText("前");

  // キャンバスが上に重なっているので、座標では押せない。要素を直に押す。
  // 送れてしまえば、配信元の外へ出た通信として `test` の土台が落とす。
  const refused = page.waitForEvent("console", (message) =>
    message.text().includes("form-action"),
  );
  await frame.getByRole("button", { name: "送る" }).dispatchEvent("click");
  await refused;
});
