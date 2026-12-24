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
  keepUnchanged,
  MAX_INTERPRETATIONS,
  hasUsableResult,
  recordCreated,
  restoreInterpretations,
  selectedInterpretation,
  sameBasis,
  selectInterpretation,
  startCancel,
  startInterpretation,
  trackJob,
  type InterpretationBasis,
  type InterpretationRun,
} from "./interpretationHistory";

/** 作成の応答 1 回ぶん。前提の run（ADR 0122）を見ないテストは ID を気にしない。 */
function createdRun(items: SyncItem[], runId = 1): CreatedRun {
  return { runId, createdAt: "2026-01-01T00:00:00Z", items };
}

// 読んだ入力。比べる 2 つを同じ値から組めるよう、既定を 1 つに決めておく。
const BASIS: InterpretationBasis = { input: "in-1", image: "img-1" };

function run(
  id: number,
  granularity: Granularity = "",
  basis: InterpretationBasis = BASIS,
): InterpretationRun {
  return {
    id,
    jobId: `job-${id}`,
    at: `2026-08-26T0${id}:00:00.000Z`,
    granularity,
    result: interpretation(`要約 ${id}`),
    basis,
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

    expect(trackJob(started, "job-1", BASIS).jobId).toBe("job-1");
  });

  it("結果が返るか失敗すると、ジョブは手放す", () => {
    const tracked = trackJob(startInterpretation(emptyInterpretation), "job-1", BASIS);

    expect(addInterpretation(tracked, run(1)).jobId).toBeUndefined();
    expect(failInterpretation(tracked, failure).jobId).toBeUndefined();
  });

  it("押し直すと、前のジョブは手放してから始める", () => {
    const tracked = trackJob(startInterpretation(emptyInterpretation), "job-1", BASIS);

    expect(startInterpretation(tracked).jobId).toBeUndefined();
  });

  // 取り消しは失敗ではない。失敗の帯を出さず、前の結果と選択は残す。
  it("取り消すと走るのをやめ、失敗にはせず、前の結果は残す", () => {
    let state = addInterpretation(emptyInterpretation, run(1));
    state = trackJob(startInterpretation(state), "job-2", BASIS);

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
      trackJob(startInterpretation(emptyInterpretation), "job-1", BASIS),
    );

    expect(state.running).toBe(true);
    expect(state.jobId).toBe("job-1");
    expect(state.cancelling).toBe(true);
  });

  it("取り消せなかったら、走ったまま理由を出す", () => {
    const pending = startCancel(
      trackJob(startInterpretation(emptyInterpretation), "job-1", BASIS),
    );
    const state = cancelFailed(pending, failure);

    expect(state.running).toBe(true);
    expect(state.jobId).toBe("job-1");
    expect(state.cancelling).toBe(false);
    expect(state.failure).toBe(failure);
  });
});

// 保存のあと、入力が変わっていない解釈だけを残す（ADR 0123、#510）。
describe("入力が同じか", () => {
  it("文字側と画像の両方が同じときだけ同じ", () => {
    expect(sameBasis(BASIS, { input: "in-1", image: "img-1" })).toBe(true);
    expect(sameBasis(BASIS, { input: "in-2", image: "img-1" })).toBe(false);
    expect(sameBasis(BASIS, { input: "in-1", image: "img-2" })).toBe(false);
  });

  it("画像なしで読んだものは、いまも画像が無いときだけ同じ", () => {
    const textOnly = { input: "in-1", image: null };
    expect(sameBasis(textOnly, { input: "in-1", image: null })).toBe(true);
    expect(sameBasis(textOnly, BASIS)).toBe(false);
  });

  // 書き出せなかった画像は、何だったかを知らない。同じと読まない。
  it("どちらかの画像を知らなければ、同じとは読まない", () => {
    expect(sameBasis({ input: "in-1" }, { input: "in-1" })).toBe(false);
    expect(sameBasis({ input: "in-1" }, BASIS)).toBe(false);
    expect(sameBasis(BASIS, { input: "in-1" })).toBe(false);
    expect(sameBasis(BASIS, undefined)).toBe(false);
    expect(sameBasis(undefined, BASIS)).toBe(false);
  });
});

