import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { SyncItem } from "../../api/types";
import { UnconfirmedItems } from "./panelParts";
import type { ResolutionProps } from "./panelShared";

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

describe("UnconfirmedItems の確かめた結果（ADR 0126）", () => {
  const creation = (): SyncItem => ({ ...unconfirmed(), recordId: 7 });
  const update = (): SyncItem => ({
    ...unconfirmed(),
    itemId: "PVTI_1",
    title: "ログアウトする",
    action: "updated",
    recordId: 8,
  });

  function setup(items: SyncItem[], states: ResolutionProps["states"] = {}) {
    const onResolve = vi.fn();
    render(
      <UnconfirmedItems
        items={items}
        link={null}
        annotationId="a1"
        resolution={{ states, onResolve }}
      />,
    );
    return onResolve;
  }

  // 切れると: 作成の応答の一覧（記録の ID を持たない）にも押せる口が出て、
  // 押すと 404 になる。
  it("口を渡さない一覧と、記録の ID が無い行には出さない", () => {
    render(<UnconfirmedItems items={[creation()]} link={null} />);
    expect(screen.queryByRole("button")).toBeNull();
    cleanup();

    setup([unconfirmed()]);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("作成は URL を貼るまで「あった」を押せず、押せない理由を本文で指す", () => {
    const onResolve = setup([creation()]);

    const present = screen.getByRole("button", {
      name: "あった（メールとパスワードでログインする）",
    });
    expect(present).toBeDisabled();
    expect(present).toHaveAccessibleDescription(
      expect.stringContaining("URL を貼るまで「あった」は押せません。"),
    );

    fireEvent.change(
      screen.getByLabelText(
        "見つけた draft issue の URL（メールとパスワードでログインする）",
      ),
      { target: { value: "  https://github.com/users/o/projects/1?itemId=42 " } },
    );
    expect(present).toBeEnabled();
    expect(screen.queryByText("URL を貼るまで「あった」は押せません。")).toBeNull();

    fireEvent.click(present);
    // 前後の空白は欄（type=url）が落とす。貼るときに混ざりやすい。
    expect(onResolve).toHaveBeenCalledWith(
      "a1",
      7,
      "present",
      "https://github.com/users/o/projects/1?itemId=42",
    );
  });

  it("作成の「無かった」は URL なしで送る", () => {
    const onResolve = setup([creation()]);
    fireEvent.click(
      screen.getByRole("button", {
        name: "無かった（メールとパスワードでログインする）",
      }),
    );
    expect(onResolve).toHaveBeenCalledWith("a1", 7, "absent", undefined);
  });

  // 切れると: 相手が分かっている更新にも URL を訊き、送るとサーバーが 400 で断る。
  it("更新は URL を訊かず「届いていた / 届いていなかった」で送る", () => {
    const onResolve = setup([update()]);
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "届いていた（ログアウトする）" }));
    fireEvent.click(
      screen.getByRole("button", { name: "届いていなかった（ログアウトする）" }),
    );
    expect(onResolve.mock.calls).toEqual([
      ["a1", 8, "present", undefined],
      ["a1", 8, "absent", undefined],
    ]);
  });

  it("押す前に、何が起きるかと GitHub に書かないこと、取り消せないことを言う", () => {
    setup([creation(), update()]);
    const notes = [...document.querySelectorAll(".unconfirmed-resolve > .hint[id]")].map(
      (p) => p.textContent,
    );
    expect(notes).toEqual([
      "GitHub で見つけたら、その draft issue の URL を貼って「あった」を押してください。" +
        "「GitHub にある」に入り、次からは更新の相手になります。" +
        "見つからなければ「無かった」で、この一覧から外れます。" +
        "etoki の記録を変えるだけで GitHub には何も書きません。取り消せません。",
      // 「あった」を押せない理由（URL が空）。
      "URL を貼るまで「あった」は押せません。",
      "GitHub で書き換わっていたら「届いていた」、前の内容のままなら「届いていなかった」を" +
        "押してください。どちらでもこの一覧から外れます。" +
        "etoki の記録を変えるだけで GitHub には何も書きません。取り消せません。",
    ]);
  });

  it("記録中は押せず、そう言う。失敗はその行に出す", () => {
    setup([creation(), update()], {
      7: { status: "pending" },
      8: { status: "error", failure: { message: "記録できませんでした。", detail: "" } },
    });

    expect(
      screen.getByRole("button", {
        name: "無かった（メールとパスワードでログインする）",
      }),
    ).toBeDisabled();
    expect(screen.getAllByRole("status").map((s) => s.textContent)).toEqual([
      "記録しています…",
      "",
    ]);
    expect(
      screen.getByRole("button", { name: "届いていた（ログアウトする）" }),
    ).toBeEnabled();
    expect(screen.getByText("記録できませんでした。")).toBeInTheDocument();
  });

  // 切れると: 取り直しが失敗したとき、押すと 404 になる行が残る。
  it("記録できた行は外し、件数も数え直す。全部外れたら節ごと出さない", () => {
    setup([creation(), update()], { 7: { status: "done" } });
    expect(document.querySelector(".unconfirmed-items > .hint")?.textContent).toContain(
      "1 件は、",
    );
    expect(screen.queryByText("メールとパスワードでログインする")).toBeNull();
    cleanup();

    setup([creation()], { 7: { status: "done" } });
    expect(document.querySelector(".unconfirmed-items")).toBeNull();
  });
});
