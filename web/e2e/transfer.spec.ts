import { readFile } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

import type { AnnotationStatus } from "../src/api/types";
import { holdCreate, installApi, type ApiMock } from "./helpers/api";
import {
  annotationCard,
  annotationDetail,
  chooseFromMenu,
  chooseTarget,
  drawRectangle,
  importBoardFile,
  interpret,
  openBoard,
  openBoardWithMock,
  saveScene,
  waitForBoard,
} from "./helpers/board";
import {
  ANNOTATION_IDS,
  BOARD_ID,
  BOARD_NAME,
  annotations,
  baseMock,
} from "./helpers/fixtures";

/**
 * ボードの持ち出しと取り込み（#42、ADR 0045）。
 *
 * **ここでしか確かめられない。** 書き出しはブラウザのダウンロードを、取り込みは
 * `loadFromBlob` の実物と Excalidraw への差し込みを通る。どちらも jsdom では
 * 動かないので、vitest（`src/excalidraw/transfer.test.ts`）が見ているのは
 * ファイル名の作り方と、返ってきたものの詰め替えまで。
 */

/** 貼ってある画像の ID。要素と `files` の対応が保たれることを見るのに使う。 */
const IMAGE_FILE_ID = "file-imported";

/** 1x1 の透明な PNG。中身は問わないので、往復で同じものが戻ることだけを見る。 */
const IMAGE_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/** 同じ PNG の別表現。画像としては読めるが、dataURL の衝突判定では別データ。 */
const EXISTING_IMAGE_DATA_URL = IMAGE_DATA_URL.replace(/=+$/, "");

/** 取り込ませる `.excalidraw` の中身。背景色は往復で戻ることを見るために変える。 */
function importedFile(
  viewBackgroundColor = "#ffffff",
  imageDataURL = IMAGE_DATA_URL,
  annotationId = "frame-imported",
): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "e2e",
    // **既定のボードとは別の frame ID にしてある。** 置き換わったことは、
    // 元の注釈がキャンバスから消えることでしか確かめられない。
    // 足りないフィールドはライブラリの復元が埋める。
    elements: [
      {
        id: annotationId,
        type: "frame",
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        name: "取り込んだ範囲",
        customData: { etoki: { granularity: "epic" } },
      },
      // **貼った画像も入れておく。** 画像は要素と `files` に分かれて載るので、
      // `addFiles` を呼ばない実装でも要素だけの検査は素通りする。
      {
        id: "image-imported",
        type: "image",
        x: 20,
        y: 20,
        width: 40,
        height: 40,
        fileId: IMAGE_FILE_ID,
        frameId: annotationId,
        status: "saved",
      },
    ],
    appState: { viewBackgroundColor },
    files: {
      [IMAGE_FILE_ID]: {
        id: IMAGE_FILE_ID,
        mimeType: "image/png",
        dataURL: imageDataURL,
        created: 1700000000000,
        lastRetrieved: 1700000000000,
      },
    },
  });
}

/** 同じ id / version のまま位置だけが違う取り込みを作る。 */
function rectangleFile(x: number): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "e2e",
    elements: [
      {
        id: "rectangle-imported",
        type: "rectangle",
        x,
        y: 20,
        width: 100,
        height: 80,
        angle: 0,
        strokeColor: "#1e1e1e",
        backgroundColor: "transparent",
        fillStyle: "solid",
        strokeWidth: 1,
        strokeStyle: "solid",
        roughness: 1,
        opacity: 100,
        groupIds: [],
        frameId: null,
        roundness: null,
        seed: 1,
        version: 1,
        versionNonce: 1,
        isDeleted: false,
        boundElements: null,
        updated: 1,
        link: null,
        locked: false,
        index: null,
      },
    ],
    appState: { viewBackgroundColor: "#ffffff" },
    files: {},
  });
}

/**
 * `.excalidraw` の中身を、サーバーが持つ形（画像を抜いたシーンと画像）に分ける。
 *
 * 実物は画像をシーンとは別に持つ（ADR 0074）。モックのシーンに画像を入れたまま
 * 開くと、開く口から画像を受け取れないフロントでも緑になる。
 */