describe("保存のあとに残すもの", () => {
  const changed: InterpretationBasis = { input: "in-2", image: "img-1" };

  it("入力が変わっていなければ、結果も選択も作ったものも残す", () => {
    let state = addInterpretation(addInterpretation(emptyInterpretation, run(1)), run(2));
    state = recordCreated(
      selectInterpretation(state, 1),
      1,
      createdRun([syncItem("e1", "PVTI_a")]),
    );

    const kept = keepUnchanged(state, BASIS);
    expect(kept.intact).toBe(true);
    expect(kept.keepsJob).toBe(false);
    expect(kept.state).toEqual(state);
  });

  it("入力が変わったら、何も残さない", () => {
    const state = addInterpretation(emptyInterpretation, run(1));

    const kept = keepUnchanged(state, changed);
    expect(kept.state).toBeUndefined();
    expect(kept.intact).toBe(false);
  });

  it("保存で注釈が消えたら、何も残さない", () => {
    const kept = keepUnchanged(addInterpretation(emptyInterpretation, run(1)), undefined);
    expect(kept.state).toBeUndefined();
    expect(kept.intact).toBe(false);
  });

  // 前の入力で読んだ結果と、いまの入力で読んだ結果が並ぶことがある（描き変えて
  // 保存し、絵解き直し、元に戻して保存した、など）。いまと同じものだけを残す。
  it("いまと同じ入力で読んだ結果だけを残し、選択はその中で選び直す", () => {
    let state = addInterpretation(emptyInterpretation, run(1, "", changed));
    state = addInterpretation(state, run(2));
    state = addInterpretation(state, run(3, "", changed));

    const kept = keepUnchanged(state, BASIS);
    expect(kept.state?.runs.map((r) => r.id)).toEqual([2]);
    expect(kept.state?.selectedId).toBe(2);
    expect(kept.intact).toBe(false);
  });

  it("選んでいた結果が残れば、選択はそのまま", () => {
    let state = addInterpretation(emptyInterpretation, run(1));
    state = addInterpretation(state, run(2, "", changed));
    state = selectInterpretation(state, 1);

    expect(keepUnchanged(state, BASIS).state?.selectedId).toBe(1);
  });

  it("走っているジョブは、同じ入力を読んでいれば残す", () => {
    const state = trackJob(
      startInterpretation(addInterpretation(emptyInterpretation, run(1))),
      "job-2",
      BASIS,
    );

    const kept = keepUnchanged(state, BASIS);
    expect(kept.keepsJob).toBe(true);
    expect(kept.intact).toBe(true);
    expect(kept.state).toEqual(state);
  });

  it("走っているジョブが変わる前の入力を読んでいれば、止めて結果だけを見る", () => {
    const state = trackJob(
      startInterpretation(addInterpretation(emptyInterpretation, run(1))),
      "job-2",
      changed,
    );

    const kept = keepUnchanged(state, BASIS);
    expect(kept.keepsJob).toBe(false);
    expect(kept.intact).toBe(false);
    expect(kept.state).toEqual({ running: false, runs: [run(1)], selectedId: 1 });
  });

  // 始めている途中（画像の書き出しと始める要求の往復）は、何を読むのかがまだ
  // 分からない。
  it("ジョブが分かる前のものは、何を読んだか分からないので残さない", () => {
    const state = startInterpretation(emptyInterpretation);

    const kept = keepUnchanged(state, BASIS);
    expect(kept.keepsJob).toBe(false);
    expect(kept.intact).toBe(false);
    expect(kept.state).toBeUndefined();
  });

  // 失敗した回が何を読んだかは持っていない。いまの絵の知らせか分からない。
  it("失敗は、入力が変わっていなくても残さない", () => {
    const failed = failInterpretation(
      startInterpretation(addInterpretation(emptyInterpretation, run(1))),
      failure,
    );

    const kept = keepUnchanged(failed, BASIS);
    expect(kept.state).toEqual({ running: false, runs: [run(1)], selectedId: 1 });
    expect(kept.intact).toBe(true);

    const onlyFailure = failInterpretation(
      startInterpretation(emptyInterpretation),
      failure,
    );
    expect(keepUnchanged(onlyFailure, BASIS).state).toBeUndefined();
  });
});

