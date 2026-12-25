import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import type { InterpretationResult, SyncItem } from "../../api/types";
import { AnnotationDetail } from "./AnnotationDetail";
import type { CreationState, ResolutionState } from "./panelShared";

function props(): ComponentProps<typeof AnnotationDetail> {
  return {
    openId: "frame-1",
    openRequest: 1,
    onClose: vi.fn(),
    annotations: [
      {
        id: "frame-1",
        name: "ログイン",
        granularity: "",
        interpretationInput: "input-frame-1",
        state: "uncreated",
      },
    ],
    frames: {
      canvasIds: ["frame-1"],
      metas: { "frame-1": { granularity: "", kind: undefined } },
      names: { "frame-1": "ログイン" },
      onFocus: vi.fn(),
      onChangeGranularity: vi.fn(),
      onChangeKind: vi.fn(),
      onChangeName: vi.fn(),
    },
    interpretation: {
      states: {},
      onInterpret: vi.fn(),
      onSelect: vi.fn(),
      onCancel: vi.fn(),
      unavailable: null,
      premise: "",
    },
    creation: {
      states: {},
      saving: false,
      blocked: null,
      onCreate: vi.fn(),
      onDraftEdited: vi.fn(),
      projectAccess: "unknown",
      unavailable: null,
    },
    runs: { states: {}, onLoad: vi.fn() },
    resolution: { states: {}, onResolve: vi.fn() },
    stale: false,
    projectLink: null,
    targetLabel: "acme/web › #1 ロードマップ",
  };
}

