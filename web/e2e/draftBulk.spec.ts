import { expect, test, type Page } from "@playwright/test";

import type { Interpretation } from "../src/api/types";
import {
  annotationCard,
  annotationDetail,
  interpret,
  openBoardWithMock,
} from "./helpers/board";
import { baseMock, createdRun, interpretation } from "./helpers/fixtures";

/**
 * 件数の多い下書きを、畳んで見渡し、まとめて選ぶ・外す（#614、ADR 0024 の追記）。
 *
 * どの項目を畳まずに残すか・何をまとめて選ぶかは `interpretationDraft.test.ts` が
 * 見る。ここで見るのは、見渡せる高さになることと、送るものが画面と合うこと。
 */

/** epic 3 件に issue が 5 件ずつ、親の無い issue が 3 件。 */
function manyItems(): Interpretation["items"] {
  const items: Interpretation["items"] = [];
  for (const [e, title] of ["ログイン基盤", "通知", "請求"].entries()) {
    items.push({ localId: `e${e}`, kind: "epic", title, body: `${title}の全体の方針。` });
    for (let i = 0; i < 5; i++) {
      items.push({
        localId: `i${e}-${i}`,
        kind: "issue",
        title: `${title}の作業 ${i + 1}`,
        body: "やることを書いた本文。\n受け入れの条件を 2 行め以降に書く。\nもう 1 行。",
        parentLocalId: `e${e}`,
      });
    }
  }
  for (let i = 0; i < 3; i++) {
    items.push({
      localId: `o${i}`,
      kind: "issue",
      title: `単独の作業 ${i + 1}`,
      body: "",
    });
  }
  return items;
}

async function openManyItems(page: Page) {
  const mock = baseMock();
  const base = interpretation();
  mock.interpret = { status: 200, body: { ...base, items: manyItems() } };
  await openBoardWithMock(page, mock);
  await interpret(annotationCard(page, "ログイン"));
  return { mock, detail: annotationDetail(page, "ログイン") };
}

