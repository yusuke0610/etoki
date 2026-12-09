import { describe, expect, it } from "vitest";

import type { Failure } from "../../api/errorMessage";
import type {
  CreatedRun,
  Granularity,
  InterpretationResult,
  SyncItem,
} from "../../api/types";
import { createGenerations } from "../generation";
import {
  addInterpretation,
  cancelFailed,
  cancelInterpretation,
  emptyInterpretation,
  failInterpretation,
  interpretationOrderLabel,
  MAX_INTERPRETATIONS,
  recordCreated,
  selectedInterpretation,
  selectInterpretation,
  startCancel,
  startInterpretation,
  trackJob,
  type InterpretationRun,
} from "./interpretationHistory";

/** 作成の応答 1 回ぶん。前提の run（ADR 0122）を見ないテストは ID を気にしない。 */
function createdRun(items: SyncItem[], runId = 1): CreatedRun {
  return { runId, createdAt: "2026-01-01T00:00:00Z", items };
}

function run(id: number, granularity: Granularity = ""): InterpretationRun {
  return {
    id,
    at: `2026-08-26T0${id}:00:00.000Z`,
    granularity,
    result: interpretation(`要約 ${id}`),
  };
}

function interpretation(summary: string): InterpretationResult {
  return {
    summary,
    contentHash: "h1",
    items: [],
    context: { premise: "", otherItems: [], omittedOtherItems: 0 },
  };
}

const failure: Failure = { message: "絵解きできませんでした", detail: "" };

describe("解釈の履歴", () => {
  it("解釈が返ると先頭に積まれ、それが選ばれる", () => {
    const state = addInterpretation(emptyInterpretation, run(1));

    expect(state.runs).toHaveLength(1);
    expect(state.selectedId).toBe(1);
    expect(state.running).toBe(false);
    expect(selectedInterpretation(state)?.result.summary).toBe("要約 1");
  });

  // 引き直した直後に前の結果が出ていると、押した操作と画面が食い違う。
  it("引き直すと新しいほうが選ばれ、前のものも残る", () => {
    const first = addInterpretation(emptyInterpretation, run(1));
    const second = addInterpretation(first, run(2));

    expect(second.runs.map((r) => r.id)).toEqual([2, 1]);
    expect(second.selectedId).toBe(2);
  });

  it("選び直すと前の結果を見られる", () => {
    const state = selectInterpretation(
      addInterpretation(addInterpretation(emptyInterpretation, run(1)), run(2)),
      1,
    );

    expect(selectedInterpretation(state)?.result.summary).toBe("要約 1");
  });

  // 落ちた解釈を選べると、何も表示できないのに「選ばれている」状態になる。
  it("残っていない id は選べない", () => {
    const state = addInterpretation(emptyInterpretation, run(1));

    expect(selectInterpretation(state, 999)).toBe(state);
  });

  it("上限を超えたら古いほうから落ちる", () => {
    let state = emptyInterpretation;
    for (let i = 1; i <= MAX_INTERPRETATIONS + 2; i++) {
      state = addInterpretation(state, run(i));
    }

    expect(state.runs).toHaveLength(MAX_INTERPRETATIONS);
    expect(state.runs.at(0)?.id).toBe(MAX_INTERPRETATIONS + 2);
    expect(state.runs.at(-1)?.id).toBe(3);
  });

  // 走っているあいだも前の結果を読めるようにする。消えるなら、引き直しは
  // 「失うかもしれない」操作になる。
  it("解釈中も前の結果は残る", () => {
    const state = startInterpretation(addInterpretation(emptyInterpretation, run(1)));

    expect(state.running).toBe(true);
    expect(selectedInterpretation(state)?.result.summary).toBe("要約 1");
  });

  it("失敗しても前の結果は残る", () => {
    const state = failInterpretation(
      startInterpretation(addInterpretation(emptyInterpretation, run(1))),
      failure,
    );

    expect(state.running).toBe(false);
    expect(state.failure).toBe(failure);
    expect(selectedInterpretation(state)?.result.summary).toBe("要約 1");
  });

  it("成功すると前の失敗は消える", () => {
    const state = addInterpretation(
      failInterpretation(emptyInterpretation, failure),
      run(1),
    );

    expect(state.failure).toBeUndefined();
  });

  it("実行時の粒度を持ち回る", () => {
    const state = addInterpretation(emptyInterpretation, run(1, "epic"));

    expect(selectedInterpretation(state)?.granularity).toBe("epic");
  });

  it("並び順のラベルは新しい順で付く", () => {
    expect(interpretationOrderLabel(0)).toBe("最新");
    expect(interpretationOrderLabel(2)).toBe("2 つ前");
  });
});

/**
 * 世代の無効化と履歴の追加が噛み合うことを固定する。
 *
 * 履歴は「返ってきたものを積む」だけなので、**捨てるべき応答を捨てる責任は
 * 世代側にある。** 保存が `invalidateAll` を呼んだ後に古い応答が届いても、
 * 積まないことをここで見る。切れると、保存で捨てたはずの解釈が履歴として
 * 復活する（いまの内容を解釈したものだと誤読される）。
 */