describe("AnnotationDetail", () => {
  // 名前は見出しの隣のラベルを押して、その場で変える（#305）。欄は常には出さない。
  const startRename = (name = "ログイン") => {
    fireEvent.click(screen.getByRole("button", { name }));
    return screen.getByLabelText("名前");
  };

  // 名前も、粒度と種別と同じくキャンバスの値を出す（#249）。保存済みの値は次の
  // 保存まで古い。
  it("名前は、保存済みの値ではなくキャンバスの値を出す", () => {
    const detailProps = props();
    render(
      <AnnotationDetail
        {...detailProps}
        frames={{ ...detailProps.frames, names: { "frame-1": "ログインの入口" } }}
      />,
    );

    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
    expect(startRename("ログインの入口")).toHaveValue("ログインの入口");
  });

  // 名前を消して確定したら、保存を待たずに番号の見出しになる。保存済みの名前から
  // 作った見出しに落とすと、消したはずの旧名が見出しとダイアログの名前に残る。
  it("名前を消した直後は、保存済みの旧名ではなく番号の見出しを出す", () => {
    const detailProps = props();
    render(
      <AnnotationDetail
        {...detailProps}
        frames={{ ...detailProps.frames, names: { "frame-1": "" } }}
      />,
    );

    expect(screen.getByRole("button", { name: "絵1" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "ログイン" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "絵解き 絵1" })).toBeInTheDocument();
  });

  // 名前は常設の欄ではなく、見出しの隣のラベルを押して変える。
  it("名前の欄は常には出さず、ラベルを押すと出て焦点が入る", () => {
    render(<AnnotationDetail {...props()} />);

    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
    expect(startRename()).toHaveFocus();
  });

  // 注釈を外した frame（保存前）は、キャンバスには在るが注釈ではない。名前を書く
  // 口は注釈にしか書かないので、押せると入力した名前が黙って消える。押せなくして
  // 理由を出す（ADR 0039）。
  it("注釈から外した frame では、名前を変えさせず理由を出す", () => {
    const detailProps = props();
    render(
      <AnnotationDetail {...detailProps} frames={{ ...detailProps.frames, names: {} }} />,
    );

    expect(screen.queryByRole("button", { name: "ログイン" })).not.toBeInTheDocument();
    expect(screen.getByText(/絵から外してあります/)).toBeInTheDocument();
  });

  // キャンバスからまだ聞いていない（null）うちは、外したことにしない（`canvasIds`
  // と同じ扱い）。開いた直後の一瞬だけ押せなくなる。
  it("キャンバスの名前がまだ分からないうちは、名前を変える口を止めない", () => {
    const detailProps = props();
    render(
      <AnnotationDetail
        {...detailProps}
        frames={{ ...detailProps.frames, names: null }}
      />,
    );

    expect(screen.getByRole("button", { name: "ログイン" })).toBeEnabled();
  });

  // 1 文字ごとに書くと、打つたびに未保存になり、「元に戻す」に 1 文字ずつ積まれる。
  // 確定するのは Enter か、欄から離れたとき。
  it("名前は入力の途中では書かず、Enter か欄を離れたときに書く", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    const input = startRename();
    fireEvent.change(input, { target: { value: "ログインの入口" } });
    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(detailProps.frames.onChangeName).toHaveBeenCalledWith(
      "frame-1",
      "ログインの入口",
    );
    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();

    const again = startRename();
    fireEvent.change(again, { target: { value: "入口" } });
    fireEvent.blur(again);
    expect(detailProps.frames.onChangeName).toHaveBeenLastCalledWith("frame-1", "入口");
    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
  });

  // 「絵解く」は押しても焦点を奪わない（`DetailBand`）。欄を離れたときの確定が
  // 走らないので、押した処理の中で書きかけを確定してから読む。順番が逆だと、
  // 保存にも解釈にも新しい名前が入らない。
  it("名前の書きかけは、「絵解く」を押したときに読む前に確定する", () => {
    const detailProps = props();
    const calls: string[] = [];
    detailProps.frames.onChangeName = vi.fn(() => calls.push("name"));
    detailProps.interpretation.onInterpret = vi.fn(() => calls.push("interpret"));
    render(<AnnotationDetail {...detailProps} />);

    fireEvent.change(startRename(), {
      target: { value: "ログインの入口" },
    });
    fireEvent.click(screen.getByRole("button", { name: "絵解く" }));

    expect(calls).toEqual(["name", "interpret"]);
    expect(detailProps.frames.onChangeName).toHaveBeenCalledWith(
      "frame-1",
      "ログインの入口",
    );
  });

  // 日本語の変換を確定する Enter で書くと、変換の途中の名前が書かれる。
  it("変換中の Enter では書かない", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    const input = startRename();
    fireEvent.change(input, { target: { value: "ろぐいん" } });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();
    expect(screen.getByLabelText("名前")).toBeInTheDocument();
  });

  // 変えていないのに書くと、開いて閉じただけで未保存になる。
  it("名前を変えずに欄を離れても書かない", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    fireEvent.blur(startRename());
    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
  });

  // Escape は、書きかけを捨てるだけにする。詳細まで閉じると、書きかけを捨てた
  // つもりで面ごと閉じる。欄が閉じたあとの Escape は面を閉じる。焦点はラベルへ戻す。
  it("名前の書きかけは Escape で捨て、詳細は閉じない", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    const input = startRename();
    fireEvent.change(input, { target: { value: "書きかけ" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
    const label = screen.getByRole("button", { name: "ログイン" });
    expect(label).toHaveFocus();
    expect(detailProps.onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(label, { key: "Escape" });
    expect(detailProps.onClose).toHaveBeenCalled();
    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();
  });

  // 書いている途中で押せる条件を失ったら、書きかけを捨てて欄を閉じる。入力欄を
  // 押せる条件は、確定したときに書く口が書ける条件と揃える（async-ui.md）。残すと
  // 書けない対象に確定を押させ、条件が戻ったときに古い書きかけが欄ごと復活する。
  it("書いている途中で名前を変えられなくなったら、書きかけを捨てて欄を閉じる", () => {
    const detailProps = props();
    const { rerender } = render(<AnnotationDetail {...detailProps} />);

    fireEvent.change(startRename(), { target: { value: "書きかけ" } });
    // 保存の前に注釈から外した（キャンバスには在るが、名前を書く先が無い）。
    rerender(
      <AnnotationDetail {...detailProps} frames={{ ...detailProps.frames, names: {} }} />,
    );

    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();

    rerender(<AnnotationDetail {...detailProps} />);
    expect(screen.queryByLabelText("名前")).not.toBeInTheDocument();
    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();
  });

  // キャンバスの名前がまだ分からない（null）うちに欄を開くと、下書きは保存済みの
  // 名前から始まる。あとでキャンバスの名前が届いたとき、触っていない下書きを確定して
  // 古い名前をキャンバスへ書き戻さない。「変えたか」は開いた時点の値と比べる。
  it("開いたあとにキャンバスの名前が届いても、触っていない下書きでは書き戻さない", () => {
    const detailProps = props();
    const { rerender } = render(
      <AnnotationDetail
        {...detailProps}
        frames={{ ...detailProps.frames, names: null }}
      />,
    );

    const input = startRename();
    rerender(
      <AnnotationDetail
        {...detailProps}
        frames={{ ...detailProps.frames, names: { "frame-1": "入口" } }}
      />,
    );
    fireEvent.keyDown(input, { key: "Enter" });

    expect(detailProps.frames.onChangeName).not.toHaveBeenCalled();
  });

  // Enter で確定したあとは、焦点をラベルへ戻す。欄を離れて確定したときは、離れた
  // 先の焦点を奪わない。
  it("焦点は Enter のあとだけラベルへ戻し、欄を離れたときは奪わない", () => {
    render(<AnnotationDetail {...props()} />);

    fireEvent.change(startRename(), { target: { value: "入口" } });
    fireEvent.keyDown(screen.getByLabelText("名前"), { key: "Enter" });
    expect(screen.getByRole("button", { name: "ログイン" })).toHaveFocus();

    const input = startRename();
    fireEvent.change(input, { target: { value: "出口" } });
    screen.getByRole("button", { name: "絵解く" }).focus();
    fireEvent.blur(input);
    expect(screen.getByRole("button", { name: "絵解く" })).toHaveFocus();
  });

  // 名前は `content_hash` の入力ではない（#303、ADR 0079）。作成済みの注釈でも、
  // 名前を変えて「変更あり」になることは無いので、そうなると添えない。
  it("作成済みの注釈でも、名前を変えると変更ありになるとは添えない", () => {
    render(
      <AnnotationDetail
        {...props()}
        annotations={[
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "",
            interpretationInput: "input-frame-1",
            state: "created",
          },
        ]}
      />,
    );
    expect(
      screen.getByRole("button", { name: "ログイン" }),
    ).not.toHaveAccessibleDescription();
    expect(startRename()).not.toHaveAccessibleDescription();
    expect(screen.queryByText(/「変更あり」になります/)).toBeNull();
  });

  // 選択欄が書く先はキャンバスの要素で、保存済みの値（annotations）は次の保存
  // まで古い。保存済みの値に「選んだ値」を重ねて出す作りは、保存中の選び直しや
  // 「元に戻す」でキャンバスと食い違った（#124、#214）。
  it("粒度と種別は、保存済みの値ではなくキャンバスの値を出す", () => {
    const detailProps = props();
    render(
      <AnnotationDetail
        {...detailProps}
        annotations={[
          // 遅れて届いた前の保存。キャンバスはもう別の値になっている。
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "epic",
            interpretationInput: "input-frame-1",
            state: "uncreated",
            kind: "er",
          },
        ]}
        frames={{
          ...detailProps.frames,
          metas: { "frame-1": { granularity: "issue", kind: "sequence" } },
        }}
      />,
    );

    expect(screen.getByLabelText("粒度")).toHaveValue("issue");
    expect(screen.getByLabelText("種別")).toHaveValue("sequence");
  });

  // キャンバスの注釈に種別が無いことと、キャンバスに注釈が無いことを取り違えると、
  // 「指定なし」に選び直した直後に保存済みの種別が出る。
  it("キャンバスの注釈が種別を持たなければ、保存済みの種別ではなく「指定なし」を出す", () => {
    const detailProps = props();
    render(
      <AnnotationDetail
        {...detailProps}
        annotations={[
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "",
            interpretationInput: "input-frame-1",
            state: "uncreated",
            kind: "er",
          },
        ]}
      />,
    );

    expect(screen.getByLabelText("種別")).toHaveValue("");
  });

  // 未保存で消した frame の注釈は一覧に残る。キャンバスに値が無いので保存済みを出す。
  // Excalidraw からまだ聞いていない（null）ときも同じ。
  it("キャンバスに無い注釈は、保存済みの値を出す", () => {
    const detailProps = props();
    const saved = [
      {
        id: "frame-1",
        name: "ログイン",
        granularity: "epic" as const,
        interpretationInput: "input-frame-1",
        state: "uncreated" as const,
        kind: "er" as const,
      },
    ];
    const { rerender } = render(
      <AnnotationDetail
        {...detailProps}
        annotations={saved}
        frames={{ ...detailProps.frames, metas: {} }}
      />,
    );
    expect(screen.getByLabelText("粒度")).toHaveValue("epic");
    expect(screen.getByLabelText("種別")).toHaveValue("er");

    rerender(
      <AnnotationDetail
        {...detailProps}
        annotations={saved}
        frames={{ ...detailProps.frames, metas: null }}
      />,
    );
    expect(screen.getByLabelText("粒度")).toHaveValue("epic");
    expect(screen.getByLabelText("種別")).toHaveValue("er");
  });

  it("選んだ粒度と種別はキャンバスへ書く", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    fireEvent.change(screen.getByLabelText("粒度"), { target: { value: "epic" } });
    fireEvent.change(screen.getByLabelText("種別"), { target: { value: "sequence" } });
    fireEvent.change(screen.getByLabelText("種別"), { target: { value: "" } });

    expect(detailProps.frames.onChangeGranularity).toHaveBeenCalledWith(
      "frame-1",
      "epic",
    );
    expect(detailProps.frames.onChangeKind).toHaveBeenNthCalledWith(
      1,
      "frame-1",
      "sequence",
    );
    // 「指定なし」は種別の語彙に無いので undefined で渡す（customData からキーごと落ちる）。
    expect(detailProps.frames.onChangeKind).toHaveBeenNthCalledWith(
      2,
      "frame-1",
      undefined,
    );
  });

  // 詳細はキャンバスの中央を覆うので、開いたまま寄せても選んだ frame は裏に
  // 隠れる。閉じてから寄せる（ADR 0022）。
  it("「キャンバスで見る」は詳細を閉じてから frame へ寄せる", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    fireEvent.click(screen.getByRole("button", { name: "キャンバスで見る" }));

    expect(detailProps.onClose).toHaveBeenCalled();
    expect(detailProps.frames.onFocus).toHaveBeenCalledWith("frame-1");
  });

  it("frame がキャンバスに無ければ「キャンバスで見る」を押させず、理由を結ぶ", () => {
    render(
      <AnnotationDetail {...props()} frames={{ ...props().frames, canvasIds: [] }} />,
    );

    const show = screen.getByRole("button", { name: "キャンバスで見る" });
    expect(show).toBeDisabled();
    expect(show).toHaveAccessibleDescription(
      "このフレームはキャンバスにありません。保存すると一覧からも消えます。",
    );
  });

  // 見出しは「絵解き」で、どの注釈かは隣の名前（#247）。面は注釈の数だけ並ぶので、
  // ダイアログの名前は 2 つをつないで読ませる。見出しだけにすると面の見分けが付かない。
  it("見出しは「絵解き」で、ダイアログの名前に注釈の名前を含める", () => {
    render(<AnnotationDetail {...props()} />);

    expect(screen.getByRole("heading", { name: "絵解き" })).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toHaveAccessibleName(/^絵解き .+/);
  });

  // 解釈の前でも詳細は開ける。帯には「絵解く」だけを出し、作成のボタンは
  // 解釈を 1 件選ぶまで出さない。
  it("解釈の前は帯に「絵解く」だけがある", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} />);

    fireEvent.click(screen.getByRole("button", { name: "絵解く" }));
    expect(detailProps.interpretation.onInterpret).toHaveBeenCalledWith("frame-1");
    expect(screen.queryByRole("button", { name: /^GitHub (に|で)/ })).toBeNull();
  });

  // 作成した解釈は開き直すと戻らない（ADR 0148）ので、作成済みでも変更ありでも
  // 「引く前」の本文になる。状態で分けないと、作成済みなのに「まだ」と言い、変更
  // ありの次の一手が無い（#290）。
  describe("解釈の前の本文は、同期の状態で分ける", () => {
    function withState(state: "uncreated" | "created" | "changed") {
      return {
        ...props(),
        annotations: [
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "" as const,
            interpretationInput: "input-frame-1",
            state,
          },
        ],
      };
    }

    it("未作成なら、まだ絵解きしていないと言う", () => {
      render(<AnnotationDetail {...withState("uncreated")} />);

      const hint = screen.getByText(/まだ絵解きしていません/);
      expect(hint).toHaveTextContent(/作るものの下書きを出します/);
    });

    it("作成済みなら「まだ」と言わず、GitHub にあることと更新の候補を言う", () => {
      render(<AnnotationDetail {...withState("created")} />);

      expect(screen.queryByText(/まだ絵解きしていません/)).toBeNull();
      const hint = screen.getByText(/GitHub にあります/);
      // 開き直すと結果が消えることも言う。言わないと、出ていないのを作っていない印と読む。
      expect(hint).toHaveTextContent(/作成に使った絵解きの結果は/);
      expect(hint).toHaveTextContent(
        /開き直したり、絵を変えて保存したりすると、ここには出なくなります/,
      );
      expect(hint).toHaveTextContent(/前回作ったものの更新を候補にした下書き/);
      expect(hint).toHaveTextContent(/押しただけでは何も作りません/);
      expect(hint).toHaveTextContent(/項目ごとに選べます/);
      // 変更ありの文を出していないこと。共通の後半だけでは取り違えても通る。
      expect(hint).not.toHaveTextContent(/一致しない/);
    });

    // 図形やつないでいない矢印だけを描き直しても「変更あり」にならない（#301）。
    // 状態が動かないことを言わないと、作成済みのままなのを「読み直す必要が無い」印と
    // 読む。人がつないだ矢印のつなぎ方は動く側に入れた（#418、ADR 0129）。
    it("作成済みなら、図形だけの変更では「変更あり」にならないことを言う", () => {
      render(<AnnotationDetail {...withState("created")} />);

      // 置き場所は囲みの中に限る。囲みに出し入れすると所属が変わって動く。
      const note = screen.getByText(
        /図形やつないでいない矢印、貼った画像、囲みの中での置き場所、絵の名前、ボードの背景だけを直しても/,
      );
      expect(note).toHaveTextContent(/「作成済み」のまま/);
      // 何を変えれば「変更あり」になるかも言う。言わないと、どこまでが検知の外かが読めない。
      expect(note).toHaveTextContent(/絵の中の文字・矢印のつなぎ方・粒度・種別/);
      expect(note).toHaveTextContent(/文字を囲みに出し入れしたとき/);
      // 文字は要素の ID ごと見るので、文面が同じでも作り直せば動く。
      expect(note).toHaveTextContent(/同じ文面でも消して作り直したとき/);
    });

    // 作った直後は解釈を持ったまま作成済みになる。解釈の前の本文は消えるが、
    // この案内まで一緒に消すと、描き直す前に知っておくことが画面から無くなる。
    it("作成済みなら、絵解きの結果が出ていても、図形だけの変更の案内を出す", () => {
      const detailProps = withState("created");
      const interpretation: InterpretationResult = {
        summary: "s",
        contentHash: "h",
        items: [],
        context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      };
      render(
        <AnnotationDetail
          {...detailProps}
          interpretation={{
            ...detailProps.interpretation,
            states: {
              "frame-1": {
                running: false,
                runs: [
                  {
                    id: 1,
                    at: "2026-01-01T00:00:00Z",
                    jobId: "job-1",
                    basis: { input: "input-frame-1" },
                    granularity: "issue",
                    result: interpretation,
                  },
                ],
                selectedId: 1,
              },
            },
          }}
        />,
      );

      expect(screen.queryByText(/GitHub にあります/)).toBeNull();
      expect(
        screen.getByText(/図形やつないでいない矢印、貼った画像、囲みの中での置き場所/),
      ).toBeInTheDocument();
    });

    it("作成済みでなければ、図形だけの変更の案内は出さない", () => {
      render(<AnnotationDetail {...withState("changed")} />);

      expect(screen.queryByText(/図形やつないでいない矢印、貼った画像/)).toBeNull();
    });

    // 一致しないことは、変わったことを意味しない（ADR 0148）。捨てずに言い、選ばせる。
    // 切れると: 前に絵解いた結果を、いまの絵を読んだものとして作成する。
    it("いまの絵と違うかもしれない結果にだけ、そのことを言う", () => {
      const detailProps = withState("changed");
      const shown = (mayDiffer?: boolean) => (
        <AnnotationDetail
          {...detailProps}
          interpretation={{
            ...detailProps.interpretation,
            states: {
              "frame-1": {
                running: false,
                runs: [
                  {
                    id: -1,
                    at: "2026-01-01T00:00:00Z",
                    jobId: "job-1",
                    basis: { input: "input-frame-1" },
                    mayDiffer,
                    granularity: "issue",
                    result: {
                      summary: "s",
                      contentHash: "h",
                      items: [],
                      context: { premise: "", otherItems: [], omittedOtherItems: 0 },
                    },
                  },
                ],
                selectedId: -1,
              },
            },
          }}
        />
      );
      const { rerender } = render(shown());
      expect(screen.queryByText(/いまの絵と違うかもしれません/)).toBeNull();

      rerender(shown(true));
      const hint = screen.getByText(/読んだときの絵が、いまの絵と違うかもしれません/);
      expect(hint).toHaveTextContent(/開き直す前に絵解いたもの/);
      expect(hint).toHaveTextContent(/絵解き直すかどうかは選べます/);
    });

    // 失敗を出しているあいだは、解釈の前の本文と同じく出さない。読むのは失敗のほう。
    it("作成済みでも、絵解きの失敗を出しているあいだは案内を出さない", () => {
      const detailProps = withState("created");
      render(
        <AnnotationDetail
          {...detailProps}
          interpretation={{
            ...detailProps.interpretation,
            states: {
              "frame-1": {
                running: false,
                runs: [],
                selectedId: null,
                failure: { message: "絵解きできませんでした", detail: "" },
              },
            },
          }}
        />,
      );

      expect(screen.getByText(/絵解きできませんでした/)).toBeInTheDocument();
      expect(screen.queryByText(/図形やつないでいない矢印、貼った画像/)).toBeNull();
    });

    // 中身が同じでも changed になりうる（ADR 0047）ので、変わったとは言い切らない。
    it("変更ありなら、押しても作らないことを言い、変わったとは断定しない", () => {
      render(<AnnotationDetail {...withState("changed")} />);

      expect(screen.queryByText(/まだ絵解きしていません/)).toBeNull();
      const hint = screen.getByText(/前回作ったものの更新を候補にした下書き/);
      expect(hint).toHaveTextContent(/押しただけでは何も作りません/);
      expect(hint).toHaveTextContent(/項目ごとに選べます/);
      expect(hint).toHaveTextContent(/一致しないという印/);
      expect(hint).toHaveTextContent(/中身を書き換えていなくても付く/);
      expect(hint).not.toHaveTextContent(/変わりました/);
      expect(hint).not.toHaveTextContent(/GitHub にあります/);
    });
  });

  // 未保存でも押させる。押した操作の中で保存してから読む（#247、`BoardPage`）。
  // 止めると、粒度や種別を選び直した直後に押せなくなる。保存がほかの注釈の結果も
  // 捨てることは本文で言う。
  it("未保存でも「絵解く」を押させ、保存してから読むことを案内する", () => {
    const detailProps = props();
    render(<AnnotationDetail {...detailProps} stale />);

    const interpret = screen.getByRole("button", { name: "絵解く" });
    expect(interpret).toBeEnabled();
    expect(screen.getByText(/押すと保存してから読みます/)).toBeInTheDocument();
    fireEvent.click(interpret);
    expect(detailProps.interpretation.onInterpret).toHaveBeenCalledWith("frame-1");
  });

  // 設定の不足は保存しても変わらないので、押せない理由はそれだけ（ADR 0030）。
  it("LLM が未設定なら、未保存でもその理由で止める", () => {
    const detailProps = props();
    render(
      <AnnotationDetail
        {...detailProps}
        stale
        interpretation={{
          ...detailProps.interpretation,
          unavailable: "LLM が未設定です。",
        }}
      />,
    );

    const interpret = screen.getByRole("button", { name: "絵解く" });
    expect(interpret).toBeDisabled();
    expect(interpret).toHaveAccessibleDescription("LLM が未設定です。");
  });

  // 解釈は 1 人につき同時に 1 件まで（ADR 0044）。別の注釈が走っているあいだに
  // 押すと 429 で断られ、押したのに何も起きないように見える。押す前に理由を言う。
  describe("別の注釈の解釈が走っているあいだ", () => {
    function withRunning(otherRunning: boolean) {
      const detailProps = props();
      return {
        ...detailProps,
        annotations: [
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "" as const,
            interpretationInput: "input-frame-1",
            state: "uncreated" as const,
          },
          {
            id: "frame-2",
            name: "決済",
            granularity: "" as const,
            interpretationInput: "input-frame-2",
            state: "uncreated" as const,
          },
        ],
        interpretation: {
          ...detailProps.interpretation,
          states: {
            "frame-2": { running: otherRunning, runs: [], selectedId: null },
          },
        },
      };
    }

    it("「解釈する」を押させず、帯に理由を出す", () => {
      render(<AnnotationDetail {...withRunning(true)} />);

      const interpret = screen.getByRole("button", { name: "絵解く" });
      expect(interpret).toBeDisabled();
      expect(interpret).toHaveAccessibleDescription(/ほかの囲みを絵解き中/);
    });

    // 走っていない注釈の state が残っているだけ（結果を引いたあと）では止めない。
    // 止めると、一度解釈した囲みがあるだけで、ほかの囲みが二度と押せなくなる。
    it("走り終わった注釈の結果が残っているだけなら押せる", () => {
      render(<AnnotationDetail {...withRunning(false)} />);

      expect(screen.getByRole("button", { name: "絵解く" })).toBeEnabled();
    });

    // 自分自身が走っているときは、今までどおり「解釈中…」で押せない。理由の文は
    // 出さない（待っているのは自分の解釈で、ほかの囲みではない）。
    it("自分が走っているときは、ほかの囲みの理由を出さない", () => {
      const detailProps = withRunning(false);
      render(
        <AnnotationDetail
          {...detailProps}
          interpretation={{
            ...detailProps.interpretation,
            states: { "frame-1": { running: true, runs: [], selectedId: null } },
          }}
        />,
      );

      expect(screen.getByRole("button", { name: "絵解き中…" })).toBeDisabled();
      expect(screen.queryByText(/ほかの囲みを絵解き中/)).toBeNull();
    });
  });

  // 走っている絵解きを、押した人が止められる（#330）。
  describe("絵解きの取り消し", () => {
    function withState(state: {
      running: boolean;
      jobId?: string;
      cancelling?: boolean;
    }) {
      const detailProps = props();
      return {
        ...detailProps,
        interpretation: {
          ...detailProps.interpretation,
          states: { "frame-1": { ...state, runs: [], selectedId: null } },
        },
      };
    }

    it("走っているジョブがあれば取り消しを出し、押すと取り消す", () => {
      const detailProps = withState({ running: true, jobId: "job-1" });
      render(<AnnotationDetail {...detailProps} />);

      fireEvent.click(screen.getByRole("button", { name: "絵解きを取り消す" }));
      expect(detailProps.interpretation.onCancel).toHaveBeenCalledWith("frame-1");
    });

    // ジョブが分かる前に取り消せると、押し直したときに同じジョブが返る仕組みと
    // 競合する（`InterpretationState.jobId`）。
    it("取り消しの返事を待つあいだは、取り消し中と出す", () => {
      render(
        <AnnotationDetail
          {...withState({ running: true, jobId: "job-1", cancelling: true })}
        />,
      );

      expect(screen.getByRole("button", { name: "取り消し中…" })).toBeEnabled();
    });

    it("ジョブが分かる前は出さない", () => {
      render(<AnnotationDetail {...withState({ running: true })} />);

      expect(screen.getByRole("button", { name: "絵解き中…" })).toBeDisabled();
      expect(screen.queryByRole("button", { name: "絵解きを取り消す" })).toBeNull();
    });

    it("走っていなければ出さない", () => {
      render(<AnnotationDetail {...withState({ running: false })} />);

      expect(screen.queryByRole("button", { name: "絵解きを取り消す" })).toBeNull();
    });

    // 押したボタンが消えるので、焦点が body に落ちる。「絵解く」へ戻す。
    it("取り消したら、焦点を「絵解く」へ戻す", () => {
      const running = withState({ running: true, jobId: "job-1" });
      const { rerender } = render(<AnnotationDetail {...running} />);

      const cancel = screen.getByRole("button", { name: "絵解きを取り消す" });
      cancel.focus();
      fireEvent.click(cancel);
      rerender(<AnnotationDetail {...withState({ running: false })} />);

      expect(screen.getByRole("button", { name: "絵解く" })).toHaveFocus();
    });
  });

  // 作れた epic の選択を外したまま子を送る（ADR 0134）。epic は書き換えないので、
  // 子の案内に出す名前は作ったときに書いた名前で、手直し中の下書きの名前ではない。
  it("作成済みの epic の名前を手直ししても、子の案内は作ったときの名前を出す", () => {
    const base = props();
    const result: InterpretationResult = {
      summary: "ログインまわり",
      contentHash: "h",
      items: [
        { localId: "e1", kind: "epic", title: "ログイン基盤", body: "" },
        { localId: "i1", kind: "issue", title: "SSO", body: "", parentLocalId: "e1" },
      ],
      context: { premise: "", otherItems: [], omittedOtherItems: 0 },
    };
    const epic: SyncItem = {
      itemId: "PVTI_e1",
      kind: "epic",
      title: "ログイン基盤",
      body: "",
      localId: "e1",
      action: "created",
      confirmed: true,
    };
    render(
      <AnnotationDetail
        {...base}
        interpretation={{
          ...base.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  granularity: "",
                  result,
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                  created: [
                    { runId: 1, createdAt: "2026-01-02T00:00:00Z", items: [epic] },
                  ],
                },
              ],
              selectedId: 1,
            },
          },
        }}
      />,
    );

    fireEvent.change(screen.getByLabelText("1 件目のタイトル"), {
      target: { value: "認証基盤" },
    });

    expect(
      screen.getByText(
        "作成済みの epic「ログイン基盤」の子として作られます。epic は書き換えません。",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/作成済みの epic「認証基盤」/)).toBeNull();
  });

  // 作れた epic の更新が届いたか分からないなら、GitHub の名前は言い切れない。
  // 手直し中の下書きの名前も、前の控えの名前も出さない。
  it("作成済みの epic の更新が届いたか分からなければ、子の案内に名前を出さない", () => {
    const base = props();
    const result: InterpretationResult = {
      summary: "ログインまわり",
      contentHash: "h",
      items: [
        {
          localId: "e1",
          kind: "epic",
          title: "ログイン基盤の作り直し",
          body: "",
          previousItemId: "PVTI_e1",
        },
        { localId: "i1", kind: "issue", title: "SSO", body: "", parentLocalId: "e1" },
      ],
      context: { premise: "", otherItems: [], omittedOtherItems: 0 },
    };
    const before: SyncItem = {
      itemId: "PVTI_e1",
      kind: "epic",
      title: "ログイン基盤",
      body: "",
      localId: "e1",
      action: "created",
      confirmed: true,
    };
    const lost: SyncItem = {
      ...before,
      title: "ログイン基盤の作り直し",
      action: "updated",
      confirmed: false,
    };
    const annotation = base.annotations[0];
    if (!annotation) throw new Error("注釈が無い");
    render(
      <AnnotationDetail
        {...base}
        annotations={[{ ...annotation, state: "created", items: [before] }]}
        interpretation={{
          ...base.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  granularity: "",
                  result,
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                  created: [
                    { runId: 2, createdAt: "2026-01-02T00:00:00Z", items: [lost] },
                  ],
                },
              ],
              selectedId: 1,
            },
          },
        }}
      />,
    );

    fireEvent.change(screen.getByLabelText("1 件目のタイトル"), {
      target: { value: "認証基盤" },
    });

    expect(
      screen.getByText("作成済みの epic の子として作られます。epic は書き換えません。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/作成済みの epic「/)).toBeNull();
  });

  // 未確定の書き込みを記録すると、押したボタンが押せなくなり、記録できたら行ごと
  // 消える。どちらでも焦点が行き場を失うので、面へ戻す（ADR 0126）。
  describe("未確定の書き込みを記録したあとの焦点", () => {
    const row: SyncItem = {
      recordId: 7,
      itemId: "",
      kind: "issue",
      title: "返金導線",
      body: "",
      localId: "c1",
      action: "created",
      confirmed: false,
    };
    function withRow(rows: SyncItem[], status?: "pending" | "done") {
      const detailProps = props();
      const annotation = detailProps.annotations[0];
      if (!annotation) throw new Error("注釈が無い");
      return {
        ...detailProps,
        annotations: [
          { ...annotation, state: "created" as const, unconfirmedItems: rows },
        ],
        resolution: {
          ...detailProps.resolution,
          states: (status ? { 7: { status } } : {}) as Record<number, ResolutionState>,
        },
      };
    }

    it("記録中に押したボタンが押せなくなったら、面へ戻す", () => {
      const { rerender } = render(<AnnotationDetail {...withRow([row])} />);
      const absent = screen.getByRole("button", { name: /無かった/ });
      absent.focus();

      const pending = withRow([row], "pending");
      rerender(<AnnotationDetail {...pending} />);

      expect(absent).toBeDisabled();
      expect(screen.getByRole("dialog")).toHaveFocus();
      // 面に焦点があるので、Escape で詳細を閉じられる。
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(pending.onClose).toHaveBeenCalledTimes(1);
    });

    it("記録できて行が消えたら、面へ戻す", () => {
      const { rerender } = render(<AnnotationDetail {...withRow([row])} />);
      screen.getByRole("button", { name: /無かった/ }).focus();

      const done = withRow([], "done");
      rerender(<AnnotationDetail {...done} />);

      expect(screen.queryByRole("button", { name: /無かった/ })).toBeNull();
      expect(screen.getByRole("dialog")).toHaveFocus();
      // 面に焦点があるので、Escape で詳細を閉じられる。
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
      expect(done.onClose).toHaveBeenCalledTimes(1);
    });
  });

  // ボードの背景（ADR 0093）。押す前に見せるのは背景だけで、結果には何を添えたかを
  // 載せる。黙って材料を足すと、出力がなぜそうなったかを読めない（中核思想 3）。
  describe("絵の外から添えるもの", () => {
    const context = (over: Partial<InterpretationResult["context"]> = {}) => ({
      premise: "",
      otherItems: [],
      omittedOtherItems: 0,
      ...over,
    });

    function withResult(premise: string, added: InterpretationResult["context"]) {
      const detailProps = props();
      const result: InterpretationResult = {
        summary: "s",
        contentHash: "h",
        items: [],
        context: added,
      };
      return {
        ...detailProps,
        interpretation: {
          ...detailProps.interpretation,
          premise,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                  granularity: "issue" as const,
                  result,
                },
              ],
              selectedId: 1,
            },
          },
        },
      };
    }

    it("背景を書いてあれば、押す前に添えることと中身を見せる", () => {
      const detailProps = props();
      render(
        <AnnotationDetail
          {...detailProps}
          interpretation={{ ...detailProps.interpretation, premise: "acme/web の話" }}
        />,
      );

      expect(screen.getByText("ボードの背景も添えて読みます")).toBeInTheDocument();
      expect(screen.getByText("acme/web の話")).toBeInTheDocument();
    });

    // 空でも催促しない（中核思想 1）。
    it("背景が空なら、押す前に何も言わない", () => {
      render(<AnnotationDetail {...props()} />);

      expect(screen.queryByText(/ボードの背景/)).toBeNull();
    });

    it("結果には、添えた背景と別の絵から作ったものを件数ごと見せる", () => {
      render(
        <AnnotationDetail
          {...withResult(
            "acme/web の話",
            context({
              premise: "acme/web の話",
              otherItems: [
                { kind: "epic", title: "決済" },
                { kind: "issue", title: "カードを登録する" },
              ],
              omittedOtherItems: 3,
            }),
          )}
        />,
      );

      // 開かなくても「何を何件」が読める。打ち切った件数も黙らない。
      expect(
        screen.getByText(
          "絵の外から添えたもの：ボードの背景・別の絵から作ったもの 2 件（上限を超えた 3 件は添えていません）",
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("acme/web の話")).toBeInTheDocument();
      expect(screen.getByText("決済")).toBeInTheDocument();
      expect(screen.getByText("カードを登録する")).toBeInTheDocument();
      // いまの背景と同じなら、違うとは言わない。
      expect(screen.queryByText(/違うボードの背景/)).toBeNull();
    });

    // 背景を書き換えても引いた解釈は捨てない（ADR 0093）。古い背景で読んだと
    // 見分ける手掛かりはここだけ。
    it("結果に添えた背景がいまの背景と違えば、畳まずに言う", () => {
      render(
        <AnnotationDetail
          {...withResult("新しい背景", context({ premise: "古い背景" }))}
        />,
      );

      const note = screen.getByText(/いまとは違うボードの背景で読んだものです/);
      expect(note).toHaveTextContent(/読み直すかどうかは選べます/);
      expect(screen.getByText("古い背景")).toBeInTheDocument();
    });

    it("背景を書く前に読んだ結果なら、そう言う", () => {
      render(<AnnotationDetail {...withResult("新しい背景", context())} />);

      const note = screen.getByText(/ボードの背景を書く前に読んだものです/);
      // 打ち手の句は「違う背景で読んだ」ときと共通なので、こちらでも見る（#315 / #318）。
      expect(note).toHaveTextContent(/いまの背景で読み直すかどうかは選べます/);
      // 何も添えていないので、添えたものの見出しは出さない。
      expect(screen.queryByText(/絵の外から添えたもの/)).toBeNull();
    });

    it("何も添えず、背景も変わっていなければ何も出さない", () => {
      render(<AnnotationDetail {...withResult("", context())} />);

      expect(screen.queryByText(/絵の外から添えたもの/)).toBeNull();
      expect(screen.queryByText(/ボードの背景/)).toBeNull();
    });
  });

  // 作るものは無い、は LLM の答え（ADR 0103）。下書きの画面に回すと「1 件も
  // 選ばれていません」と出て、選べば作れるように読める。
  describe("作るものは無いという答え", () => {
    function withNothing() {
      const detailProps = props();
      const result: InterpretationResult = {
        summary: "感想のメモで、作るものは見当たりません",
        contentHash: "h",
        items: [],
        context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      };
      return {
        ...detailProps,
        interpretation: {
          ...detailProps.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                  granularity: "epic" as const,
                  result,
                },
              ],
              selectedId: 1,
            },
          },
        },
      };
    }

    it("summary と、そう読んだことと次の打ち手を出し、作成の口は出さない", () => {
      render(<AnnotationDetail {...withNothing()} />);

      expect(
        screen.getByText("感想のメモで、作るものは見当たりません"),
      ).toBeInTheDocument();
      expect(
        screen.getByText(
          "この絵から作るものは無い、と読みました。描き足したり囲み直したりしてから、絵解き直せます。",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /^GitHub (に|で)/ })).toBeNull();
      expect(screen.queryByText(/選ばれていません/)).toBeNull();
      expect(screen.queryByText(/作るもの（/)).toBeNull();
      // 読み直す口は残す。
      expect(screen.getByRole("button", { name: "絵解き直す" })).toBeEnabled();
    });
  });

  // 作成も更新も取り消せない（ADR 0009）。押した直後に何が起きたかが最初に目に
  // 入らないと、起きたことを確かめないまま次の操作に進む（#513）。
  describe("作成の結果", () => {
    const items: SyncItem[] = [
      {
        itemId: "PVTI_e1",
        kind: "epic",
        title: "ログイン基盤",
        body: "",
        localId: "e1",
        action: "updated",
        confirmed: true,
      },
      {
        itemId: "PVTI_i1",
        kind: "issue",
        title: "ログイン画面",
        body: "",
        localId: "i1",
        parentLocalId: "e1",
        action: "created",
        confirmed: true,
      },
    ];

    /**
     * 作成済みの注釈で、解釈から 1 回送り終えたところ。e1 は書き換え、i1 は新規。
     * `creation` を渡さなければ、結果はまだ出ていない（送る前）。
     */
    function afterSending(creation?: CreationState) {
      const detailProps = props();
      const result: InterpretationResult = {
        summary: "ログインの入口まわりを 1 つの epic として読みました",
        contentHash: "h",
        items: [
          {
            localId: "e1",
            kind: "epic",
            title: "ログイン基盤",
            body: "",
            previousItemId: "PVTI_e1",
          },
          {
            localId: "i1",
            kind: "issue",
            title: "ログイン画面",
            body: "",
            parentLocalId: "e1",
          },
        ],
        context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      };
      const creationStates: Record<string, CreationState> = {};
      if (creation) creationStates["frame-1"] = creation;
      return {
        ...detailProps,
        annotations: [
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "" as const,
            interpretationInput: "input-frame-1",
            state: "created" as const,
          },
        ],
        interpretation: {
          ...detailProps.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                  granularity: "" as const,
                  result,
                  created: creation?.status === "done" ? [creation.run] : undefined,
                },
              ],
              selectedId: 1,
            },
          },
        },
        creation: { ...detailProps.creation, states: creationStates },
      };
    }

    const done: CreationState = {
      status: "done",
      run: { runId: 9, createdAt: "2026-01-01T00:00:01Z", items },
    };

    /** a が b より前に描かれているか。 */
    function precedes(a: Element, b: Element): boolean {
      return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
    }

    // 下書きと案内は長い。結果を下書きの後ろに置くと、下までスクロールしないと
    // 件数も GitHub へのリンクも見えない。
    it("送った直後は、件数を案内と下書きより上に出す", () => {
      render(<AnnotationDetail {...afterSending(done)} />);

      const outcome = screen.getByText("1 件を作成し、1 件を更新しました。");
      expect(
        precedes(outcome, screen.getByText(/図形やつないでいない矢印、貼った画像/)),
      ).toBe(true);
      expect(
        precedes(
          outcome,
          screen.getByText("ログインの入口まわりを 1 つの epic として読みました"),
        ),
      ).toBe(true);
      expect(precedes(outcome, screen.getByText(/作るもの（/))).toBe(true);
    });

    // 作成の失敗も取り消せない操作の結果。成功と同じ場所に出す。
    it("送れなかったときも、失敗を案内と下書きより上に出す", () => {
      render(
        <AnnotationDetail
          {...afterSending({
            status: "error",
            failure: { message: "作成できませんでした", detail: "" },
          })}
        />,
      );

      const failure = screen.getByText(/作成できませんでした/);
      expect(
        precedes(failure, screen.getByText(/図形やつないでいない矢印、貼った画像/)),
      ).toBe(true);
      expect(precedes(failure, screen.getByText(/作るもの（/))).toBe(true);
    });

    // 書き換えたものを「作成した」と言うと、新しく作ったのか書き換えたのかを
    // 取り違える。**種類ごとに見る。** 片方だけ見ると、全部を同じ印にしても通る。
    it("書き換えた項目には「更新した」、作った項目には「作成した」と出す", () => {
      render(<AnnotationDetail {...afterSending(done)} />);

      const row = (ordinal: number) => {
        const el = screen
          .getByLabelText(`${ordinal} 件目のタイトル`)
          .closest(".draft-item");
        if (!(el instanceof HTMLElement)) throw new Error(`${ordinal} 件目の行が無い`);
        return within(el);
      };

      const updated = row(1);
      expect(updated.getByText("更新した", { selector: ".badge" })).toBeInTheDocument();
      expect(updated.queryByText("作成した", { selector: ".badge" })).toBeNull();
      expect(
        updated.getByText(
          "更新しました。選び直すと、同じ draft issue をもう一度書き換えます。",
        ),
      ).toBeInTheDocument();

      const created = row(2);
      expect(created.getByText("作成した", { selector: ".badge" })).toBeInTheDocument();
      expect(created.queryByText("更新した", { selector: ".badge" })).toBeNull();
      expect(
        created.getByText(
          "作成しました。選び直すと、作成した draft issue を書き換えます。",
        ),
      ).toBeInTheDocument();

      // 選び直したら、もう一度書き換えることを言う。
      fireEvent.click(screen.getByLabelText("1 件目を作成する"));
      expect(
        updated.getByText("更新した draft issue をもう一度書き換えます。"),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText("2 件目を作成する"));
      expect(
        created.getByText("作成した draft issue を書き換えます。"),
      ).toBeInTheDocument();
    });

    // 「選ばれていません」は失敗の言い方で、送り終えた状態に当てると押し直したく
    // なる（#513）。押せない理由として読み上げにも届く形で見る（ADR 0039）。
    it("送り終えたら、押せない理由は送り終えたことを言う", () => {
      render(<AnnotationDetail {...afterSending(done)} />);

      const create = screen.getByRole("button", { name: "GitHub に作成する" });
      expect(create).toBeDisabled();
      expect(create).toHaveAccessibleDescription(
        "選んだものは GitHub に送り終えました。",
      );
      expect(screen.queryByText(/選ばれていません/)).toBeNull();
    });

    // 結果を上に置いても、帯を押した位置が下書きの下なら見える範囲の外に出る。
    // **結果が変わったときだけ寄せる。** ほかの理由で描き直すたびに寄せると、
    // 結果を読み終えて下書きを見に行った人を引き戻す。
    it("結果が出たら結果まで寄せ、描き直しただけでは寄せない", () => {
      const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
      try {
        const { rerender } = render(
          <AnnotationDetail {...afterSending({ status: "running" })} />,
        );
        expect(scroll).not.toHaveBeenCalled();

        const doneProps = afterSending(done);
        rerender(<AnnotationDetail {...doneProps} />);
        expect(scroll).toHaveBeenCalledTimes(1);
        expect(scroll).toHaveBeenLastCalledWith({ block: "start" });
        expect(scroll.mock.contexts[0]).toHaveTextContent(
          "1 件を作成し、1 件を更新しました。",
        );

        rerender(<AnnotationDetail {...doneProps} stale />);
        expect(scroll).toHaveBeenCalledTimes(1);

        rerender(
          <AnnotationDetail
            {...afterSending({
              status: "error",
              failure: { message: "作成できませんでした", detail: "" },
            })}
          />,
        );
        expect(scroll).toHaveBeenCalledTimes(2);
        expect(scroll.mock.contexts[1]).toHaveTextContent(/作成できませんでした/);
      } finally {
        scroll.mockRestore();
      }
    });
  });

  // 手直ししたかを上に知らせる（#432）。離れる前と保存の前の確認は BoardPage が
  // 出すので、ここが知らせないと、手直しが確認なしに消える。
  describe("手直しの知らせ", () => {
    function withDraft() {
      const detailProps = props();
      const result: InterpretationResult = {
        summary: "s",
        contentHash: "h",
        items: [{ localId: "i1", kind: "issue", title: "ログイン画面", body: "" }],
        context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      };
      return {
        ...detailProps,
        interpretation: {
          ...detailProps.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                  granularity: "issue" as const,
                  result,
                },
              ],
              selectedId: 1,
            },
          },
        },
      };
    }

    it("手直ししたら知らせ、元に戻したら下ろし、外れるときも下ろす", () => {
      const detailProps = withDraft();
      const { unmount } = render(<AnnotationDetail {...detailProps} />);
      const reported = detailProps.creation.onDraftEdited;
      const title = screen.getByLabelText("1 件目のタイトル");

      fireEvent.change(title, { target: { value: "ログイン画面を作る" } });
      expect(reported).toHaveBeenLastCalledWith("frame-1", true);

      fireEvent.change(title, { target: { value: "ログイン画面" } });
      expect(reported).toHaveBeenLastCalledWith("frame-1", false);

      fireEvent.change(title, { target: { value: "直した" } });
      unmount();
      expect(reported).toHaveBeenLastCalledWith("frame-1", false);
    });
  });

  // 書き換えは前の内容を丸ごと置き換え、取り消せない（ADR 0125）。GitHub で
  // 直された内容を見せずに上書きさせない。
  describe("GitHub で直された項目の上書き", () => {
    const written: SyncItem = {
      itemId: "PVTI_e1",
      kind: "epic",
      title: "ログイン基盤",
      body: "前に書いた本文",
      localId: "e1",
      action: "created",
      confirmed: true,
    };

    function updating(creation?: CreationState) {
      const detailProps = props();
      const result: InterpretationResult = {
        summary: "ログインの入口まわりを読み直しました",
        contentHash: "h",
        items: [
          {
            localId: "e1",
            kind: "epic",
            title: "ログイン基盤の作り直し",
            body: "今回の本文",
            previousItemId: "PVTI_e1",
          },
        ],
        context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      };
      return {
        ...detailProps,
        annotations: [
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "" as const,
            interpretationInput: "input-frame-1",
            state: "changed" as const,
            items: [written],
          },
        ],
        interpretation: {
          ...detailProps.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  granularity: "" as const,
                  result,
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                },
              ],
              selectedId: 1,
            },
          },
        },
        creation: {
          ...detailProps.creation,
          states: creation
            ? { "frame-1": creation }
            : ({} as Record<string, CreationState>),
        },
      };
    }

    const stopped: CreationState = {
      status: "error",
      failure: { message: "作成できませんでした", detail: "" },
      editedOnGitHub: [
        {
          itemId: "PVTI_e1",
          title: "ログイン基盤",
          body: "GitHub で足した受け入れ条件",
          version: "v1",
        },
      ],
    };

    // 押す前から、何を書き換えるのかを控えとの差分で見せる。GitHub は読まない。
    it("書き換えるだけならボタンは「GitHub で更新する」で、前回書いた内容との差分を畳んで出す", () => {
      render(<AnnotationDetail {...updating()} />);

      expect(screen.getByRole("button", { name: "GitHub で更新する" })).toBeEnabled();
      const diff = screen
        .getByText("前回 etoki が書いた内容 → 今回送る内容")
        .closest("details");
      if (!(diff instanceof HTMLElement)) throw new Error("差分が無い");
      expect(diff).not.toHaveAttribute("open");
      // 畳んでいるあいだは組み立てない。長い本文を直すたびに全行を描き直さない。
      expect(within(diff).queryByText("前に書いた本文")).toBeNull();

      diff.setAttribute("open", "");
      fireEvent(diff, new Event("toggle"));
      expect(within(diff).getByText("前に書いた本文")).toBeInTheDocument();
      expect(within(diff).getByText("今回の本文")).toBeInTheDocument();
      expect(screen.queryByText(/GitHub で直されています/)).toBeNull();
    });

    // 書いたあとの状態の取り直しだけが失敗すると、畳み込みの控えは書く前のまま
    // 残る。選び直した項目には、直前に書いた内容との差分を出す。
    it("この下書きから書いた項目を選び直したら、畳み込みより書いた内容と比べる", () => {
      const base = updating();
      const sent: SyncItem = {
        ...written,
        title: "ログイン基盤の作り直し",
        body: "今回の本文",
        action: "updated",
      };
      const state = base.interpretation.states["frame-1"];
      const run = state?.runs[0];
      if (!state || !run) throw new Error("解釈が無い");
      render(
        <AnnotationDetail
          {...base}
          interpretation={{
            ...base.interpretation,
            states: {
              "frame-1": {
                ...state,
                runs: [
                  {
                    ...run,
                    created: [
                      { runId: 2, createdAt: "2026-01-02T00:00:00Z", items: [sent] },
                    ],
                  },
                ],
              },
            },
          }}
        />,
      );

      fireEvent.click(screen.getByLabelText("1 件目を作成する"));
      const diff = screen
        .getByText("前回 etoki が書いた内容 → 今回送る内容")
        .closest("details");
      if (!(diff instanceof HTMLElement)) throw new Error("差分が無い");
      diff.setAttribute("open", "");
      fireEvent(diff, new Event("toggle"));
      expect(within(diff).queryByText("前に書いた本文")).toBeNull();
    });

    // 書いた内容として読まないものを書いた run に置き、差分が畳み込みの控え
    // （前に書いた本文）と比べているかを見る。
    function renderWithCreated(sent: SyncItem, createdAt: string, lastSyncedAt: string) {
      const base = updating();
      const state = base.interpretation.states["frame-1"];
      const run = state?.runs[0];
      const annotation = base.annotations[0];
      if (!state || !run || !annotation) throw new Error("解釈が無い");
      render(
        <AnnotationDetail
          {...base}
          annotations={[{ ...annotation, lastSyncedAt }]}
          interpretation={{
            ...base.interpretation,
            states: {
              "frame-1": {
                ...state,
                runs: [{ ...run, created: [{ runId: 2, createdAt, items: [sent] }] }],
              },
            },
          }}
        />,
      );
      fireEvent.click(screen.getByLabelText("1 件目を作成する"));
      const diff = screen
        .getByText("前回 etoki が書いた内容 → 今回送る内容")
        .closest("details");
      if (!(diff instanceof HTMLElement)) throw new Error("差分が無い");
      diff.setAttribute("open", "");
      fireEvent(diff, new Event("toggle"));
      return diff;
    }

    it("この下書きのあとに別の解釈から書いていたら、畳み込みの控えと比べる", () => {
      const diff = renderWithCreated(
        { ...written, body: "この解釈から前に書いた本文", action: "updated" },
        "2026-01-02T00:00:00Z",
        "2026-01-03T00:00:00Z",
      );
      expect(within(diff).getByText("前に書いた本文")).toBeInTheDocument();
      expect(within(diff).queryByText("この解釈から前に書いた本文")).toBeNull();
    });

    it("届いたか分からない書き込みは、書いた内容として比べない", () => {
      const diff = renderWithCreated(
        {
          ...written,
          body: "届いたか分からない本文",
          action: "updated",
          confirmed: false,
        },
        "2026-01-02T00:00:00Z",
        "2026-01-01T00:00:00Z",
      );
      expect(within(diff).getByText("前に書いた本文")).toBeInTheDocument();
      expect(within(diff).queryByText("届いたか分からない本文")).toBeNull();
    });

    it("止まったら GitHub のいまの内容を開いて見せ、上書きを選ぶまで押させない", () => {
      const onCreate = vi.fn();
      const base = updating(stopped);
      render(<AnnotationDetail {...base} creation={{ ...base.creation, onCreate }} />);

      expect(screen.getByText(/GitHub で直されています/)).toBeInTheDocument();
      const edited = screen
        .getByText("GitHub のいまの内容 → 今回送る内容")
        .closest("details");
      if (!(edited instanceof HTMLElement)) throw new Error("GitHub との差分が無い");
      expect(edited).toHaveAttribute("open");
      expect(within(edited).getByText("GitHub で足した受け入れ条件")).toBeInTheDocument();

      const button = screen.getByRole("button", { name: "GitHub で更新する" });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(
        "GitHub で直された項目があります。上書きするか、選択を外してください。",
      );

      const overwrite = screen.getByLabelText("1 件目は GitHub の内容を上書きする");
      expect(overwrite).not.toBeChecked();
      fireEvent.click(overwrite);
      expect(button).toBeEnabled();

      fireEvent.click(button);
      expect(onCreate).toHaveBeenCalledTimes(1);
      const sent = onCreate.mock.calls[0]?.[2] as {
        items: { overwriteVersion?: string }[];
      };
      expect(sent.items[0]?.overwriteVersion).toBe("v1");
    });

    // #434。issue に変換された更新先へは書かない。選択を外すか新しく作るかを選ばせる。
    function unavailable(reason: "converted" | "deleted"): CreationState {
      return {
        status: "error",
        failure: { message: "作成できませんでした", detail: "" },
        unavailable: [{ itemId: "PVTI_e1", reason }],
      };
    }
    const unavailableReason =
      "GitHub で issue に変換されたか消された項目があります。選択を外すか、「新しく作る」に切り替えてください。";

    // 押したあとで届いた 409 を、開いている下書きに載せる。
    it("issue に変換されていたと止まったら、書き換えないと言い、新しく作るまで押させない", () => {
      const onCreate = vi.fn();
      const base = updating();
      const { rerender } = render(
        <AnnotationDetail {...base} creation={{ ...base.creation, onCreate }} />,
      );
      const stoppedBy = updating(unavailable("converted"));
      rerender(
        <AnnotationDetail
          {...stoppedBy}
          creation={{ ...stoppedBy.creation, onCreate }}
        />,
      );

      expect(
        screen.getByText(
          "GitHub で issue に変換されています。etoki は issue を書き換えません。",
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByText("選択を外すか、「新しく作る」に切り替えてください。"),
      ).toBeInTheDocument();
      // 書く相手が無いので、比べる差分も出さない。
      expect(screen.queryByText("前回 etoki が書いた内容 → 今回送る内容")).toBeNull();
      expect(screen.queryByText(/別に、draft issue をもう 1 つ作ります/)).toBeNull();

      const button = screen.getByRole("button", { name: "GitHub で更新する" });
      expect(button).toBeDisabled();
      expect(button).toHaveAccessibleDescription(unavailableReason);

      fireEvent.change(screen.getByLabelText("1 件目を更新するか新しく作るか"), {
        target: { value: "create" },
      });
      expect(
        screen.getByText("変換された issue とは別に、draft issue をもう 1 つ作ります。"),
      ).toBeInTheDocument();
      const create = screen.getByRole("button", { name: "GitHub に作成する" });
      expect(create).toBeEnabled();

      fireEvent.click(create);
      expect(onCreate).toHaveBeenCalledTimes(1);
      const sent = onCreate.mock.calls[0]?.[2] as {
        items: { previousItemId?: string }[];
      };
      expect(sent.items[0]?.previousItemId).toBeUndefined();
    });

    // 消えた更新先には残るものが無い。もう 1 つできるとは言わない。
    it("消えていたと止まったら、そう言い、外せば通す", () => {
      render(<AnnotationDetail {...updating(unavailable("deleted"))} />);

      expect(screen.getByText("GitHub から消えています。")).toBeInTheDocument();
      const button = screen.getByRole("button", { name: "GitHub で更新する" });
      expect(button).toHaveAccessibleDescription(unavailableReason);

      fireEvent.change(screen.getByLabelText("1 件目を更新するか新しく作るか"), {
        target: { value: "create" },
      });
      expect(screen.queryByText(/別に、draft issue をもう 1 つ作ります/)).toBeNull();
      expect(screen.getByRole("button", { name: "GitHub に作成する" })).toBeEnabled();
    });

    // 送らないなら何もできない。もう 1 つできるとは言わない。
    it("新しく作るに倒しても、選択を外したら、もう 1 つできるとは言わない", () => {
      render(<AnnotationDetail {...updating(unavailable("converted"))} />);

      fireEvent.change(screen.getByLabelText("1 件目を更新するか新しく作るか"), {
        target: { value: "create" },
      });
      const beside = "変換された issue とは別に、draft issue をもう 1 つ作ります。";
      expect(screen.getByText(beside)).toBeInTheDocument();
      fireEvent.click(screen.getByLabelText("1 件目を作成する"));
      expect(screen.queryByText(beside)).toBeNull();
    });

    // この下書きから送った項目は、作った ID の書き換えにしか送れない（ADR 0052）。
    // 「新しく作る」は選べないので、出口として言わない。
    it("この下書きから送った項目なら、選択を外すことだけを言う", () => {
      const base = updating(unavailable("converted"));
      const state = base.interpretation.states["frame-1"];
      const run = state?.runs[0];
      if (!state || !run) throw new Error("解釈が無い");
      const sent: SyncItem = {
        itemId: "PVTI_e1",
        kind: "epic",
        title: "ログイン基盤の作り直し",
        body: "今回の本文",
        localId: "e1",
        action: "updated",
        confirmed: true,
      };
      render(
        <AnnotationDetail
          {...base}
          interpretation={{
            ...base.interpretation,
            states: {
              "frame-1": {
                ...state,
                runs: [
                  {
                    ...run,
                    created: [
                      { runId: 1, createdAt: "2026-01-01T00:00:00Z", items: [sent] },
                    ],
                  },
                ],
              },
            },
          }}
        />,
      );

      fireEvent.click(screen.getByLabelText("1 件目を作成する"));
      expect(screen.getByText("選択を外してください。")).toBeInTheDocument();
      expect(screen.queryByLabelText("1 件目を更新するか新しく作るか")).toBeNull();
    });

    it("選択を外したら、送らないと言う", () => {
      render(<AnnotationDetail {...updating(unavailable("converted"))} />);

      fireEvent.click(screen.getByLabelText("1 件目を作成する"));
      expect(screen.getByText("選択を外したので送りません。")).toBeInTheDocument();
      expect(screen.queryByText(unavailableReason)).toBeNull();
    });
  });

  // LLM が取りこぼした項目を足し、つなぎ違えた親を直す（#436）。どちらも
  // 絵解き直さずに下書きで済ませる。
  describe("項目を足す・親の epic を付け替える", () => {
    function withDraft({
      granularity = "epic",
      items = [
        { localId: "e1", kind: "epic" as const, title: "ログイン基盤", body: "" },
        { localId: "e2", kind: "epic" as const, title: "決済", body: "" },
        {
          localId: "i1",
          kind: "issue" as const,
          title: "ログイン画面",
          body: "",
          parentLocalId: "e1",
        },
      ],
      saving = false,
    }: {
      granularity?: "epic" | "issue";
      items?: InterpretationResult["items"];
      saving?: boolean;
    } = {}) {
      const detailProps = props();
      const result: InterpretationResult = {
        summary: "s",
        contentHash: "h",
        items,
        context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      };
      return {
        ...detailProps,
        annotations: [
          {
            id: "frame-1",
            name: "ログイン",
            granularity,
            interpretationInput: "input-frame-1",
            state: "uncreated" as const,
          },
        ],
        interpretation: {
          ...detailProps.interpretation,
          states: {
            "frame-1": {
              running: false,
              runs: [
                {
                  id: 1,
                  at: "2026-01-01T00:00:00Z",
                  granularity,
                  result,
                  jobId: "job-1",
                  basis: { input: "input-frame-1" },
                },
              ],
              selectedId: 1,
            },
          },
        },
        creation: { ...detailProps.creation, saving },
      };
    }

    // ordinal は画面に並ぶ順で振る（e1 → i1 → e2）。i1 が 2 件目、e2 が 3 件目。
    const sentItems = (
      onCreate: ComponentProps<typeof AnnotationDetail>["creation"]["onCreate"],
    ) => {
      const call = vi.mocked(onCreate).mock.calls.at(-1);
      if (call === undefined) throw new Error("送られていない");
      return call[2].items;
    };

    it("足した項目は新規の issue として末尾に並び、タイトルに焦点が入り、送ると載る", () => {
      const detailProps = withDraft();
      render(<AnnotationDetail {...detailProps} />);

      fireEvent.click(screen.getByRole("button", { name: "項目を足す" }));

      const title = screen.getByLabelText("4 件目のタイトル");
      expect(title).toHaveFocus();
      expect(title).toHaveValue("");
      expect(screen.getByLabelText("4 件目を作成する")).toBeChecked();
      // 中身が空のままでは作らせない。
      expect(screen.getByRole("button", { name: "GitHub に作成する" })).toBeDisabled();

      fireEvent.change(title, { target: { value: "パスワード再設定" } });
      fireEvent.click(screen.getByRole("button", { name: "GitHub に作成する" }));

      const added = sentItems(detailProps.creation.onCreate).find(
        (it) => it.title === "パスワード再設定",
      );
      expect(added).toEqual({
        localId: "added-1",
        kind: "issue",
        title: "パスワード再設定",
        body: "",
      });
    });

    it("取り除けるのは足した項目だけで、取り除くと焦点を「項目を足す」へ戻す", () => {
      render(<AnnotationDetail {...withDraft()} />);
      expect(screen.queryByRole("button", { name: /を取り除く$/ })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "項目を足す" }));
      const remove = screen.getByRole("button", { name: "4 件目を取り除く" });
      expect(screen.getAllByRole("button", { name: /を取り除く$/ })).toHaveLength(1);

      fireEvent.click(remove);
      expect(screen.queryByLabelText("4 件目のタイトル")).toBeNull();
      expect(screen.getByRole("button", { name: "項目を足す" })).toHaveFocus();
    });

    it("親の epic を選び直すと、送る親が変わる。「なし」なら親なしで送る", () => {
      const detailProps = withDraft();
      render(<AnnotationDetail {...detailProps} />);
      const parent = screen.getByLabelText("2 件目の親の epic");
      expect(parent).toHaveValue("draft:e1");
      // 候補は「なし」と epic すべて。
      expect(
        within(parent)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual(["なし", "ログイン基盤（1 件目）", "決済（3 件目）"]);
      // epic には親の欄を出さない。
      expect(screen.queryByLabelText("1 件目の親の epic")).toBeNull();

      fireEvent.change(parent, { target: { value: "draft:e2" } });
      fireEvent.click(screen.getByRole("button", { name: "GitHub に作成する" }));
      expect(
        sentItems(detailProps.creation.onCreate).find((it) => it.localId === "i1"),
      ).toMatchObject({ parentLocalId: "e2" });

      // 項目は e2 の下へ移って描き直される。焦点は同じ項目の親の欄に戻す。
      const moved = screen.getByLabelText("2 件目の親の epic");
      expect(moved).toHaveFocus();
      fireEvent.change(moved, { target: { value: "" } });
      expect(screen.getByLabelText("2 件目の親の epic")).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "GitHub に作成する" }));
      expect(
        sentItems(detailProps.creation.onCreate).find((it) => it.localId === "i1"),
      ).not.toHaveProperty("parentLocalId");
    });

    // 選んだ epic を勝手に選び直さない（ADR 0052）。親なしで作られることを出す。
    it("選択の外れた epic も候補に出し、選ぶと親なしで作られると言う", () => {
      render(<AnnotationDetail {...withDraft()} />);
      fireEvent.click(screen.getByLabelText("3 件目を作成する"));
      expect(screen.getByLabelText("3 件目を作成する")).not.toBeChecked();

      fireEvent.change(screen.getByLabelText("2 件目の親の epic"), {
        target: { value: "draft:e2" },
      });

      expect(screen.getByLabelText("2 件目の親の epic")).toHaveValue("draft:e2");
      expect(screen.getByLabelText("3 件目を作成する")).not.toBeChecked();
      expect(
        screen.getByText("epic に属さない issue として作られます。"),
      ).toBeInTheDocument();
    });

    // GitHub にある epic も親に選べ、書き換えずに itemId で送る（ADR 0134）。
    // 選んだ子は「epic に属さない issue」ではなく、その epic のまとまりに並ぶ。
    it("GitHub にある epic を親に選ぶと、itemId で送り、その epic の下に並べる", () => {
      const base = withDraft();
      const detailProps = {
        ...base,
        annotations: base.annotations.map((a) => ({
          ...a,
          state: "created" as const,
          items: [
            {
              itemId: "PVTI_g",
              kind: "epic" as const,
              title: "既存の基盤",
              body: "",
              localId: "e0",
              action: "created" as const,
              confirmed: true,
            },
          ],
        })),
      };
      render(<AnnotationDetail {...detailProps} />);
      const parent = screen.getByLabelText("2 件目の親の epic");
      expect(
        within(parent)
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toEqual([
        "なし",
        "ログイン基盤（1 件目）",
        "決済（3 件目）",
        "既存の基盤（GitHub にある）",
      ]);

      fireEvent.change(parent, { target: { value: "github:PVTI_g" } });
      expect(screen.getByLabelText("2 件目の親の epic")).toHaveValue("github:PVTI_g");
      expect(
        screen.getByText("GitHub にある epic「既存の基盤」（書き換えません）"),
      ).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "GitHub に作成する" }));
      const sent = sentItems(detailProps.creation.onCreate).find(
        (it) => it.localId === "i1",
      );
      expect(sent).toMatchObject({ parentItemId: "PVTI_g" });
      expect(sent).not.toHaveProperty("parentLocalId");
    });

    it("epic が 1 件も無ければ親の欄を出さない", () => {
      render(
        <AnnotationDetail
          {...withDraft({
            granularity: "issue",
            items: [{ localId: "i1", kind: "issue", title: "ログイン画面", body: "" }],
          })}
        />,
      );

      expect(screen.queryByLabelText("1 件目の親の epic")).toBeNull();
    });

    it("足した項目を種別で epic にすると、ほかの issue の親の候補に並ぶ", () => {
      render(<AnnotationDetail {...withDraft()} />);
      fireEvent.click(screen.getByRole("button", { name: "項目を足す" }));
      fireEvent.change(screen.getByLabelText("4 件目のタイトル"), {
        target: { value: "通知" },
      });
      fireEvent.change(screen.getByLabelText("4 件目の種別"), {
        target: { value: "epic" },
      });
      // epic のまとまりへ移って描き直される。焦点は同じ項目の種別の欄に戻す。
      expect(screen.getByLabelText("4 件目の種別")).toHaveFocus();

      expect(
        within(screen.getByLabelText("2 件目の親の epic"))
          .getAllByRole("option")
          .map((o) => o.textContent),
      ).toContain("通知（4 件目）");
    });

    it("保存中は足す・取り除く・親を止め、理由を本文で結ぶ", () => {
      const detailProps = withDraft();
      const { rerender } = render(<AnnotationDetail {...detailProps} />);
      fireEvent.click(screen.getByRole("button", { name: "項目を足す" }));

      rerender(
        <AnnotationDetail
          {...detailProps}
          creation={{ ...detailProps.creation, saving: true }}
        />,
      );

      const reason = "保存が終わるまで下書きは直せません。";
      for (const control of [
        screen.getByRole("button", { name: "項目を足す" }),
        screen.getByRole("button", { name: "4 件目を取り除く" }),
        screen.getByLabelText("2 件目の親の epic"),
      ]) {
        expect(control).toBeDisabled();
        expect(control).toHaveAccessibleDescription(reason);
      }
    });

    it("作成中は作成が終わるまでと言う", () => {
      const detailProps = withDraft();
      render(
        <AnnotationDetail
          {...detailProps}
          creation={{
            ...detailProps.creation,
            states: { "frame-1": { status: "running" } },
          }}
        />,
      );

      const add = screen.getByRole("button", { name: "項目を足す" });
      expect(add).toBeDisabled();
      expect(add).toHaveAccessibleDescription("作成が終わるまで下書きは直せません。");
    });

    it("止めていないときは理由を出さない", () => {
      render(<AnnotationDetail {...withDraft()} />);

      const add = screen.getByRole("button", { name: "項目を足す" });
      expect(add).toBeEnabled();
      expect(screen.queryByText(/下書きは直せません/)).toBeNull();
    });
  });
});