function storedForm(content: string): { scene: string; files: Record<string, string> } {
  const { files, ...scene } = JSON.parse(content) as {
    files?: Record<string, unknown>;
  };
  return {
    scene: JSON.stringify(scene),
    files: Object.fromEntries(
      Object.entries(files ?? {}).map(([id, file]) => [id, JSON.stringify(file)]),
    ),
  };
}

/**
 * 注釈がどれも未作成のボード。
 *
 * **作成済みの絵があると、未保存でなくても取り込む前に訊く**（#508）。Playwright は
 * 確認を自動で断るので、確認そのものを見ない spec はここから始める。既定のボード
 * （`baseMock`）には作成済みと変更ありの絵がある。
 */
function uncreatedMock(): ApiMock {
  const mock = baseMock();
  mock.annotations[BOARD_ID] = annotations().map(
    ({ id, name, granularity, kind, interpretationInput }): AnnotationStatus => ({
      id,
      name,
      granularity,
      interpretationInput,
      kind,
      state: "uncreated",
    }),
  );
  return mock;
}

/** キャンバスに重なっている注釈の枠（ADR 0036）。取り込みで入れ替わる。 */
function annotationFrames(page: Page) {
  return page.locator(".annotation-overlay-frame");
}

test.describe("書き出し", () => {
  test("ボード名のファイルに、注釈つきのシーンが出る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);

    // どのボードのものか読める名前で出る。
    expect(download.suggestedFilename()).toBe(`${BOARD_NAME}.excalidraw`);

    const path = await download.path();
    const scene = JSON.parse(await readFile(path, "utf-8")) as {
      type: string;
      elements: { id: string; customData?: { etoki?: unknown } }[];
    };

    // Excalidraw 本体で開ける形であること。
    expect(scene.type).toBe("excalidraw");

    // **注釈の指定は customData に載ったまま出る。** ここが落ちると、書き出した
    // ファイルを取り込み直しても注釈が注釈でなくなる。
    const annotated = scene.elements.filter((el) => el.customData?.etoki !== undefined);
    expect(annotated.map((el) => el.id)).toEqual([
      "frame-uncreated",
      "frame-created",
      "frame-changed",
    ]);
  });

  // **保存済みシーンではなくキャンバスから出す**（ADR 0045）。保存済みから
  // 出すと、未保存の描き足しが黙って落ちる。
  test("未保存の描き足しも出る", async ({ page }) => {
    const mock = await openBoardWithMock(page, baseMock());

    const savedScene = mock.details[BOARD_ID]?.scene ?? "{}";
    const saved = (JSON.parse(savedScene) as { elements: [] }).elements.length;

    await drawRectangle(page);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);

    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      elements: unknown[];
    };
    expect(scene.elements.length).toBe(saved + 1);

    // 書き出しは保存ではない。サーバーの持ちものも未保存の表示も変わらない。
    expect(mock.details[BOARD_ID]?.scene).toBe(savedScene);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  });
});