test.describe("件数の多い下書き", () => {
  test("畳むと 1 件 1 行になり、直すべき項目だけは開いたまま残る", async ({ page }) => {
    const { detail } = await openManyItems(page);
    const list = detail.locator(".interpretation-result");
    const height = async () => (await list.boundingBox())?.height ?? 0;
    const before = await height();

    await detail.getByLabel("2 件目のタイトル", { exact: true }).fill("");
    await detail.getByRole("button", { name: "すべて畳む" }).click();

    // 開いているのは、タイトルが空で作成を止めている 1 件だけ。
    await expect(detail.locator(".draft-body")).toHaveCount(1);
    await expect(detail.getByLabel("2 件目の本文", { exact: true })).toBeVisible();
    // 種別・タイトル・印は 1 件ずつ残る。
    await expect(detail.locator(".draft-title")).toHaveCount(21);
    await expect(detail.locator(".draft-item .badge")).toHaveCount(21);
    expect(await height()).toBeLessThan(before / 2);

    await detail.getByRole("button", { name: "すべて開く" }).click();
    await expect(detail.locator(".draft-body")).toHaveCount(21);
  });

  test("まとまりだけを畳む", async ({ page }) => {
    const { detail } = await openManyItems(page);

    await detail.getByRole("button", { name: "7 件目の epic のまとまりを畳む" }).click();
    await expect(detail.locator(".draft-body")).toHaveCount(15);
    await expect(detail.getByLabel("7 件目の本文", { exact: true })).toHaveCount(0);
    await expect(detail.getByLabel("1 件目の本文", { exact: true })).toBeVisible();
    await expect(
      detail.getByRole("button", { name: "7 件目の epic のまとまりを開く" }),
    ).toBeVisible();
  });

  test("畳んだあとに足した項目は、開いて出る", async ({ page }) => {
    const { detail } = await openManyItems(page);
    await detail.getByRole("button", { name: "すべて畳む" }).click();
    await detail.getByRole("button", { name: "項目を足す" }).click();
    await page.keyboard.type("足した項目");
    await expect(detail.getByLabel("22 件目の本文", { exact: true })).toBeVisible();
  });

  // 親を選び直すと、畳まずに残していた理由が消える。そこで畳むと、触っていた欄が
  // 焦点ごと消える。
  test("畳まずに残した項目の親を選び直しても、その欄に焦点が残る", async ({ page }) => {
    const { detail } = await openManyItems(page);
    await detail.getByRole("button", { name: "すべて畳む" }).click();
    await detail.getByLabel("1 件目を作成する", { exact: true }).click();
    await detail.getByLabel("2 件目を作成する", { exact: true }).click();

    const parent = detail.getByLabel("2 件目の親の epic", { exact: true });
    await parent.selectOption({ label: "通知（7 件目）" });
    await expect(parent).toBeFocused();
    await expect(detail.locator(".draft-body")).toHaveCount(1);
  });

  test("畳める項目が無ければ、畳むボタンを出さない", async ({ page }) => {
    const { detail } = await openManyItems(page);
    await expect(detail.getByRole("button", { name: "すべて畳む" })).toBeVisible();
    for (let n = 1; n <= 6; n++) {
      await detail.getByLabel(`${n} 件目のタイトル`, { exact: true }).fill("");
    }
    await expect(
      detail.getByRole("button", { name: "1 件目の epic のまとまりを畳む", exact: true }),
    ).toHaveCount(0);
    await expect(
      detail.getByRole("button", { name: "7 件目の epic のまとまりを畳む" }),
    ).toBeVisible();
  });

  // epic だけ作れて止まった下書き。残りの子が誰の下に作られるかは、押す前に要る。
  test("作成済みの epic の子として作ることは、畳んでも読める", async ({ page }) => {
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
    await interpret(annotationCard(page, "ログイン"));
    const detail = annotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    const note = detail.getByText(
      "作成済みの epic「ログイン基盤」の子として作られます。epic は書き換えません。",
    );
    await expect(note).toHaveCount(2);

    await detail.getByRole("button", { name: "すべて畳む" }).click();
    await expect(detail.locator(".draft-body")).toHaveCount(0);
    await expect(note).toHaveCount(2);
  });

  // 送った項目だけが残ると、まとめて選べるものは無い。外し終えると欄ごと消えるので、
  // 焦点を置き直さないと Escape も届かない。
  test("選び直した送り済みの項目をまとめて外すと、焦点は項目に移る", async ({ page }) => {
    await openBoardWithMock(page, baseMock());
    await interpret(annotationCard(page, "ログイン"));
    const detail = annotationDetail(page, "ログイン");
    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
    const all = detail.getByRole("checkbox", { name: "すべて選ぶ" });
    await expect(all).toHaveCount(0);

    await detail.getByLabel("2 件目を作成する", { exact: true }).click();
    await expect(all).toBeChecked();
    await all.focus();
    await page.keyboard.press("Space");

    await expect(detail.getByText("作るもの（0 件を選択中）")).toBeVisible();
    await expect(all).toHaveCount(0);
    await expect(detail.getByLabel("1 件目を作成する", { exact: true })).toBeFocused();
  });

  test("全部外してから 1 つのまとまりを選ぶと、それだけを送る", async ({ page }) => {
    const { mock, detail } = await openManyItems(page);
    const all = detail.getByRole("checkbox", { name: "すべて選ぶ" });
    const billing = detail.getByRole("checkbox", {
      name: "13 件目の epic のまとまりを選ぶ",
    });
    await expect(all).toBeChecked();

    await all.click();
    await expect(detail.getByText("作るもの（0 件を選択中）")).toBeVisible();
    await expect(all).not.toBeChecked();
    // 欄が残っているなら、焦点は動かさない。
    await expect(all).toBeFocused();

    await billing.click();
    await expect(billing).toBeChecked();
    // 一部だけ選んだことは、中間の印で出す。
    await expect(all).toBeChecked({ indeterminate: true });

    await detail.getByRole("button", { name: "GitHub に作成する" }).click();
    await expect(detail.getByText("3 件を作成しました。")).toBeVisible();
    expect(mock.createRequests).toHaveLength(1);
    expect(mock.createRequests[0]?.items.map((it) => it.localId)).toEqual([
      "e2",
      "i2-0",
      "i2-1",
      "i2-2",
      "i2-3",
      "i2-4",
    ]);
  });

  test("一部だけ選んでいるときに押すと、全部選ぶ", async ({ page }) => {
    const { detail } = await openManyItems(page);
    const all = detail.getByRole("checkbox", { name: "すべて選ぶ" });
    await detail.getByLabel("2 件目を作成する", { exact: true }).click();
    await expect(all).toBeChecked({ indeterminate: true });
    await all.click();
    await expect(detail.getByText("作るもの（21 件を選択中）")).toBeVisible();
  });
});