// 開き直したとき、サーバーに残っていた結果を戻す（ADR 0148）。
describe("restoreInterpretations", () => {
  it("新しい順に並べ、いちばん新しいものを選ぶ", () => {
    const state = restoreInterpretations(undefined, [run(3), run(2), run(1)]);

    expect(state.runs.map((r) => r.id)).toEqual([3, 2, 1]);
    expect(state.selectedId).toBe(3);
    expect(state.running).toBe(false);
  });

  // 引くのを待つあいだに絵解き始めたもの。止めると、押した操作が消える。
  it("開いてから絵解いた結果の後ろに置き、選択と走っているものには触らない", () => {
    const running = trackJob(
      startInterpretation(addInterpretation(emptyInterpretation, run(9))),
      "job-10",
      BASIS,
    );

    const state = restoreInterpretations(running, [run(2), run(1)]);

    expect(state.runs.map((r) => r.id)).toEqual([9, 2, 1]);
    expect(state.selectedId).toBe(9);
    expect(state.running).toBe(true);
    expect(state.jobId).toBe("job-10");
  });

  it("上限を超えるぶんは古いほうから落とし、同じジョブは重ねない", () => {
    const now = addInterpretation(emptyInterpretation, run(6));
    const older = [6, 5, 4, 3, 2, 1].map((n) => run(n));

    expect(restoreInterpretations(now, older).runs.map((r) => r.id)).toEqual([
      6, 5, 4, 3, 2,
    ]);
  });

  // 終わる間際のジョブは、開き直しで戻すほうが先に届くことがある。重ねると、同じ
  // 結果が 2 件並び、古い結果が 1 件押し出される。**先に在るほうを残す。** 手直しは
  // その id に結び付いている。
  it("戻したジョブの結果があとから届いても、1 件のまま選ぶ", () => {
    const restored = restoreInterpretations(startInterpretation(undefined), [
      { ...run(-1), jobId: "job-a" },
      { ...run(-2), jobId: "job-b" },
    ]);

    const state = addInterpretation(selectInterpretation(restored, -2), {
      ...run(3),
      jobId: "job-a",
    });

    expect(state.runs.map((r) => r.id)).toEqual([-1, -2]);
    expect(state.selectedId).toBe(-1);
    expect(state.running).toBe(false);
  });
});

describe("hasUsableResult", () => {
  const withBase = (id: number, baseRunId?: number): InterpretationRun => ({
    ...run(id),
    result: { ...interpretation(`要約 ${id}`), baseRunId },
  });

  it("結果が無ければ false、まだ作っていなければ true", () => {
    expect(hasUsableResult(undefined)).toBe(false);
    expect(hasUsableResult(startInterpretation(undefined))).toBe(false);
    expect(hasUsableResult(addInterpretation(undefined, run(1)))).toBe(true);
  });

  // 作ったあと、それより前に読んだ結果は作成に使えない（ADR 0122）。
  it("作成したあとは、その run を読んで絵解き直した結果だけを数える", () => {
    let state = addInterpretation(undefined, withBase(1));
    state = addInterpretation(state, withBase(2));
    state = recordCreated(state, 1, createdRun([], 7));
    expect(hasUsableResult(state)).toBe(false);

    expect(hasUsableResult(addInterpretation(state, withBase(3, 7)))).toBe(true);
    expect(hasUsableResult(addInterpretation(state, withBase(3, 6)))).toBe(false);
  });
});

// 一致したと分かった結果に「違うかもしれない」を残さない（ADR 0148）。
describe("保存のあとに残した結果の印", () => {
  it("いまの画像と一致したら外す", () => {
    const marked = { ...run(1), mayDiffer: true };
    const kept = keepUnchanged(addInterpretation(emptyInterpretation, marked), BASIS);

    expect(kept.state?.runs).toHaveLength(1);
    expect(kept.state?.runs[0]?.mayDiffer).toBeUndefined();
  });
});