test.describe("取り込み", () => {
  test("作成中は、隠した入力へ直接ファイルを渡しても取り込まない", async ({ page }) => {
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

    // 表のボタンだけでなく処理の入口でも排他する。隠した input はテストや
    // ブラウザの API から直接変更できるので、ボタンの disabled だけでは足りない。
    await importBoardFile(page, importedFile());
    await expect(annotationFrames(page)).toHaveCount(3);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    release();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
  });

  // **載せるだけで、確定させるのは人間の保存操作だけ**（ADR 0045、中核思想 3）。
  test("キャンバスが置き換わり、未保存になる（サーバーには送らない）", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, uncreatedMock());

    const before = mock.details[BOARD_ID]?.updatedAt;
    const size = await page.locator(".badge-size").innerText();
    await expect(annotationFrames(page)).toHaveCount(3);

    await importBoardFile(page, importedFile());

    // 取り込んだ注釈 1 つに入れ替わる。
    await expect(annotationFrames(page)).toHaveCount(1);
    await expect(annotationFrames(page)).toContainText("絵 epic");

    // 状態は保存済みシーンが基準なので、元の 3 つは一覧に残ったまま「キャンバスに
    // ありません」になる（ADR 0022）。**取り込みでサーバーは変わらない**ことが、
    // ここに出る。
    await expect(page.getByText("このフレームはキャンバスにありません。")).toHaveCount(3);

    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    expect(mock.details[BOARD_ID]?.updatedAt).toBe(before);

    // 保存に送る大きさも数え直す。**据え置くと、上限に当たるファイルを
    // 取り込んでも押す前には分からない**（ADR 0038 の見せ方が効かなくなる）。
    await expect(page.locator(".badge-size")).not.toHaveText(size);
  });

  // 取り込みは確認を経た置き換えだが、戻せるほうが失うものが少ない（#144）。
  // 戻せないと、別のファイルを選び間違えただけで元の注釈に戻る道が無い。
  test("取り込んだあと元に戻すと、元のキャンバスに戻る", async ({ page }) => {
    await installApi(page, uncreatedMock());
    await page.goto("/");
    await openBoard(page, BOARD_NAME);
    await expect(annotationFrames(page)).toHaveCount(3);

    await importBoardFile(page, importedFile());
    await expect(annotationFrames(page)).toHaveCount(1);

    await page.getByRole("button", { name: "元に戻す" }).click();
    await expect(annotationFrames(page)).toHaveCount(3);
    // 「未保存」は消えなくてよい。戻した要素は Excalidraw が version を上げて
    // 書き戻すので、中身が同じでも未保存の署名（dirty.ts）は変わる。保存すべき
    // でないものを保存させる向きの食い違いで、描いたものを失う向きではない。

    // **取り込んだ画像は戻しても file store に残る**（addFiles は履歴に積まれない）。
    // 残ったものが保存に紛れ込まないことを、書き出しで見る。書き出しは保存と同じ
    // 直列化（`sceneJSON`）を通る。
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);
    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      elements: { id: string; isDeleted?: boolean }[];
      files?: Record<string, unknown>;
    };
    const live = scene.elements.filter((el) => !el.isDeleted).map((el) => el.id);
    expect(live).not.toContain("image-imported");
    expect(Object.keys(scene.files ?? {})).not.toContain(IMAGE_FILE_ID);
  });

  test("同じ id と version の要素でも位置が違えば未保存になる", async ({ page }) => {
    const mock = uncreatedMock();
    const detail = mock.details[BOARD_ID];
    if (detail === undefined) throw new Error("テスト用のボードが無い");
    mock.details[BOARD_ID] = { ...detail, scene: rectangleFile(20) };
    await openBoardWithMock(page, mock);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    await importBoardFile(page, rectangleFile(120));

    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
  });

  // **持ち出して戻せることが #42 の要点。** 片道ずつ通っていても、往復で
  // 変わってしまうものがあれば持ち出す意味が薄い。背景色は `appState` に
  // あって要素には無いので、ここを落としても要素の検査は素通りする。
  test("取り込んで書き出すと、要素も背景色も戻る", async ({ page }) => {
    await openBoardWithMock(page, uncreatedMock());

    await importBoardFile(page, importedFile("#ffeb3b"));
    await expect(annotationFrames(page)).toHaveCount(1);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);

    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      elements: {
        id: string;
        fileId?: string;
        frameId?: string | null;
        customData?: { etoki?: { granularity?: string } };
      }[];
      appState: { viewBackgroundColor?: string };
      files?: Record<string, { dataURL?: string }>;
    };

    expect(scene.appState.viewBackgroundColor).toBe("#ffeb3b");
    const annotation = scene.elements.find((el) => el.customData?.etoki !== undefined);
    const image = scene.elements.find((el) => el.fileId !== undefined);
    expect(annotation?.id).not.toBe("frame-imported");
    expect(image?.id).toBe("image-imported");
    expect(image?.frameId).toBe(annotation?.id);
    // 注釈の指定も同じまま。ここが落ちると、往復するたびに注釈が外れる。
    expect(scene.elements[0]?.customData?.etoki?.granularity).toBe("epic");

    // **画像は要素と `files` の両方が揃って初めて戻る。** `addFiles` を落とすと
    // 要素だけが残り、開いたときに空白の四角になる。
    expect(scene.elements[1]?.fileId).toBe(IMAGE_FILE_ID);
    expect(scene.files?.[IMAGE_FILE_ID]?.dataURL).toBe(IMAGE_DATA_URL);
  });

  test("同じ fileId に別の画像があっても、取り込んだ画像を優先する", async ({ page }) => {
    const mock = uncreatedMock();
    const detail = mock.details[BOARD_ID];
    if (detail === undefined) throw new Error("テスト用のボードが無い");
    const stored = storedForm(importedFile("#ffffff", EXISTING_IMAGE_DATA_URL));
    mock.details[BOARD_ID] = { ...detail, scene: stored.scene };
    mock.files[BOARD_ID] = stored.files;
    await openBoardWithMock(page, mock);

    await importBoardFile(page, importedFile());
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);
    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      elements: { type: string; fileId?: string }[];
      files?: Record<string, { dataURL?: string }>;
    };
    const fileId = scene.elements.find((element) => element.type === "image")?.fileId;

    expect(fileId).not.toBe(IMAGE_FILE_ID);
    expect(scene.files?.[fileId ?? ""]?.dataURL).toBe(IMAGE_DATA_URL);
  });

  test("同じボードで作成済みの注釈 ID を取り込んでも新しい注釈として保存する", async ({
    page,
  }) => {
    const mock = await openBoardWithMock(page, baseMock());
    // 状態が届いてから取り込む。届く前は作成済みを知らないので訊かない（#508 で
    // 残した制約）。
    await expect(annotationCard(page, "パスワード再設定")).toContainText("作成済み");

    // **未作成から始まることを、押す前に言う**（#508）。言わないと、作り直して
    // 消せない draft issue が重複する（ADR 0009）。
    const dialog = page.waitForEvent("dialog");
    await importBoardFile(
      page,
      importedFile("#ffffff", IMAGE_DATA_URL, ANNOTATION_IDS.created),
    );
    const asked = await dialog;
    expect(asked.message()).toContain("取り込んだ絵は同じ囲みでも未作成から始まり、");
    await asked.accept();
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await saveScene(page);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    const saved = JSON.parse(mock.details[BOARD_ID]?.scene ?? "{}") as {
      elements: {
        id: string;
        type: string;
        frameId?: string | null;
        customData?: { etoki?: unknown };
      }[];
    };
    const annotation = saved.elements.find((element) => element.customData?.etoki);
    const image = saved.elements.find((element) => element.type === "image");

    // board_id は同じなので、ID まで保つと ListStates が既存の sync_runs と
    // sync_items をこの注釈へ誤結合する。参照も一緒に移して範囲は壊さない。
    expect(annotation?.id).not.toBe(ANNOTATION_IDS.created);
    expect(image?.frameId).toBe(annotation?.id);
  });

  // 未保存の内容を黙って捨てない（ADR 0021 と同じ形）。
  test("未保存のときは確認を出し、断れば取り込まない", async ({ page }) => {
    await openBoardWithMock(page, uncreatedMock());
    await drawRectangle(page);

    // **待ってから読む。** `setInputFiles` はファイルを差し込むだけで、取り込み
    // の完了は待たない。待たずに読むと、確認が出る前の値を見て通る。
    const dialog = page.waitForEvent("dialog");
    await importBoardFile(page, importedFile());

    // 作成済みの絵が無いので、重複のことは言わない。
    const asked = await dialog;
    expect(asked.message()).toBe(
      "取り込むと、いまキャンバスにある内容は置き換わります。未保存の変更は失われます。",
    );
    await asked.dismiss();

    // 断ったので元のまま。
    await expect(annotationFrames(page)).toHaveCount(3);
  });

  // 取り込んだ絵は ID を振り直すので未作成から始まる（ADR 0045）。未保存でなくても、
  // 作成済みの印が外れることは失うものになる（#508）。
  test("作成済みの絵があれば、未保存でなくても確認を出し、断れば取り込まない", async ({
    page,
  }) => {
    await openBoardWithMock(page, baseMock());
    await expect(annotationCard(page, "パスワード再設定")).toContainText("作成済み");
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();

    const dialog = page.waitForEvent("dialog");
    await importBoardFile(page, importedFile());

    // **打ち手を言う句を全部見る。** 既定のボードには作成済みと変更ありが 1 件ずつ
    // ある。
    const asked = await dialog;
    const message = asked.message();
    expect(message).toContain("取り込むと、いまキャンバスにある内容は置き換わります。");
    expect(message).toContain("このボードには draft issue を作成した絵が 2 件あります。");
    expect(message).toContain("取り込んだ絵は同じ囲みでも未作成から始まり、");
    expect(message).toContain("作成し直すと GitHub の draft issue が重複します。");
    // 未保存ではないので、失われるとは言わない。
    expect(message).not.toContain("未保存の変更は失われます。");
    await asked.dismiss();

    // 断ったので元のまま。
    await expect(annotationFrames(page)).toHaveCount(3);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  test("未保存でも、承諾すれば取り込む", async ({ page }) => {
    await openBoardWithMock(page, uncreatedMock());
    await drawRectangle(page);

    page.once("dialog", (dialog) => void dialog.accept());
    await importBoardFile(page, importedFile());

    await expect(annotationFrames(page)).toHaveCount(1);
  });

  // 未保存でなく作成済みの絵も無ければ、失うものが無いので訊かない。訊くと、
  // 開いた直後の取り込みが毎回 1 手増える。
  test("未保存でなく作成済みの絵も無ければ確認しない", async ({ page }) => {
    await openBoardWithMock(page, uncreatedMock());
    // 状態が届いてから取り込む。届く前だと、数える前に通って素通りする。
    await expect(annotationCard(page, "パスワード再設定")).toContainText("未作成");

    let asked = false;
    page.on("dialog", (dialog) => {
      asked = true;
      void dialog.dismiss();
    });

    await importBoardFile(page, importedFile());

    await expect(annotationFrames(page)).toHaveCount(1);
    expect(asked).toBe(false);
  });

  // 読めないものをキャンバスに渡すと、そのボードが開けなくなる（#42）。
  test("読めないファイルは断り、キャンバスを変えない", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    await importBoardFile(page, "これは Excalidraw のシーンではない");

    await expect(page.getByRole("alert")).toContainText(
      "Excalidraw のシーンとして読めませんでした",
    );
    await expect(page.getByRole("alert")).toContainText(
      "別の .excalidraw ファイルを選んでください",
    );
    await expect(annotationFrames(page)).toHaveCount(3);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  });

  // 読み込みの入口を 1 つに保つ（ADR 0045）。**ライブラリのメニューに残っている
  // と、同じ画面に意味の違う「保存」が 2 つ並ぶ。**
  test("ライブラリのメニューに開く・名前を付けて保存が無い", async ({ page }) => {
    await openBoardWithMock(page, baseMock());

    // ハンバーガーは `.dropdown-menu-button` を名乗る 2 つのうちの 1 つ
    // （もう 1 つはツールバーの「その他のツール」）。取り違えると、閉じたか
    // どうかを見ずに通る。
    await page.locator('[data-testid="main-menu-trigger"]').click();
    const menu = page.locator(".excalidraw .dropdown-menu");
    await expect(menu).toBeVisible();

    await expect(menu.getByText("開く", { exact: true })).toHaveCount(0);
    // `.excalidraw` の書き出し。日本語の表示が「名前を付けて保存...」で、下の
    // 画像のエクスポートと紛らわしいが別の口。
    await expect(menu.getByText("名前を付けて保存...")).toHaveCount(0);
    // 画像のエクスポートは閉じない。答えている問いが違う。
    await expect(menu.getByText("画像のエクスポート...")).toHaveCount(1);
  });
});