describe("世代との噛み合わせ", () => {
  it("保存で無効にした解釈は積まれない", () => {
    const generations = createGenerations();
    const gen = generations.start("a1");

    generations.invalidateAll();

    let state = emptyInterpretation;
    if (generations.isCurrent("a1", gen)) {
      state = addInterpretation(state, run(gen));
    }

    expect(state.runs).toEqual([]);
  });

  it("無効になっていない解釈は積まれる", () => {
    const generations = createGenerations();
    const gen = generations.start("a1");

    let state = emptyInterpretation;
    if (generations.isCurrent("a1", gen)) {
      state = addInterpretation(state, run(gen));
    }

    expect(state.runs.map((r) => r.id)).toEqual([gen]);
  });
});

function syncItem(localId: string, itemId: string): SyncItem {
  return {
    itemId,
    kind: "issue",
    title: localId,
    body: "",
    localId,
    action: "created",
    confirmed: true,
  };
}

// 作ったものは、その解釈に結びつけて持つ（ADR 0052）。下書きは解釈を選び
// 直すと作り直されるので、下書きの中だけに持つと、戻ってきたときに作成済みの
// 項目が全部選ばれた状態に戻り、押せば重複する。
describe("作ったものの記録", () => {
  it("作った解釈にだけ、作成の回ごとに積まれる", () => {
    let state = addInterpretation(addInterpretation(emptyInterpretation, run(1)), run(2));
    state = recordCreated(state, 1, createdRun([syncItem("e1", "PVTI_a")]));
    state = recordCreated(state, 1, createdRun([syncItem("i1", "PVTI_b")]));

    expect(state.runs.find((r) => r.id === 1)?.created).toEqual([
      createdRun([syncItem("e1", "PVTI_a")]),
      createdRun([syncItem("i1", "PVTI_b")]),
    ]);
    expect(state.runs.find((r) => r.id === 2)?.created).toBeUndefined();
  });

  // 上限で落ちた解釈には、画面から作れない。無いものに積んだことにしない。
  it("落ちた解釈を指したら何もしない", () => {
    const state = addInterpretation(emptyInterpretation, run(1));

    expect(recordCreated(state, 99, createdRun([syncItem("e1", "PVTI_a")]))).toBe(state);
  });

  it("選択は動かさない", () => {
    let state = addInterpretation(addInterpretation(emptyInterpretation, run(1)), run(2));
    state = recordCreated(state, 1, createdRun([syncItem("e1", "PVTI_a")]));

    expect(state.selectedId).toBe(2);
  });
});

// 取り消しは、走っているジョブが分かっているときだけ出す（#330）。始める途中で
// 取り消せると、押し直したときに同じジョブが返る仕組みと競合する。
describe("走っているジョブ", () => {
  it("始めた時点ではジョブは分からず、分かってから持つ", () => {
    const started = startInterpretation(emptyInterpretation);
    expect(started.jobId).toBeUndefined();

    expect(trackJob(started, "job-1").jobId).toBe("job-1");
  });

  it("結果が返るか失敗すると、ジョブは手放す", () => {
    const tracked = trackJob(startInterpretation(emptyInterpretation), "job-1");

    expect(addInterpretation(tracked, run(1)).jobId).toBeUndefined();
    expect(failInterpretation(tracked, failure).jobId).toBeUndefined();
  });

  it("押し直すと、前のジョブは手放してから始める", () => {
    const tracked = trackJob(startInterpretation(emptyInterpretation), "job-1");

    expect(startInterpretation(tracked).jobId).toBeUndefined();
  });

  // 取り消しは失敗ではない。失敗の帯を出さず、前の結果と選択は残す。
  it("取り消すと走るのをやめ、失敗にはせず、前の結果は残す", () => {
    let state = addInterpretation(emptyInterpretation, run(1));
    state = trackJob(startInterpretation(state), "job-2");

    const cancelled = cancelInterpretation(state);
    expect(cancelled.running).toBe(false);
    expect(cancelled.jobId).toBeUndefined();
    expect(cancelled.failure).toBeUndefined();
    expect(cancelled.runs.map((r) => r.id)).toEqual([1]);
    expect(cancelled.selectedId).toBe(1);
  });
});

// 取り消しを送っても、サーバーが受けたと分かるまでは走っている扱いのまま。
describe("取り消しの返事", () => {
  it("返事を待つあいだは走ったまま、取り消し中にする", () => {
    const state = startCancel(
      trackJob(startInterpretation(emptyInterpretation), "job-1"),
    );

    expect(state.running).toBe(true);
    expect(state.jobId).toBe("job-1");
    expect(state.cancelling).toBe(true);
  });

  it("取り消せなかったら、走ったまま理由を出す", () => {
    const pending = startCancel(
      trackJob(startInterpretation(emptyInterpretation), "job-1"),
    );
    const state = cancelFailed(pending, failure);

    expect(state.running).toBe(true);
    expect(state.jobId).toBe("job-1");
    expect(state.cancelling).toBe(false);
    expect(state.failure).toBe(failure);
  });
});
