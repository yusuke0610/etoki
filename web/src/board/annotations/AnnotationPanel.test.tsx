import { fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import { AnnotationPanel } from "./AnnotationPanel";

function props(): ComponentProps<typeof AnnotationPanel> {
  return {
    annotations: [
      {
        id: "frame-1",
        name: "ログイン",
        granularity: "epic",
        interpretationInput: "input-frame-1",
        state: "changed",
      },
    ],
    detached: [],
    frames: {
      markable: [],
      unmarkable: [],
      canvasIds: ["frame-1"],
      selectedIds: [],
      metas: null,
      names: null,
      onMark: vi.fn(),
      onUnmark: vi.fn(),
    },
    listed: true,
    runs: { states: {}, onLoad: vi.fn() },
    resolution: { states: {}, onResolve: vi.fn() },
    withResult: new Set(),
    stale: false,
    projectLink: null,
    onOpenDetail: vi.fn(),
    onOpenGuide: vi.fn(),
  };
}

describe("AnnotationPanel", () => {
  // カードはボタン 1 つ。名前は注釈の見出しだけにし、状態と要約は説明として
  // 結ぶ。全部を名前にすると、名前で引く読み上げと E2E の両方で長すぎる。
  it("カードを押すと詳細を開き、状態と要約は説明として読める", () => {
    const panelProps = props();
    render(<AnnotationPanel {...panelProps} />);

    const card = screen.getByRole("button", { name: "ログイン" });
    expect(card).toHaveAccessibleDescription("変更あり 粒度 epic · 種別 未指定");

    fireEvent.click(card);
    expect(panelProps.onOpenDetail).toHaveBeenCalledWith("frame-1");
  });

  // キャンバスに無い注釈も詳細で GitHub にあるものや履歴を読めるようにする。
  // 押せないのは詳細の「キャンバスで見る」のほう（ADR 0022）。
  it("キャンバスに無い注釈のカードも押せ、そのことを畳まずに出す", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        frames={{ ...panelProps.frames, canvasIds: [] }}
      />,
    );

    expect(screen.getByRole("button", { name: "ログイン" })).toBeEnabled();
    expect(
      screen.getByText(
        "このフレームはキャンバスにありません。保存すると一覧からも消えます。",
      ),
    ).toBeInTheDocument();
  });

  // 開き直しても結果は残る（ADR 0147）。詳細を開かなくても在ることが分かる。
  // 切れると: 戻った結果に気づかず、同じ絵をもう一度払って絵解く。
  it("絵解いた結果がある絵のカードにだけ、そのことを出す。状態は変えない", () => {
    const { rerender } = render(<AnnotationPanel {...props()} />);
    expect(screen.queryByText("絵解いた結果があります。")).toBeNull();

    rerender(<AnnotationPanel {...props()} withResult={new Set(["frame-1"])} />);
    expect(screen.getByText("絵解いた結果があります。")).toBeInTheDocument();
    expect(screen.getByText("変更あり")).toBeInTheDocument();

    rerender(<AnnotationPanel {...props()} withResult={new Set(["frame-2"])} />);
    expect(screen.queryByText("絵解いた結果があります。")).toBeNull();
  });

  // フレームを選んでいないときの案内から、使い方へ渡す（ADR 0094）。
  // 切れると: 何を選べばよいか分からない人が最初に見る文から、手順へ辿れない。
  it("フレームを選んでいなければ、使い方を開くボタンを出す", () => {
    const panelProps = props();
    render(<AnnotationPanel {...panelProps} />);

    fireEvent.click(screen.getByRole("button", { name: "使い方を見る" }));

    expect(panelProps.onOpenGuide).toHaveBeenCalledTimes(1);
  });

  // #517: 詳細で選び直した値はキャンバスに書かれる。カードもキャンバスの値を
  // 出す。3 状態のバッジは保存済みの判定のまま。
  // 切れると: 選んだ粒度・種別・名前が、保存するまでカードに出ない。
  it("名前と粒度・種別は、キャンバスの値を出す", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        frames={{
          ...panelProps.frames,
          metas: { "frame-1": { granularity: "issue", kind: "er" } },
          names: { "frame-1": "サインイン" },
        }}
      />,
    );

    expect(
      screen.getByRole("button", { name: "サインイン" }),
    ).toHaveAccessibleDescription("変更あり 粒度 issue · 種別 ER 図");
  });

  // 種別を「指定なし」に戻したら、保存済みの種別ではなく「未指定」を出す。
  // 切れると: キャンバスで種別を外しても、カードに前の種別が残る。
  it("キャンバスで種別を外したら、保存済みの種別を出さない", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        annotations={[{ ...panelProps.annotations[0]!, kind: "sequence" }]}
        frames={{ ...panelProps.frames, metas: { "frame-1": { granularity: "epic" } } }}
      />,
    );

    expect(screen.getByRole("button", { name: "ログイン" })).toHaveAccessibleDescription(
      "変更あり 粒度 epic · 種別 未指定",
    );
  });

  // 名前の無い注釈は、キャンバスの名前を空にしても一覧の位置で採番する。
  it("キャンバスで名前を消したら、一覧の番号で出す", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        frames={{ ...panelProps.frames, names: { "frame-1": "" } }}
      />,
    );

    expect(screen.getByRole("button", { name: "絵1" })).toBeInTheDocument();
  });

  // #517: 絵にしたばかりの注釈は保存するまで一覧に出ない。数と、並ぶ条件を言う。
  // 切れると: 絵にできたのかがパネルから読めない。
  it("保存していない絵があれば、数と並ぶ条件を出す", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        frames={{
          ...panelProps.frames,
          metas: {
            "frame-1": { granularity: "epic" },
            "frame-2": { granularity: "" },
            "frame-3": { granularity: "issue" },
          },
        }}
      />,
    );

    expect(
      screen.getByText("保存していない絵が 2 件あります。保存するとここに並びます。"),
    ).toBeInTheDocument();
  });

  // 一覧が空でも、保存していない絵があれば「保存済みの絵はありません」の代わりに
  // 数を出す。保存済みの一覧に在るものは数えない。
  it("一覧が空なら、保存済みの絵が無いことの代わりに数を出す", () => {
    const panelProps = props();
    const { rerender } = render(
      <AnnotationPanel
        {...panelProps}
        annotations={[]}
        frames={{ ...panelProps.frames, metas: {} }}
      />,
    );
    expect(screen.getByText("保存済みの絵はありません。")).toBeInTheDocument();

    rerender(
      <AnnotationPanel
        {...panelProps}
        annotations={[]}
        frames={{ ...panelProps.frames, metas: { "frame-2": { granularity: "" } } }}
      />,
    );
    expect(screen.queryByText("保存済みの絵はありません。")).not.toBeInTheDocument();
    expect(
      screen.getByText("保存していない絵が 1 件あります。保存するとここに並びます。"),
    ).toBeInTheDocument();
  });

  // 一覧を引けるまでの空の一覧は「保存済みの絵が無い」ではなく「まだ分からない」。
  // 保存済みの絵まで保存していない絵として数えない（#546）。
  // 切れると: 開いた直後や一覧の取得に失敗したとき、何も変えていないのに
  // 「保存していない絵が N 件あります」と出る。
  it("保存済みの一覧を引けるまでは、保存していない絵を数えない", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        annotations={[]}
        listed={false}
        frames={{ ...panelProps.frames, metas: { "frame-1": { granularity: "" } } }}
      />,
    );

    expect(screen.queryByText(/保存していない絵が/)).not.toBeInTheDocument();
  });
  // 種別と親を設定できていない項目は、詳細を開かなくても見えるところに出す
  // （ADR 0139）。**記録していない項目（省略）と設定し終えた項目は数えない。**
  // 切れると: GitHub に種別の無い draft issue があるのに、カードはふつうの
  // 「作成済み」のまま並ぶ。
  it("種別と親を設定できていない項目の件数をカードに出す", () => {
    const panelProps = props();
    const item = {
      kind: "issue" as const,
      title: "t",
      body: "",
      localId: "i1",
      action: "created" as const,
      confirmed: true,
    };
    render(
      <AnnotationPanel
        {...panelProps}
        annotations={[
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "epic",
            interpretationInput: "input-frame-1",
            state: "created",
            items: [
              { ...item, itemId: "PVTI_a", fieldsSet: false },
              { ...item, itemId: "PVTI_b", fieldsSet: true },
              { ...item, itemId: "PVTI_c" },
              { ...item, itemId: "PVTI_d", fieldsSet: false },
            ],
          },
        ]}
      />,
    );

    expect(
      screen.getByText("種別と親を設定できていない項目が 2 件あります。"),
    ).toBeInTheDocument();
  });

  it("設定し終えていれば、種別と親のことは言わない", () => {
    const panelProps = props();
    render(
      <AnnotationPanel
        {...panelProps}
        annotations={[
          {
            id: "frame-1",
            name: "ログイン",
            granularity: "epic",
            interpretationInput: "input-frame-1",
            state: "created",
            items: [
              {
                itemId: "PVTI_a",
                kind: "issue",
                title: "t",
                body: "",
                localId: "i1",
                action: "created",
                confirmed: true,
                fieldsSet: true,
              },
            ],
          },
        ]}
      />,
    );

    expect(screen.queryByText(/種別と親を設定できていない/)).not.toBeInTheDocument();
  });
});