/**
 * 貼った画像はシーンとは別に保存する（#102、ADR 0074）。
 *
 * **送った本文を見るのはここだけ。** どの画像を送ったか、送り直していないかは
 * リクエストボディにしか現れない。キャンバスに画像を入れる手段として取り込みを
 * 使うので、このファイルに置く。
 */
test.describe("貼った画像の保存", () => {
  /** 保存して、未保存が消えるまで待つ。 */
  async function save(page: Page): Promise<void> {
    await saveScene(page);
    await expect(page.getByText("未保存", { exact: true })).toBeHidden();
  }

  test("最初の保存で 1 度だけ送り、開き直すとキャンバスに戻る", async ({ page }) => {
    const mock = await openBoardWithMock(page, uncreatedMock());

    await importBoardFile(page, importedFile());
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await save(page);

    // 1 回目は画像を送る。シーンには実体を入れない（入れるとサーバーが 400）。
    const first = mock.saveRequests[0];
    const sent = JSON.parse(first?.files?.[IMAGE_FILE_ID] ?? "{}") as {
      dataURL?: string;
    };
    expect(sent.dataURL).toBe(IMAGE_DATA_URL);
    expect((JSON.parse(first?.scene ?? "{}") as { files?: unknown }).files).toEqual({});

    // **これが分けた意味そのもの。** 描き足しただけの保存では画像を送らない。
    await drawRectangle(page);
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    await save(page);
    expect(mock.saveRequests).toHaveLength(2);
    expect(mock.saveRequests[1]?.files).toEqual({});

    // 開き直すと、開く口が返した画像がキャンバスに戻る。書き出しに載ることで
    // 見る（キャンバスの中の画像は DOM に出ない）。
    await page.reload();
    await waitForBoard(page, BOARD_NAME);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);
    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      files?: Record<string, { dataURL?: string }>;
    };
    expect(scene.files?.[IMAGE_FILE_ID]?.dataURL).toBe(IMAGE_DATA_URL);
  });

  // 作成先の選択画面から戻るとキャンバスを作り直す。設定の応答は画像を運ばない
  // ので、開いてから貼って保存した画像は、画像ごと開き直さないと欠ける。開いた
  // 時点の画像を持ち越す実装でもここで落ちる（開いた時点には無かった画像）。
  test("作成先を選び直してキャンバスが作り直されても、画像が残る", async ({ page }) => {
    await openBoardWithMock(page, uncreatedMock());

    await importBoardFile(page, importedFile());
    await save(page);

    await chooseFromMenu(page, "作成先を変更");
    await chooseTarget(page, "acme/web", "#4 技術的負債");
    await waitForBoard(page, BOARD_NAME);

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      chooseFromMenu(page, "書き出し"),
    ]);
    const scene = JSON.parse(await readFile(await download.path(), "utf-8")) as {
      files?: Record<string, { dataURL?: string }>;
    };
    expect(scene.files?.[IMAGE_FILE_ID]?.dataURL).toBe(IMAGE_DATA_URL);
  });

  // 保存に失敗したら、サーバーが持っている画像の把握を進めない。進めると、
  // 届かなかった画像を以後の保存で送らなくなり、開き直したときに欠ける。
  test("保存に失敗したら、次の保存で画像を送り直す", async ({ page }) => {
    const mock = await openBoardWithMock(page, uncreatedMock());

    await importBoardFile(page, importedFile());
    mock.saveSceneError = {
      status: 413,
      body: { code: "scene_too_large", error: "pasted images are too large" },
    };
    await saveScene(page);
    // 断られたことは通知で分かる。応答のあとにしか出ないので、ここで待てば
    // リクエストはもう積まれている。
    await expect(page.getByRole("alert")).toContainText("保存できませんでした");
    await expect(page.getByText("未保存", { exact: true })).toBeVisible();
    expect(mock.saveRequests).toHaveLength(1);
    expect(Object.keys(mock.saveRequests[0]?.files ?? {})).toEqual([IMAGE_FILE_ID]);

    delete mock.saveSceneError;
    await save(page);

    expect(mock.saveRequests).toHaveLength(2);
    expect(Object.keys(mock.saveRequests[1]?.files ?? {})).toEqual([IMAGE_FILE_ID]);
    expect(Object.keys(mock.files[BOARD_ID] ?? {})).toEqual([IMAGE_FILE_ID]);
  });
});
