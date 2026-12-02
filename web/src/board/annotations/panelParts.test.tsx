import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import type { SyncItem } from "../../api/types";
import { UnconfirmedItems } from "./panelParts";

function unconfirmed(): SyncItem {
  return {
    itemId: "",
    kind: "issue",
    title: "メールとパスワードでログインする",
    body: "",
    localId: "i1",
    action: "created",
    confirmed: false,
  };
}

describe("UnconfirmedItems", () => {
  // 切れると: JSX の中で文を折り返した改行が空白になり、「作られている
  // かもしれません」と文の途中に空白が入る（#454）。
  it("知らせの文を途中で割らない", () => {
    const { container } = render(
      <UnconfirmedItems items={[unconfirmed()]} link={null} />,
    );

    expect(container.querySelector(".unconfirmed-items > .hint")?.textContent).toBe(
      "1 件は、GitHub に届いたか確認できていません。作られているかもしれません。" +
        "もう一度作る前に GitHub を見てください。",
    );
  });
});
