import { describe, expect, it } from "vitest";

import type {
  CreatedRun,
  Interpretation,
  InterpretedItem,
  SyncItem,
} from "../../api/types";
import {
  addItem,
  blockingReasons,
  bulkSelectionOf,
  buildInterpretation,
  canResend,
  createDraft,
  createdParentOf,
  createsBesideConverted,
  type Draft,
  draftEdited,
  draftGroups,
  githubParentCandidates,
  itemViews,
  leftBehindItemIds,
  markCreated,
  markEditedOnGitHub,
  markUnavailable,
  orphanedLocalIds,
  parentCandidates,
  pendingGitHubEdit,
  pendingUnavailable,
  removeItem,
  renamedEpics,
  selectedActions,
  selectInBulk,
  setBody,
  setKind,
  setOverwrite,
  setParent,
  setTitle,
  setUpdatesPrevious,
  shownParentOf,
  toggleItem,
} from "./interpretationDraft";

/** 作成の応答 1 回ぶん。前提の run（ADR 0122）を見ないテストは ID を気にしない。 */
function createdRun(items: SyncItem[], runId = 1): CreatedRun {
  return { runId, createdAt: "2026-01-01T00:00:00Z", items };
}

function epic(localId: string, title = localId): InterpretedItem {
  return { localId, kind: "epic", title, body: "" };
}

function issue(localId: string, parentLocalId?: string): InterpretedItem {
  return { localId, kind: "issue", title: localId, body: "", parentLocalId };
}

/** epic e1 に issue i1 / i2 がぶら下がり、i3 は単独。 */
function sample(): Interpretation {
  return {
    summary: "ログイン基盤の整理",
    contentHash: "sha256:x",
    items: [epic("e1"), issue("i1", "e1"), issue("i2", "e1"), issue("i3")],
  };
}

function selectedIds(draft: Draft): string[] {
  return draft.items.filter((d) => d.selected).map((d) => d.item.localId);
}

function sentIds(draft: Draft): string[] {
  return buildInterpretation(draft).items.map((it) => it.localId);
}

function sentItem(draft: Draft, localId: string): InterpretedItem {
  const item = buildInterpretation(draft).items.find((it) => it.localId === localId);
  if (!item) throw new Error(`${localId} が送信対象に無い`);
  return item;
}

describe("createDraft", () => {
  // いまの「押せば全部作られる」を初期状態として保つ。既定を未選択にすると、
  // 何も変えていない人に選び直しを強いる。
  it("既定は全件を作る", () => {
    expect(selectedIds(createDraft(sample()))).toEqual(["e1", "i1", "i2", "i3"]);
  });
});

// 読み上げの名前に使う番号（#300）。内部 ID（e1 / i2）を名前にすると、読み上げで
// 内部の記号が聞こえる。**編集の途中で名前を変えない**（ADR 0024）ので、番号は
// 絵解いた時点で振り、手直しでは変えない。
describe("番号", () => {
  function ordinals(draft: Draft): Record<string, number> {
    return Object.fromEntries(draft.items.map((d) => [d.item.localId, d.ordinal]));
  }

  // LLM の返した順ではなく、画面に並ぶ順（epic ごとにまとめ、親の無い issue は末尾）。
  it("絵解いた時点の、画面に並ぶ順で 1 から振る", () => {
    const draft = createDraft({
      summary: "s",
      contentHash: "h",
      items: [epic("e1"), epic("e2"), issue("i1", "e2"), issue("i2"), issue("i3", "e1")],
    });

    expect(ordinals(draft)).toEqual({ e1: 1, i3: 2, e2: 3, i1: 4, i2: 5 });
  });

  // 種別を変えると画面の並びは組み直されるが、名前は変えない。
  it("種別やタイトルを手直ししても、番号は変えない", () => {
    let draft = createDraft(sample());
    const before = ordinals(draft);

    draft = setKind(draft, "i1", "epic");
    draft = setTitle(draft, "e1", "書き換えた");
    draft = toggleItem(draft, "i3");

    expect(ordinals(draft)).toEqual(before);
  });
});

describe("toggleItem", () => {
  it("issue を外すと、その 1 件だけが外れる", () => {
    const draft = toggleItem(createDraft(sample()), "i1");

    expect(selectedIds(draft)).toEqual(["e1", "i2", "i3"]);
  });

  // 親だけ消えて子が残ると、開発者が選んだつもりのない「親なしの issue」が
  // GitHub にできる。
  it("epic を外すと配下の issue も外れる", () => {
    const draft = toggleItem(createDraft(sample()), "e1");

    expect(selectedIds(draft)).toEqual(["i3"]);
  });

  // 外したものを勝手に戻すと、外した操作がどこまで効いているのか分からなくなる。
  it("epic を戻しても配下は戻らない", () => {
    const draft = toggleItem(toggleItem(createDraft(sample()), "e1"), "e1");

    expect(selectedIds(draft)).toEqual(["e1", "i3"]);
  });

  it("外れた issue は 1 件ずつ戻せる", () => {
    const draft = toggleItem(toggleItem(createDraft(sample()), "e1"), "i1");

    expect(selectedIds(draft)).toEqual(["i1", "i3"]);
  });

  it("知らない localId は何も変えない", () => {
    const draft = createDraft(sample());

    expect(toggleItem(draft, "none")).toEqual(draft);
  });
});

describe("まとめて選ぶ・外す（#614）", () => {
  const ALL = new Set(["e1", "i1", "i2", "i3"]);
  const selectedIds = (d: Draft) =>
    d.items.filter((x) => x.selected).map((x) => x.item.localId);
  const sent = (
    localId: string,
    itemId: string,
    over: Partial<SyncItem> = {},
  ): SyncItem => ({
    itemId,
    kind: "issue",
    title: localId,
    body: "",
    localId,
    action: "created",
    confirmed: true,
    ...over,
  });

  it("範囲の外の項目には触らない", () => {
    const d = selectInBulk(createDraft(sample()), new Set(["e1", "i1", "i2"]), false);
    expect(selectedIds(d)).toEqual(["i3"]);
    expect(selectedIds(selectInBulk(d, new Set(["i1"]), true))).toEqual(["i1", "i3"]);
  });

  // 作ったものを選ぶと書き換えになり、届いたか分からないものは重複しうる。
  it("送った項目は選ばない", () => {
    const d = markCreated(
      createDraft(sample()),
      createdRun([sent("i1", "PVTI_1"), sent("i2", "", { confirmed: false })]),
    );
    const cleared = selectInBulk(d, ALL, false);
    expect(selectedIds(selectInBulk(cleared, ALL, true))).toEqual(["e1", "i3"]);
  });

  it("更新先が draft issue でなくなっていた項目は選ばない", () => {
    const base = sample();
    const items = base.items.map((it) =>
      it.localId === "i1" ? { ...it, previousItemId: "PVTI_1" } : it,
    );
    const d = markUnavailable(createDraft({ ...base, items }), [
      { itemId: "PVTI_1", reason: "converted" },
    ]);
    const cleared = selectInBulk(d, ALL, false);
    expect(selectedIds(selectInBulk(cleared, ALL, true))).toEqual(["e1", "i2", "i3"]);
  });

  it("外すときは、選び直した送り済みの項目も外す", () => {
    const d = toggleItem(
      markCreated(createDraft(sample()), createdRun([sent("i1", "PVTI_1")])),
      "i1",
    );
    expect(selectedIds(selectInBulk(d, ALL, false))).toEqual([]);
  });

  it("欄の状態は、まとめて選べる項目だけで決める", () => {
    const d = createDraft(sample());
    expect(bulkSelectionOf(d, ALL)).toBe("all");
    expect(bulkSelectionOf(toggleItem(d, "i1"), ALL)).toBe("some");
    expect(bulkSelectionOf(selectInBulk(d, ALL, false), ALL)).toBe("none");

    // 送った項目の選択は外れるが、残りが全部選ばれていれば「全部」。
    const partly = markCreated(d, createdRun([sent("i1", "PVTI_1")]));
    expect(bulkSelectionOf(partly, ALL)).toBe("all");
    // まとめて選べる項目も、選ばれている項目も無ければ、欄を出さない。
    expect(bulkSelectionOf(partly, new Set(["i1"]))).toBeNull();
    // 送った項目を選び直していれば、まとめて外せる。
    const again = toggleItem(partly, "i1");
    expect(bulkSelectionOf(again, new Set(["i1"]))).toBe("all");
    expect(
      bulkSelectionOf(selectInBulk(again, new Set(["i1"]), false), new Set(["i1"])),
    ).toBeNull();
  });
});

describe("畳んでも開いたままにする項目（#614）", () => {
  const open = (d: Draft) =>
    [...itemViews(d)].filter(([, v]) => v.staysOpen).map(([id]) => id);

  it("ふつうの項目と、書き換える項目は畳める", () => {
    const base = sample();
    const items = base.items.map((it) => ({ ...it, previousItemId: `P_${it.localId}` }));
    expect(open(createDraft(sample()))).toEqual([]);
    expect(open(createDraft({ ...base, items }))).toEqual([]);
  });

  it("タイトルが空のまま選んでいる項目", () => {
    const d = setTitle(createDraft(sample()), "i1", " ");
    expect(open(d)).toEqual(["i1"]);
    // 外せば作成は止まらない。
    expect(open(toggleItem(d, "i1"))).toEqual([]);
  });

  it("親を失って作られる項目", () => {
    const d = toggleItem(toggleItem(createDraft(sample()), "e1"), "i1");
    expect(open(d)).toEqual(["i1"]);
  });

  it("GitHub で直されていた項目は、上書きを選んだあとも", () => {
    const base = sample();
    const items = base.items.map((it) =>
      it.localId === "i1" ? { ...it, previousItemId: "PVTI_1" } : it,
    );
    const d = markEditedOnGitHub(createDraft({ ...base, items }), [
      { itemId: "PVTI_1", title: "t", body: "b", version: "v1" },
    ]);
    expect(open(d)).toEqual(["i1"]);
    expect(open(setOverwrite(d, "i1", true))).toEqual(["i1"]);
  });

  it("更新先が draft issue でなくなっていた項目は、新しく作るに倒したあとも", () => {
    const base = sample();
    const items = base.items.map((it) =>
      it.localId === "i1" ? { ...it, previousItemId: "PVTI_1" } : it,
    );
    const d = markUnavailable(createDraft({ ...base, items }), [
      { itemId: "PVTI_1", reason: "converted" },
    ]);
    expect(open(d)).toEqual(["i1"]);
    expect(open(setUpdatesPrevious(d, "i1", false))).toEqual(["i1"]);
  });

  it("届いたか分からず、送り直せない項目", () => {
    const d = markCreated(
      createDraft(sample()),
      createdRun([
        {
          itemId: "",
          kind: "issue",
          title: "i1",
          body: "",
          localId: "i1",
          action: "created",
          confirmed: false,
        },
      ]),
    );
    expect(open(d)).toEqual(["i1"]);
  });
});

describe("buildInterpretation", () => {
  it("summary と contentHash をそのまま渡す", () => {
    const built = buildInterpretation(createDraft(sample()));

    expect(built.summary).toBe("ログイン基盤の整理");
    expect(built.contentHash).toBe("sha256:x");
  });

  it("選んだものだけを送る", () => {
    const draft = toggleItem(createDraft(sample()), "i2");

    expect(sentIds(draft)).toEqual(["e1", "i1", "i3"]);
  });

  // 残すとサーバーの Validate が「parentLocalId に対応する localId がありません」
  // で弾く。画面から 400 になる組み合わせを作らせない。
  it("親を外して戻した issue は親なしで送る", () => {
    const draft = toggleItem(toggleItem(createDraft(sample()), "e1"), "i1");

    expect(sentIds(draft)).toEqual(["i1", "i3"]);
    expect(sentItem(draft, "i1").parentLocalId).toBeUndefined();
  });

  it("親が選ばれていれば parentLocalId を残す", () => {
    expect(sentItem(createDraft(sample()), "i1").parentLocalId).toBe("e1");
  });

  // epic は親を持てない（ADR 0006）。送るとその項目自体が弾かれる。
  it("epic に変えた項目は親を送らない", () => {
    const draft = setKind(createDraft(sample()), "i1", "epic");

    expect(sentItem(draft, "i1").parentLocalId).toBeUndefined();
  });

  // 階層は epic ← issue の 1 本だけ。issue を親にはできない。
  it("親を issue に変えると、その子は親なしで送る", () => {
    const draft = setKind(createDraft(sample()), "e1", "issue");

    expect(sentItem(draft, "i1").parentLocalId).toBeUndefined();
    expect(sentItem(draft, "i2").parentLocalId).toBeUndefined();
  });

  // 送るときに落とすだけで draft からは消さないので、戻せば親も戻る。
  it("kind を戻すと親も戻る", () => {
    const draft = setKind(setKind(createDraft(sample()), "e1", "issue"), "e1", "epic");

    expect(sentItem(draft, "i1").parentLocalId).toBe("e1");
  });

  it("編集した title と body を送る", () => {
    const draft = setBody(
      setTitle(createDraft(sample()), "i1", "OAuth の設定画面"),
      "i1",
      "認可コードフローで受ける",
    );

    expect(sentItem(draft, "i1").title).toBe("OAuth の設定画面");
    expect(sentItem(draft, "i1").body).toBe("認可コードフローで受ける");
    // 直したのは 1 件だけ。他の項目まで書き換わっていない。
    expect(sentItem(draft, "i2").title).toBe("i2");
  });
});

describe("orphanedLocalIds", () => {
  it("親が選ばれていれば載らない", () => {
    expect(orphanedLocalIds(createDraft(sample())).size).toBe(0);
  });

  // もともと親を持たない issue は「親を失った」わけではない。出すと、
  // 開発者の操作と無関係な警告が常時並ぶ。
  it("もともと親のない issue は載らない", () => {
    const draft = createDraft({ ...sample(), items: [issue("i3")] });

    expect(orphanedLocalIds(draft).size).toBe(0);
  });

  it("親を外して戻した issue が載る", () => {
    const draft = toggleItem(toggleItem(createDraft(sample()), "e1"), "i1");

    expect([...orphanedLocalIds(draft)]).toEqual(["i1"]);
  });

  it("親を issue に変えると配下が載る", () => {
    const draft = setKind(createDraft(sample()), "e1", "issue");

    expect([...orphanedLocalIds(draft)]).toEqual(["i1", "i2"]);
  });

  it("選ばれていない issue は載らない", () => {
    const draft = toggleItem(createDraft(sample()), "e1");

    expect(orphanedLocalIds(draft).size).toBe(0);
  });

  // epic に変えた項目は親を持てないのであって、親を失ったのではない。
  it("epic に変えた項目は載らない", () => {
    const draft = setKind(createDraft(sample()), "i1", "epic");

    expect(orphanedLocalIds(draft).size).toBe(0);
  });
});

describe("blockingReasons", () => {
  it("既定では止めない", () => {
    expect(blockingReasons(createDraft(sample()), "")).toEqual([]);
  });

  it("1 件も選ばれていなければ止める", () => {
    const draft: Draft = { ...createDraft(sample()), items: [] };

    expect(blockingReasons(draft, "")).toEqual(["作るものが 1 件も選ばれていません。"]);
  });

  // まだ何も送っていない下書きで全部外したときは、選んでいないことを言う。送り
  // 終えたと言うと、作っていないのに作ったと読む。
  it("何も送らずに全部外したなら、送り終えたとは言わない", () => {
    const draft = toggleItem(toggleItem(createDraft(sample()), "e1"), "i3");

    expect(blockingReasons(draft, "")).toEqual(["作るものが 1 件も選ばれていません。"]);
  });

  // サーバーは空白のみの title も弾く。
  it("選んだ項目の title が空白だけなら止める", () => {
    const draft = setTitle(createDraft(sample()), "i1", "  ");

    expect(blockingReasons(draft, "")).toHaveLength(1);
  });

  it("外した項目の title が空でも止めない", () => {
    const draft = toggleItem(setTitle(createDraft(sample()), "i1", ""), "i1");

    expect(blockingReasons(draft, "")).toEqual([]);
  });

  it("粒度 epic で epic を全部外すと止める", () => {
    const draft = toggleItem(createDraft(sample()), "e1");

    expect(blockingReasons(draft, "epic")).toHaveLength(1);
    expect(blockingReasons(draft, "")).toEqual([]);
  });

  it("粒度 epic でも epic が残っていれば止めない", () => {
    expect(blockingReasons(createDraft(sample()), "epic")).toEqual([]);
  });
});

describe("leftBehindItemIds", () => {
  const previous: SyncItem[] = [
    {
      itemId: "PVTI_a",
      kind: "epic",
      title: "epic",
      body: "",
      localId: "e1",
      action: "created",
      confirmed: true,
    },
    {
      itemId: "PVTI_b",
      kind: "issue",
      title: "issue",
      body: "",
      localId: "i1",
      action: "created",
      confirmed: true,
    },
  ];

  function draftWith(items: InterpretedItem[]) {
    return createDraft({ summary: "s", contentHash: "h", items });
  }

  it("どの項目からも指されていないものが取り残される", () => {
    const draft = draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
    ]);

    expect([...leftBehindItemIds(draft, previous)]).toEqual(["PVTI_b"]);
  });

  it("全部が対応づいていれば取り残しは無い", () => {
    const draft = draftWith([
      { localId: "n1", kind: "epic", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "", previousItemId: "PVTI_b" },
    ]);

    expect(leftBehindItemIds(draft, previous).size).toBe(0);
  });

  // 外した項目は作られないので、その更新先は取り残しに戻る。**選択を外した
  // ことで何が起きるかを、押す前に見せる**のがこの表示の目的（中核思想 3）。
  it("選択を外すと、その更新先は取り残しに戻る", () => {
    let draft = draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "", previousItemId: "PVTI_b" },
    ]);
    expect(leftBehindItemIds(draft, previous).size).toBe(0);

    draft = toggleItem(draft, "n1");
    expect([...leftBehindItemIds(draft, previous)]).toEqual(["PVTI_a"]);
  });

  it("前回ぶんが無ければ取り残しも無い", () => {
    const draft = draftWith([{ localId: "n1", kind: "issue", title: "t", body: "" }]);

    expect(leftBehindItemIds(draft, []).size).toBe(0);
  });

  // 新しく作るに倒した項目も、そこへは書かない。選択を外したときと同じ扱いに
  // する。片方だけ取り残しに出さないと、押す前に見せている数が実際と食い違う。
  it("新しく作るに倒すと、その更新先は取り残しに戻る", () => {
    let draft = draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "", previousItemId: "PVTI_b" },
    ]);
    expect(leftBehindItemIds(draft, previous).size).toBe(0);

    draft = setUpdatesPrevious(draft, "n1", false);
    expect([...leftBehindItemIds(draft, previous)]).toEqual(["PVTI_a"]);
  });
});

// 取り残した子の Parent は前の epic のタイトルを指したまま残る（#298）。それを
// 押す前に言うために、今回の作成でタイトルが変わる epic を拾う。
describe("renamedEpics", () => {
  const previous: SyncItem[] = [
    {
      itemId: "PVTI_e",
      kind: "epic",
      title: "ログイン基盤",
      body: "",
      localId: "e1",
      action: "created",
      confirmed: true,
    },
    {
      itemId: "PVTI_i",
      kind: "issue",
      title: "パスワード再設定",
      body: "",
      localId: "i1",
      parentLocalId: "e1",
      action: "created",
      confirmed: true,
    },
  ];

  function draftWith(items: InterpretedItem[]) {
    return createDraft({ summary: "s", contentHash: "h", items });
  }

  it("前の epic を別のタイトルで書き換えるなら、前と後のタイトルを返す", () => {
    const draft = draftWith([
      {
        localId: "e1",
        kind: "epic",
        title: "認証基盤",
        body: "",
        previousItemId: "PVTI_e",
      },
    ]);

    expect(renamedEpics(draft, previous)).toEqual([
      { from: "ログイン基盤", to: "認証基盤" },
    ]);
  });

  it("同じタイトルのまま書き換えるなら、何も返さない", () => {
    const draft = draftWith([
      {
        localId: "e1",
        kind: "epic",
        title: "ログイン基盤",
        body: "",
        previousItemId: "PVTI_e",
      },
    ]);

    expect(renamedEpics(draft, previous)).toEqual([]);
  });

  // 手直しで変えたタイトルも数える。送るのは手直しのあとの値なので。
  it("下書きでタイトルを手直ししたら、その値で比べる", () => {
    let draft = draftWith([
      {
        localId: "e1",
        kind: "epic",
        title: "ログイン基盤",
        body: "",
        previousItemId: "PVTI_e",
      },
    ]);
    draft = setTitle(draft, "e1", "認証まわり");

    expect(renamedEpics(draft, previous)).toEqual([
      { from: "ログイン基盤", to: "認証まわり" },
    ]);
  });

  // 前の epic には書かないので、そのタイトルは変わらない。
  it("選択を外したか、新しく作るに倒した epic は数えない", () => {
    const base = draftWith([
      {
        localId: "e1",
        kind: "epic",
        title: "認証基盤",
        body: "",
        previousItemId: "PVTI_e",
      },
    ]);

    expect(renamedEpics(toggleItem(base, "e1"), previous)).toEqual([]);
    expect(renamedEpics(setUpdatesPrevious(base, "e1", false), previous)).toEqual([]);
  });

  // 前の epic を書き換えるなら、下書きで issue に倒しても子は親を失う。
  it("下書きで種別を issue に変えても、前の epic のタイトルが変わるなら数える", () => {
    let draft = draftWith([
      {
        localId: "e1",
        kind: "epic",
        title: "認証基盤",
        body: "",
        previousItemId: "PVTI_e",
      },
    ]);
    draft = setKind(draft, "e1", "issue");

    expect(renamedEpics(draft, previous)).toEqual([
      { from: "ログイン基盤", to: "認証基盤" },
    ]);
  });

  // Parent が指すのは epic のタイトルだけ。issue のタイトルが変わっても、子は
  // 親を失わない。
  it("issue のタイトルが変わっても数えない", () => {
    const draft = draftWith([
      {
        localId: "i1",
        kind: "issue",
        title: "再設定メール",
        body: "",
        previousItemId: "PVTI_i",
      },
    ]);

    expect(renamedEpics(draft, previous)).toEqual([]);
  });
});

// 押す直前の帯に出す数（#289）。更新は前の内容を消すので、作成と同じ数に
// 畳むと、書き換えることを押す前に読めない（ADR 0026）。
describe("selectedActions", () => {
  function draftWith(items: InterpretedItem[]) {
    return createDraft({ summary: "s", contentHash: "h", items });
  }

  it("LLM が対応づけた項目は更新、それ以外は新規に数える", () => {
    const draft = draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "" },
    ]);

    expect(selectedActions(draft)).toEqual({ create: 1, update: 1 });
  });

  // 送るときに対応づけを落とす項目は、GitHub 側で新しく作られる。
  it("新しく作るに倒した項目は新規に数える", () => {
    let draft = draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "" },
    ]);
    draft = setUpdatesPrevious(draft, "n1", false);

    expect(selectedActions(draft)).toEqual({ create: 2, update: 0 });
  });

  it("選んでいない項目は数えない", () => {
    let draft = draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "" },
    ]);
    draft = toggleItem(draft, "n1");

    expect(selectedActions(draft)).toEqual({ create: 1, update: 0 });
  });

  // 作った項目を選び直すと、作った draft issue の書き換えとして送る（ADR 0052）。
  // 新規に数えると、重複を作るように読める。
  it("この下書きから作った項目を選び直すと更新に数える", () => {
    let draft = draftWith([{ localId: "n1", kind: "issue", title: "t", body: "" }]);
    draft = markCreated(
      draft,
      createdRun([
        {
          itemId: "PVTI_new",
          kind: "issue",
          title: "t",
          body: "",
          localId: "n1",
          action: "created",
          confirmed: true,
        },
      ]),
    );
    draft = toggleItem(draft, "n1");

    expect(selectedActions(draft)).toEqual({ create: 0, update: 1 });
  });
});

// 対応づけを解釈させるのは LLM でも、決めるのは開発者（ADR 0026）。指す先が
// GitHub から消えていると、更新のままでは作成が必ず失敗する。
describe("setUpdatesPrevious", () => {
  function draftWith(previousItemId?: string): Draft {
    return createDraft({
      summary: "s",
      contentHash: "h",
      items: [{ localId: "n1", kind: "issue", title: "t", body: "", previousItemId }],
    });
  }

  it("既定は LLM の答えのまま", () => {
    expect(draftWith("PVTI_a").items[0]?.updatesPrevious).toBe(true);
    expect(draftWith().items[0]?.updatesPrevious).toBe(false);
  });

  it("新しく作るに倒すと previousItemId を送らない", () => {
    const draft = setUpdatesPrevious(draftWith("PVTI_a"), "n1", false);

    expect(buildInterpretation(draft).items[0]?.previousItemId).toBeUndefined();
  });

  // previousItemId を消して表すと戻せない。LLM が何と答えたのかも読めなくなる。
  it("倒しても LLM の答えは残っていて、戻せる", () => {
    let draft = setUpdatesPrevious(draftWith("PVTI_a"), "n1", false);
    expect(draft.items[0]?.item.previousItemId).toBe("PVTI_a");

    draft = setUpdatesPrevious(draft, "n1", true);
    expect(buildInterpretation(draft).items[0]?.previousItemId).toBe("PVTI_a");
  });

  // LLM が「新しく作る」と答えた項目には指す先が無い。倒せても送るものは無い。
  it("指す先の無い項目を更新に倒しても、送るものは増えない", () => {
    const draft = setUpdatesPrevious(draftWith(), "n1", true);

    expect(buildInterpretation(draft).items[0]?.previousItemId).toBeUndefined();
  });
});

// 対応づけは開発者が確かめたまま送り返す（ADR 0026）。
// 作成は、解釈が前回ぶんとして読んだ run といまの最新を照合する（ADR 0122）。
// 下書きはその値を持ち回り、この下書きから作ったら作った run に進める。
//
// 切れると: 持ち回らなければ、作ったあとの押し直しも別のタブの押し直しも
// 前提なしで送られ、どちらも 409 になる（前提なしは「一度も作っていない」）。
// 進めなければ、作った項目の選び直しや途中で失敗した残りが、自分の作った run と
// 食い違って 409 になる。
describe("作成の前提（baseRunId）", () => {
  it("解釈が読んだ run を送り返す", () => {
    const built = buildInterpretation(createDraft({ ...sample(), baseRunId: 4 }));

    expect(built.baseRunId).toBe(4);
  });

  it("一度も作っていない解釈では送らない", () => {
    const built = buildInterpretation(createDraft(sample()));

    expect(built).not.toHaveProperty("baseRunId");
  });

  it("この下書きから作ったら、次は作った run を前提にする", () => {
    const first = markCreated(
      createDraft({ ...sample(), baseRunId: 4 }),
      createdRun([created("e1", "PVTI_e1")], 9),
    );
    expect(buildInterpretation(first).baseRunId).toBe(9);

    // 前提なしで始めた下書きも進む。
    const fresh = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")], 1),
    );
    expect(buildInterpretation(fresh).baseRunId).toBe(1);
  });
});

describe("buildInterpretation と previousItemId", () => {
  it("選んだ項目の previousItemId が載る", () => {
    const draft = createDraft({
      summary: "s",
      contentHash: "h",
      items: [
        { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
        { localId: "n2", kind: "issue", title: "t", body: "" },
      ],
    });

    const built = buildInterpretation(draft);
    expect(built.items[0]?.previousItemId).toBe("PVTI_a");
    expect(built.items[1]?.previousItemId).toBeUndefined();
  });
});

/** 作成の応答に載る 1 件。 */
function created(localId: string, itemId: string): SyncItem {
  return {
    itemId,
    kind: localId.startsWith("e") ? "epic" : "issue",
    title: localId,
    body: "",
    localId,
    action: "created",
    confirmed: true,
  };
}

// 作れた項目を、同じ下書きから新規に作らせない（ADR 0052、#139）。
// draft issue は削除できないので、押し直しの重複は取り消せない。
describe("markCreated", () => {
  it("作れた項目は選択が外れ、残りは選ばれたまま", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1"), created("i1", "PVTI_i1")]),
    );

    expect(selectedIds(draft)).toEqual(["i2", "i3"]);
  });

  // 送り終えた下書きに「選ばれていません」と言うと、失敗の言い方に読めて押し直し
  // たくなる（#513）。**粒度 epic の理由も重ねない。** 「epic を選んでください」は、
  // 作った epic を選び直して書き換えさせる案内になる。
  it("全部作れたら、送り終えたことだけを理由にして止まる", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun(["e1", "i1", "i2", "i3"].map((id) => created(id, `PVTI_${id}`))),
    );

    expect(blockingReasons(draft, "")).toEqual([
      "選んだものは GitHub に送り終えました。",
    ]);
    expect(blockingReasons(draft, "epic")).toEqual([
      "選んだものは GitHub に送り終えました。",
    ]);
  });

  // 「作り終えた」と言わないのは、書き換えと届いたか分からない書き込み（ADR 0056）も
  // ここに来るため。どちらも送ったことまでは確か。
  it("届いたか分からない項目だけを送ったあとも、送り終えたと言う", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun(
        ["e1", "i1", "i2", "i3"].map((id) => ({ ...created(id, ""), confirmed: false })),
      ),
    );

    expect(blockingReasons(draft, "")).toEqual([
      "選んだものは GitHub に送り終えました。",
    ]);
  });

  it("送ったあとに選び直したなら、送り終えたとは言わない", () => {
    let draft = markCreated(
      createDraft(sample()),
      createdRun(["e1", "i1", "i2", "i3"].map((id) => created(id, `PVTI_${id}`))),
    );
    draft = toggleItem(draft, "i3");

    expect(blockingReasons(draft, "")).toEqual([]);
    // 選んだものの不備は、これまでどおり言う。
    expect(blockingReasons(setTitle(draft, "i3", " "), "")).toEqual([
      "タイトルが空の項目があります。",
    ]);
  });

  // 作ったのか書き換えたのかは応答の action で控える（#513）。下書きの印が
  // 「作成した」しか持たないと、書き換えたものを新しく作ったと読む。
  it("作ったか書き換えたかを、応答の action のまま控える", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([
        created("e1", "PVTI_e1"),
        { ...created("i1", "PVTI_i1"), action: "updated" },
      ]),
    );
    const byId = new Map(draft.items.map((d) => [d.item.localId, d]));

    expect(byId.get("e1")?.lastAction).toBe("created");
    expect(byId.get("i1")?.lastAction).toBe("updated");
    // 送っていない項目は何も控えない。
    expect(byId.get("i2")?.lastAction).toBeUndefined();
  });

  // 作ったものを選び直して送ると、2 回目は書き換えになる。印は最後に送ったときの
  // ものにする。
  it("作ったあとに選び直して送ったら、最後に送ったときの action に置き換える", () => {
    let draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    draft = toggleItem(draft, "e1");
    draft = markCreated(
      draft,
      createdRun([{ ...created("e1", "PVTI_e1"), action: "updated" }]),
    );

    expect(draft.items.find((d) => d.item.localId === "e1")?.lastAction).toBe("updated");
  });

  // **選び直しても新規には戻らない。** 作った ID を更新先として送るので、
  // 押し直しは書き換えになり、重複は増えない。
  it("選び直した作成済みの項目は、作った ID の更新として送る", () => {
    let draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    draft = toggleItem(draft, "e1");

    expect(sentItem(draft, "e1").previousItemId).toBe("PVTI_e1");
  });

  it("作成済みの項目は「新しく作る」に倒せない", () => {
    let draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    draft = toggleItem(draft, "e1");
    draft = setUpdatesPrevious(draft, "e1", false);

    expect(sentItem(draft, "e1").previousItemId).toBe("PVTI_e1");
  });

  // LLM が対応づけた先があっても、作った ID を優先する。LLM の答えは消さない。
  it("LLM の答えは残したまま、作った ID を更新先にする", () => {
    const result = sample();
    result.items[0] = { ...epic("e1"), previousItemId: "PVTI_old" };
    // LLM の対応づけと、実際に作った ID を別の値にする。同じ値だと、どちらを
    // 送っているのかをテストが見分けられない。
    let draft = markCreated(createDraft(result), createdRun([created("e1", "PVTI_new")]));
    draft = toggleItem(draft, "e1");

    expect(draft.items[0]?.item.previousItemId).toBe("PVTI_old");
    expect(sentItem(draft, "e1").previousItemId).toBe("PVTI_new");
  });

  // 部分失敗のいちばん多い形。epic は先に作られるので、epic だけ作れて子が
  // 残る。epic を選び直せば「epic の更新 + 子の作成」で親子がつながる。
  // 選び直さないときは、epic を書き換えずに作った epic の子として送る（ADR 0134）。
  it("部分失敗のあと、epic を選び直すと子は親つきで作られる", () => {
    let draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );

    expect(orphanedLocalIds(draft).size).toBe(0);

    draft = toggleItem(draft, "e1");

    expect(orphanedLocalIds(draft).size).toBe(0);
    expect(sentItem(draft, "e1").previousItemId).toBe("PVTI_e1");
    expect(sentItem(draft, "i1").previousItemId).toBeUndefined();
    expect(sentItem(draft, "i1").parentLocalId).toBe("e1");
  });

  it("下書きに無い localId は無視する", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("x9", "PVTI_x9")]),
    );

    expect(selectedIds(draft)).toEqual(["e1", "i1", "i2", "i3"]);
  });

  // 作ったばかりの item は畳み込みに入ってくる。どの項目からも指されていない
  // ので、数えると「今回の作成では書き換わらない」一覧に自分が作ったものが並ぶ。
  it("作った item は選択を外していても取り残しに数えない", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    const previous = [created("e1", "PVTI_e1"), created("zz", "PVTI_other")];

    expect(leftBehindItemIds(draft, previous)).toEqual(new Set(["PVTI_other"]));
  });
});

/** 応答を失った作成 1 件。**item ID は分からない**（ADR 0056）。 */
function lostCreate(localId: string): SyncItem {
  return { ...created(localId, ""), confirmed: false };
}

/** 届いたか分からない更新 1 件。相手の ID は分かっている。 */
function lostUpdate(localId: string, itemId: string): SyncItem {
  return { ...created(localId, itemId), action: "updated", confirmed: false };
}

// 届いたか分からない書き込みを、押し直しの対象から外す（ADR 0056、#170）。
//
// **受理されていたかどうかを etoki は知らない。** もう一度送って重複するより、
// 開発者に GitHub を見てもらうほうを選ぶ（中核思想 3）。
describe("markCreated（届いたか分からない項目）", () => {
  it("応答を失った作成は選択が外れ、選び直せない", () => {
    const draft = markCreated(createDraft(sample()), createdRun([lostCreate("e1")]));
    const e1 = draft.items.find((d) => d.item.localId === "e1");

    expect(e1?.selected).toBe(false);
    expect(e1?.unconfirmed).toBe(true);
    // **`createdItemId` を空文字で埋めない。** 埋めると targetItemIdOf が
    // 落として新規作成に戻り、押し直しで重複する道が開く。
    expect(e1?.createdItemId).toBeUndefined();
    expect(canResend(e1!)).toBe(false);
  });

  it("選び直そうとしても選択は変わらない", () => {
    const draft = markCreated(createDraft(sample()), createdRun([lostCreate("e1")]));

    expect(selectedIds(toggleItem(draft, "e1"))).not.toContain("e1");
  });

  it("送り先が分からない項目は、送信対象にも入らない", () => {
    const draft = markCreated(createDraft(sample()), createdRun([lostCreate("e1")]));

    expect(sentIds(draft)).not.toContain("e1");
  });

  it("届いたか分からない更新は、相手の ID が分かるので選び直せる", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([lostUpdate("e1", "PVTI_e1")]),
    );
    const e1 = draft.items.find((d) => d.item.localId === "e1");

    expect(e1?.selected).toBe(false);
    expect(e1?.unconfirmed).toBe(true);
    expect(e1?.createdItemId).toBe("PVTI_e1");
    expect(canResend(e1!)).toBe(true);

    // 選び直すと、同じ item への書き直しとして送る。重複は作らない。
    const again = toggleItem(draft, "e1");
    expect(sentItem(again, "e1").previousItemId).toBe("PVTI_e1");
  });

  it("確定した項目は、これまでどおり作成済みとして扱う", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    const e1 = draft.items.find((d) => d.item.localId === "e1");

    expect(e1?.unconfirmed).toBeFalsy();
    expect(canResend(e1!)).toBe(true);
  });
});

// 手直ししたか（#432）。離れる前と保存の前に確認を出すかを、これで決める。
describe("draftEdited", () => {
  const original = createDraft(sample());

  it("絵解いた答えのままなら、手直ししていない", () => {
    expect(draftEdited(createDraft(sample()), original)).toBe(false);
  });

  // 開発者が変えられるものは、どれを変えても手直しになる。1 つだけ見る実装を通さない。
  it.each([
    ["タイトル", (d: Draft) => setTitle(d, "i1", "直したタイトル")],
    ["本文", (d: Draft) => setBody(d, "i1", "直した本文")],
    ["種別", (d: Draft) => setKind(d, "i3", "epic")],
    ["作るかどうか", (d: Draft) => toggleItem(d, "i2")],
    ["親の epic", (d: Draft) => setParent(d, "i3", { localId: "e1" })],
    ["項目を足す", (d: Draft) => addItem(d)],
  ])("%sを変えたら、手直ししている", (_, edit) => {
    expect(draftEdited(edit(createDraft(sample())), original)).toBe(true);
  });

  it("「更新する / 新しく作る」を変えたら、手直ししている", () => {
    const answer: Interpretation = {
      ...sample(),
      items: [{ ...issue("i1"), previousItemId: "PVTI_old" }],
    };
    expect(
      draftEdited(
        setUpdatesPrevious(createDraft(answer), "i1", false),
        createDraft(answer),
      ),
    ).toBe(true);
  });

  // 足した項目（#436）を「元と比べようがない」で黙って捨てさせない。
  it("絵解いた答えに無い項目があれば、手直ししている", () => {
    const narrower = createDraft({ ...sample(), items: sample().items.slice(1) });
    expect(draftEdited(createDraft(sample()), narrower)).toBe(true);
  });

  // 打ち直して元に戻したなら、失うものは無い。
  it("変えたものを元に戻したら、手直ししていない", () => {
    const back = setTitle(setTitle(createDraft(sample()), "i1", "一時"), "i1", "i1");
    expect(draftEdited(back, original)).toBe(false);
  });

  // 作った項目の手直しは GitHub に届いている。離れても失わない。
  it("送った項目の手直しは数えない", () => {
    const sent = markCreated(
      setTitle(createDraft(sample()), "i1", "直したタイトル"),
      createdRun([created("i1", "PVTI_i1")]),
    );
    expect(draftEdited(sent, original)).toBe(false);
  });

  // 届いたか分からない項目も、送ったところまで記録にある。
  it("届いたか分からない項目の手直しも数えない", () => {
    const sent = markCreated(
      setBody(createDraft(sample()), "i1", "直した本文"),
      createdRun([{ ...created("i1", ""), confirmed: false }]),
    );
    expect(draftEdited(sent, original)).toBe(false);
  });

  // 作ったあとに残る選択は、作った残り。失っても困らない。
  it("何か送ったあとは、選択の違いを数えない", () => {
    const after = markCreated(
      toggleItem(createDraft(sample()), "i3"),
      createdRun([
        created("e1", "PVTI_e1"),
        created("i1", "PVTI_i1"),
        created("i2", "PVTI_i2"),
      ]),
    );
    expect(draftEdited(after, original)).toBe(false);
  });

  // 送ったあとでも、まだ送っていない項目の文の手直しは失えば戻らない。
  it("何か送ったあとも、送っていない項目の文の手直しは数える", () => {
    const after = markCreated(
      setTitle(createDraft(sample()), "i3", "直したタイトル"),
      createdRun([created("e1", "PVTI_e1")]),
    );
    expect(draftEdited(after, original)).toBe(true);
  });
});

describe("GitHub で直されていた項目（ADR 0125）", () => {
  function draftWith(items: InterpretedItem[]) {
    return createDraft({ summary: "s", contentHash: "h", items });
  }
  function first(draft: Draft) {
    const d = draft.items[0];
    if (!d) throw new Error("1 件目が無い");
    return d;
  }
  function second(draft: Draft) {
    const d = draft.items[1];
    if (!d) throw new Error("2 件目が無い");
    return d;
  }
  const edited = {
    itemId: "PVTI_a",
    title: "直した題",
    body: "直した本文",
    version: "v1",
  };

  function updating(): Draft {
    return draftWith([
      { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      { localId: "n2", kind: "issue", title: "t", body: "" },
    ]);
  }

  it("止まった項目に GitHub のいまの内容を載せ、上書きはまだ選ばない", () => {
    const draft = markEditedOnGitHub(updating(), [edited]);

    expect(pendingGitHubEdit(first(draft))).toEqual(edited);
    expect(first(draft).overwrite).toBe(false);
    expect(pendingGitHubEdit(second(draft))).toBeUndefined();
  });

  // 選ばないまま押せば同じ 409 が返る。押させずに、何を選べばよいかを言う。
  it("上書きも選択の取り消しもしていなければ止める", () => {
    const draft = markEditedOnGitHub(updating(), [edited]);

    expect(blockingReasons(draft, "")).toEqual([
      "GitHub で直された項目があります。上書きするか、選択を外してください。",
    ]);
    expect(blockingReasons(setOverwrite(draft, "n1", true), "")).toEqual([]);
    expect(blockingReasons(toggleItem(draft, "n1"), "")).toEqual([]);
  });

  it("上書きを選んだ項目だけ、見せた版を送り返す", () => {
    let draft = markEditedOnGitHub(updating(), [edited]);
    expect(sentItem(draft, "n1").overwriteVersion).toBeUndefined();

    draft = setOverwrite(draft, "n1", true);
    expect(sentItem(draft, "n1").overwriteVersion).toBe("v1");
    expect(sentItem(draft, "n2").overwriteVersion).toBeUndefined();
  });

  // 送り先を変えたら、GitHub で直された内容はその項目のものではなくなる。
  it("新しく作るに倒すと、止まった内容も上書きも効かない", () => {
    let draft = setOverwrite(markEditedOnGitHub(updating(), [edited]), "n1", true);
    draft = setUpdatesPrevious(draft, "n1", false);

    expect(pendingGitHubEdit(first(draft))).toBeUndefined();
    expect(sentItem(draft, "n1").overwriteVersion).toBeUndefined();
    expect(blockingReasons(draft, "")).toEqual([]);
  });

  // 上書きを選んだあとでまた止まったなら、見せた内容が変わっている。選び直させる。
  it("違う版でまた止まったら、上書きの選択を戻す", () => {
    let draft = setOverwrite(markEditedOnGitHub(updating(), [edited]), "n1", true);
    draft = markEditedOnGitHub(draft, [
      { ...edited, body: "さらに直した", version: "v2" },
    ]);

    expect(first(draft).overwrite).toBe(false);
    expect(pendingGitHubEdit(first(draft))?.body).toBe("さらに直した");
    // 選び直したら、新しく見せた版を送る。古い版のままだとサーバーがまた止める。
    expect(pendingGitHubEdit(first(draft))?.version).toBe("v2");
    draft = setOverwrite(draft, "n1", true);
    expect(sentItem(draft, "n1").overwriteVersion).toBe("v2");
  });

  // 上書きを選んだ項目は、版が合えばサーバーが通すので次の 409 に載らない。
  // 載らなかったことを「直されていない」と読んで選択を捨てると、送り直したときに
  // その項目でまた止まる。
  it("次の 409 に載らなかった項目の上書きは残す", () => {
    let draft = updating();
    draft = markEditedOnGitHub(draft, [edited]);
    draft = setOverwrite(draft, "n1", true);
    draft = markEditedOnGitHub(draft, []);

    expect(first(draft).overwrite).toBe(true);
    expect(sentItem(draft, "n1").overwriteVersion).toBe("v1");
  });

  // 書けたなら控えはいま書いた内容になる。前の止まりを残すと、選び直したときに
  // 古い内容で上書きを訊く。
  it("送れた項目からは止まった内容を外す", () => {
    let draft = setOverwrite(markEditedOnGitHub(updating(), [edited]), "n1", true);
    draft = markCreated(
      draft,
      createdRun([
        {
          localId: "n1",
          itemId: "PVTI_a",
          kind: "issue",
          title: "t",
          body: "",
          action: "updated",
          confirmed: true,
        },
      ]),
    );

    expect(pendingGitHubEdit(first(draft))).toBeUndefined();
    expect(first(draft).overwrite).toBe(false);
  });
});

describe("draft issue でなくなっていた更新先（#434）", () => {
  function updating(): Draft {
    return createDraft({
      summary: "s",
      contentHash: "h",
      items: [
        { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
        { localId: "n2", kind: "issue", title: "t", body: "", previousItemId: "PVTI_b" },
      ],
    });
  }
  function item(draft: Draft, localId: string) {
    const d = draft.items.find((x) => x.item.localId === localId);
    if (!d) throw new Error(`${localId} が無い`);
    return d;
  }
  const converted = { itemId: "PVTI_a", reason: "converted" } as const;
  const deleted = { itemId: "PVTI_b", reason: "deleted" } as const;
  const reason =
    "GitHub で issue に変換されたか消された項目があります。選択を外すか、「新しく作る」に切り替えてください。";

  it("止まった更新先を、その項目にだけ載せる", () => {
    const draft = markUnavailable(updating(), [converted]);

    expect(pendingUnavailable(item(draft, "n1"))).toEqual(converted);
    expect(pendingUnavailable(item(draft, "n2"))).toBeUndefined();
  });

  // 送れば同じ 409 が返る。押させずに、何を選べばよいかを言う。
  it("選んだままなら止め、外すか新しく作るに倒せば通す", () => {
    const draft = markUnavailable(updating(), [converted, deleted]);

    expect(blockingReasons(draft, "")).toEqual([reason]);
    // 両方外すと「1 件も選ばれていない」で止まるが、この理由は消える。
    expect(blockingReasons(toggleItem(toggleItem(draft, "n1"), "n2"), "")).not.toContain(
      reason,
    );
    const created = setUpdatesPrevious(
      setUpdatesPrevious(draft, "n1", false),
      "n2",
      false,
    );
    expect(blockingReasons(created, "")).toEqual([]);
    // 片方だけ倒しても、もう片方で止まる。
    expect(blockingReasons(setUpdatesPrevious(draft, "n1", false), "")).toEqual([reason]);
  });

  // この下書きから送った項目は更新にしか送れない（`setUpdatesPrevious` が受け付け
  // ない）。選べない出口を案内すると、帯の言うとおりにできない。
  describe("この下書きから送った項目", () => {
    function sentThenReselected(): Draft {
      let draft = setUpdatesPrevious(updating(), "n1", false);
      draft = markCreated(
        draft,
        createdRun([
          {
            localId: "n1",
            itemId: "PVTI_new",
            kind: "issue",
            title: "t",
            body: "",
            action: "created",
            confirmed: true,
          },
        ]),
      );
      return toggleItem(draft, "n1");
    }
    const sentGone = { itemId: "PVTI_new", reason: "deleted" } as const;

    it("それだけが止まったなら、選択を外すことだけを案内する", () => {
      const draft = markUnavailable(toggleItem(sentThenReselected(), "n2"), [sentGone]);

      expect(blockingReasons(draft, "")).toEqual([
        "GitHub で issue に変換されたか消された項目があります。選択を外してください。",
      ]);
    });

    it("切り替えられる項目と並んだら、切り替えは切り替えられる項目にだけ案内する", () => {
      const draft = markUnavailable(sentThenReselected(), [sentGone, deleted]);

      expect(blockingReasons(draft, "")).toEqual([
        "GitHub で issue に変換されたか消された項目があります。選択を外すか、切り替えられる項目は「新しく作る」に切り替えてください。",
      ]);
    });
  });

  // 新しく作るに倒したら、変換された issue へは何も送らない。
  it("新しく作るに倒した項目は、更新先を送らない", () => {
    const draft = setUpdatesPrevious(
      markUnavailable(updating(), [converted]),
      "n1",
      false,
    );

    expect(pendingUnavailable(item(draft, "n1"))).toBeUndefined();
    expect(sentItem(draft, "n1").previousItemId).toBeUndefined();
  });

  // 変換された issue は残るので、新しく作ると 2 つになる。押す前に言う。
  // 消された更新先には残るものが無いので言わない。
  it("変換された更新先の代わりに新しく作るときだけ、別にできると言う", () => {
    let draft = markUnavailable(updating(), [converted, deleted]);
    expect(createsBesideConverted(item(draft, "n1"))).toBe(false);

    draft = setUpdatesPrevious(setUpdatesPrevious(draft, "n1", false), "n2", false);
    expect(createsBesideConverted(item(draft, "n1"))).toBe(true);
    expect(createsBesideConverted(item(draft, "n2"))).toBe(false);

    // 更新に戻せば、また止まる。
    draft = setUpdatesPrevious(draft, "n1", true);
    expect(createsBesideConverted(item(draft, "n1"))).toBe(false);
    expect(pendingUnavailable(item(draft, "n1"))).toEqual(converted);
  });

  // 変換も削除も戻らない。次の 409 に載らなかったことを「直った」と読まない。
  it("次の 409 に載らなかった項目の止まりは残す", () => {
    let draft = markUnavailable(updating(), [converted]);
    draft = markUnavailable(draft, [deleted]);

    expect(pendingUnavailable(item(draft, "n1"))).toEqual(converted);
    expect(pendingUnavailable(item(draft, "n2"))).toEqual(deleted);
  });

  // 書けたなら送り先は作ったものになる。前の止まりを残すと、作ったあとも
  // 「別にもう 1 つできる」と言い続ける。
  it("送れた項目からは止まった更新先を外す", () => {
    let draft = setUpdatesPrevious(markUnavailable(updating(), [converted]), "n1", false);
    draft = markCreated(
      draft,
      createdRun([
        {
          localId: "n1",
          itemId: "PVTI_new",
          kind: "issue",
          title: "t",
          body: "",
          action: "created",
          confirmed: true,
        },
      ]),
    );

    expect(item(draft, "n1").unavailable).toBeUndefined();
    expect(createsBesideConverted(item(draft, "n1"))).toBe(false);
  });
});

// 下書きで構造を直す（#436）。LLM が 1 件取りこぼした・親を取り違えた、だけで
// 絵解き直すか GitHub で直すしかない状態にしない（中核思想 1 / 3、ADR 0024）。
describe("項目を足す・取り除く（#436）", () => {
  function last(draft: Draft) {
    const d = draft.items.at(-1);
    if (!d) throw new Error("項目が無い");
    return d;
  }

  // 人が書くものなので、中身は空から始める。種別は issue、親なし、新しく作る。
  it("足した項目は空の issue で、選ばれた状態から始まる", () => {
    const draft = addItem(createDraft(sample()));
    const d = last(draft);

    expect(draft.items).toHaveLength(5);
    expect(d.added).toBe(true);
    expect(d.selected).toBe(true);
    expect(d.item).toEqual({
      localId: d.item.localId,
      kind: "issue",
      title: "",
      body: "",
    });
    expect(d.updatesPrevious).toBe(false);
  });

  // 読み上げの名前（「5 件目のタイトル」）がほかの項目と重ならない。
  it("番号は今ある最大の次", () => {
    const draft = addItem(addItem(createDraft(sample())));
    expect(draft.items.map((d) => d.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  // 取り除いた項目の番号も使い回さない（#552）。使い回すと、取り除いて足し直した
  // 項目が取り除く前と同じ名前（「5 件目」）で読み上げられる。
  // 切れると: 足し直した項目の番号が 5 に戻る。
  it("取り除いたあとに足しても、取り除いた項目の番号を使い回さない", () => {
    let draft = addItem(createDraft(sample()));
    const removed = last(draft);
    expect(removed.ordinal).toBe(5);

    draft = addItem(removeItem(draft, removed.item.localId));
    expect(draft.items.map((d) => d.ordinal)).toEqual([1, 2, 3, 4, 6]);
  });

  // localId はサーバーが一意を確かめる。LLM の localId とも、前に足した項目とも
  // 重ならない。取り除いたあとに足しても、取り除いたものの ID を使い回さない
  // （その ID を親に指したまま残っている子が、新しい項目にぶら下がる）。
  it("localId はどれとも重ならず、取り除いても使い回さない", () => {
    const llm: Interpretation = {
      ...sample(),
      items: [...sample().items, issue("added-1")],
    };
    let draft = addItem(createDraft(llm));
    const first = last(draft).item.localId;
    draft = addItem(removeItem(draft, first));
    const ids = draft.items.map((d) => d.item.localId);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain(first);
  });

  it("足した項目は、書いた中身で新しく作る", () => {
    let draft = addItem(createDraft(sample()));
    const id = last(draft).item.localId;
    draft = setBody(setTitle(draft, id, "取りこぼした issue"), id, "本文");

    expect(sentItem(draft, id)).toEqual({
      localId: id,
      kind: "issue",
      title: "取りこぼした issue",
      body: "本文",
    });
  });

  // 空のまま送らせない（サーバーも弾く）。
  it("タイトルが空のままなら押させない", () => {
    expect(blockingReasons(addItem(createDraft(sample())), "")).toEqual([
      "タイトルが空の項目があります。",
    ]);
  });

  it("足した項目は取り除ける。取り除けば手直しも消える", () => {
    const original = createDraft(sample());
    let draft = addItem(original);
    draft = removeItem(draft, last(draft).item.localId);

    expect(draft.items.map((d) => d.item.localId)).toEqual(["e1", "i1", "i2", "i3"]);
    expect(draftEdited(draft, original)).toBe(false);
  });

  // LLM が出した項目は選択を外して薄く残す（何を外したかが見えるように、ADR 0024）。
  it("絵解いた答えの項目は取り除けない", () => {
    const draft = createDraft(sample());
    expect(removeItem(draft, "i1")).toBe(draft);
  });

  // 送った項目は GitHub にある。下書きから消すと、作ったことが見えなくなる。
  it("送った項目は、足したものでも取り除けない", () => {
    let draft = addItem(createDraft(sample()));
    const id = last(draft).item.localId;
    draft = markCreated(
      setTitle(draft, id, "足した"),
      createdRun([created(id, "PVTI_added")]),
    );

    expect(removeItem(draft, id)).toBe(draft);
  });

  // 取り除いた epic を親に指していた子は、親なしで作られる。黙って起こさない
  // （ADR 0024）ので、画面に出す側に残す。
  it("取り除いた epic の子は、親なしと出る", () => {
    let draft = addItem(createDraft(sample()));
    const id = last(draft).item.localId;
    draft = setParent(setKind(draft, id, "epic"), "i3", { localId: id });
    draft = removeItem(draft, id);

    expect(orphanedLocalIds(draft)).toEqual(new Set(["i3"]));
    expect(sentItem(draft, "i3").parentLocalId).toBeUndefined();
  });
});

describe("親の epic を付け替える（#436）", () => {
  // 3 つの epic のうち e2 は issue に倒してある。e3 はこの下書きから作って
  // 選択が外れている（ADR 0052）。
  function sample3(): Draft {
    let draft = createDraft({
      ...sample(),
      items: [epic("e1"), epic("e2"), epic("e3"), issue("i1", "e1"), issue("i2")],
    });
    draft = setKind(draft, "e2", "issue");
    draft = markCreated(
      draft,
      createdRun([{ ...created("e3", "PVTI_e3"), kind: "epic" }]),
    );
    return draft;
  }

  // 候補は下書きにある epic すべて。作成済みで選択の外れた epic も出す
  // （#436 の決めたこと）。自分自身と、issue に倒した項目は出さない。
  it("候補は、いま epic の項目すべて", () => {
    const ids = parentCandidates(sample3()).map((d) => d.item.localId);
    expect(ids).toEqual(["e1", "e3"]);
  });

  it("付け替えた親で送る", () => {
    let draft = sample3();
    draft = setParent(draft, "i2", { localId: "e1" });
    expect(sentItem(draft, "i2").parentLocalId).toBe("e1");

    draft = setParent(draft, "i1", undefined);
    expect(sentItem(draft, "i1").parentLocalId).toBeUndefined();
    expect(orphanedLocalIds(draft).has("i1")).toBe(false);
  });

  // 作った epic は GitHub にあるので、選択が外れたままでも書き換えずに親にできる
  // （ADR 0134）。**epic を勝手に選び直さない**（ADR 0052）。
  it("選択の外れた作成済みの epic を親にしたら、書き換えずにその子として送る", () => {
    const draft = setParent(sample3(), "i2", { localId: "e3" });

    expect(shownParentOf(draft, "i2", [])).toEqual({ localId: "e3" });
    expect(orphanedLocalIds(draft).size).toBe(0);
    expect(createdParentOf(draft, "i2")?.item.localId).toBe("e3");
    expect(sentIds(draft)).not.toContain("e3");
    expect(sentItem(draft, "i2").parentItemId).toBe("PVTI_e3");
    expect(sentItem(draft, "i2").parentLocalId).toBeUndefined();

    // 選び直せば、作った ID の書き換えと一緒に送られてつながる。
    const reselected = toggleItem(draft, "e3");
    expect(sentItem(reselected, "i2").parentLocalId).toBe("e3");
    expect(sentItem(reselected, "i2").parentItemId).toBeUndefined();
    expect(sentItem(reselected, "e3").previousItemId).toBe("PVTI_e3");
  });

  // 作っていない epic は GitHub に無いので、選択が外れていれば親なしと出す。
  it("選択の外れた、作っていない epic を親にしたら、親なしと出す", () => {
    let draft = setParent(sample3(), "i2", { localId: "e1" });
    draft = toggleItem(draft, "e1");
    draft = toggleItem(draft, "i2");

    expect(orphanedLocalIds(draft)).toEqual(new Set(["i2"]));
    expect(createdParentOf(draft, "i2")).toBeUndefined();
    expect(sentItem(draft, "i2").parentLocalId).toBeUndefined();
    expect(sentItem(draft, "i2").parentItemId).toBeUndefined();
  });

  // 付け替えた先の epic を外すと、子も一緒に外れる（ADR 0024 の連動は新しい親に従う）。
  it("付け替えた先の epic を外すと、子も外れる", () => {
    let draft = setParent(createDraft(sample()), "i3", { localId: "e1" });
    draft = toggleItem(draft, "e1");
    expect(selectedIds(draft)).toEqual([]);
  });

  // 親が epic でなくなったら、欄は「なし」を出す。送るものもそれと同じ。
  // 種別を epic に戻せば親も戻る（`setKind` は親を消さない）。
  it("親を issue に倒したら欄は「なし」、戻せば親も戻る", () => {
    let draft = setKind(createDraft(sample()), "e1", "issue");
    expect(shownParentOf(draft, "i1", [])).toBeUndefined();

    draft = setKind(draft, "e1", "epic");
    expect(shownParentOf(draft, "i1", [])).toEqual({ localId: "e1" });
  });
});

// 親に GitHub にある epic を書き換えずに指す（ADR 0134）。
describe("GitHub にある epic を親にする", () => {
  /** 注釈の「GitHub にある」もの。epic が 1 件、issue が 1 件。 */
  const previous: SyncItem[] = [
    { ...created("e9", "PVTI_e9"), title: "決済フロー" },
    { ...created("i9", "PVTI_i9"), title: "Stripe" },
  ];

  // W1. 作れた epic の子だけが残った。epic は送らず、子は作った epic を itemId で
  // 指す。押す前には「作成済みの epic の子として作られる」と言い、親なしとは言わない。
  it("作れた epic の子は、epic を送らずにその epic を指して送る", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );

    expect(sentIds(draft)).toEqual(["i1", "i2", "i3"]);
    expect(sentItem(draft, "i1")).toMatchObject({ parentItemId: "PVTI_e1" });
    expect(sentItem(draft, "i1")).not.toHaveProperty("parentLocalId");
    expect(sentItem(draft, "i3")).not.toHaveProperty("parentItemId");
    expect(createdParentOf(draft, "i1")?.item.localId).toBe("e1");
    expect(createdParentOf(draft, "i3")).toBeUndefined();
    expect(orphanedLocalIds(draft).size).toBe(0);
  });

  // W1 と粒度。epic を選ばずに子だけ送っても、GitHub にある epic の下に作るので
  // 粒度 epic で止めない（サーバーの粒度の検査と同じ）。
  it("粒度 epic でも、作れた epic の子だけを送れる", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    expect(blockingReasons(draft, "epic")).toEqual([]);

    // 親の無い issue だけなら、これまでどおり止める。
    const orphansOnly = toggleItem(toggleItem(draft, "i1"), "i2");
    expect(blockingReasons(orphansOnly, "epic")).toEqual([
      "粒度に epic を指定しているので、epic を少なくとも 1 件選んでください。",
    ]);
  });

  // W2. 作れた epic を選び直したら、これまでどおり書き換えと一緒に localId で送る。
  it("作れた epic を選び直したら、localId で指す", () => {
    let draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1")]),
    );
    draft = toggleItem(draft, "e1");

    expect(sentItem(draft, "i1")).toMatchObject({ parentLocalId: "e1" });
    expect(sentItem(draft, "i1")).not.toHaveProperty("parentItemId");
    expect(createdParentOf(draft, "i1")).toBeUndefined();
  });

  // W3. 親の欄で GitHub にある epic を選ぶ。選んだことは手直しに数える。
  it("GitHub にある epic を選ぶと itemId で送り、手直しに数える", () => {
    const original = createDraft(sample());
    const draft = setParent(original, "i3", { itemId: "PVTI_e9" });

    expect(sentItem(draft, "i3")).toMatchObject({ parentItemId: "PVTI_e9" });
    expect(sentItem(draft, "i3")).not.toHaveProperty("parentLocalId");
    expect(shownParentOf(draft, "i3", previous)).toEqual({ itemId: "PVTI_e9" });
    expect(draftEdited(draft, original)).toBe(true);

    // 下書きの epic に付け替えたら、itemId は残さない（2 つは同時に持てない）。
    const back = setParent(draft, "i3", { localId: "e1" });
    expect(sentItem(back, "i3")).toMatchObject({ parentLocalId: "e1" });
    expect(sentItem(back, "i3")).not.toHaveProperty("parentItemId");
  });

  // W4. 選んでいる下書きの epic がその item を書き換えるなら、書き換えた後の
  // タイトルを親にするため localId で指す。サーバーは itemId で指すのを 400 で弾く。
  it("書き換える epic を指したら、その下書きの epic を localId で指す", () => {
    const answer: Interpretation = {
      ...sample(),
      items: [{ ...epic("e1"), previousItemId: "PVTI_e9" }, issue("i3")],
    };
    let draft = setParent(createDraft(answer), "i3", { itemId: "PVTI_e9" });

    expect(sentItem(draft, "i3")).toMatchObject({ parentLocalId: "e1" });
    expect(sentItem(draft, "i3")).not.toHaveProperty("parentItemId");

    // 並びも送るものと揃え、書き換える epic の下に置く。
    const heads = (x: Draft) =>
      draftGroups(x, previous).map((g) => g.epic?.localId ?? g.onGitHub?.itemId);
    expect(heads(draft)).toEqual(["e1"]);

    // 選択を外した epic は書き換えないので、子は GitHub にある epic を指し、その下に並ぶ。
    const deselected = toggleItem(draft, "e1");
    expect(sentItem(deselected, "i3")).toMatchObject({ parentItemId: "PVTI_e9" });
    expect(heads(deselected)).toEqual(["e1", "PVTI_e9"]);

    // 書き換えをやめたら（新しく作るに倒したら）、GitHub にある epic を指す。
    draft = setUpdatesPrevious(draft, "e1", false);
    expect(sentItem(draft, "i3")).toMatchObject({ parentItemId: "PVTI_e9" });
    expect(heads(draft)).toEqual(["e1", "PVTI_e9"]);
  });

  // W6. 届いたか分からない epic は ID が無いので指せない。親なしのまま。
  it("届いたか分からない epic の子は、親なしと出す", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([{ ...created("e1", ""), confirmed: false }]),
    );

    expect(orphanedLocalIds(draft)).toEqual(new Set(["i1", "i2"]));
    expect(sentItem(draft, "i1")).not.toHaveProperty("parentItemId");
    expect(createdParentOf(draft, "i1")).toBeUndefined();
  });

  // 候補は GitHub にある epic だけ。この下書きから作った epic は下書きの epic として
  // 出ているので重ねない。
  it("候補は GitHub にある epic で、この下書きから作ったものは除く", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e9")]),
    );
    expect(
      githubParentCandidates(createDraft(sample()), previous).map((it) => it.itemId),
    ).toEqual(["PVTI_e9"]);
    expect(githubParentCandidates(draft, previous)).toEqual([]);
  });

  // 候補に無い item を指したままなら、欄は「なし」を出す。
  it("候補に無い epic を指していたら、欄は「なし」", () => {
    const draft = setParent(createDraft(sample()), "i3", { itemId: "PVTI_gone" });
    expect(shownParentOf(draft, "i3", previous)).toBeUndefined();
  });

  // GitHub にある epic を親に選んだあと、その epic を書き換える下書きの epic だけを
  // 送った。候補からは外れるが、子が送る親はその item のまま。欄も同じ親を出す。
  it("親に選んだ epic を下書きの epic が書いたら、欄はその下書きの epic を出す", () => {
    const draft = markCreated(
      setParent(createDraft(sample()), "i3", { itemId: "PVTI_e9" }),
      createdRun([created("e1", "PVTI_e9")]),
    );

    expect(githubParentCandidates(draft, previous)).toEqual([]);
    expect(sentItem(draft, "i3")).toMatchObject({ parentItemId: "PVTI_e9" });
    expect(shownParentOf(draft, "i3", previous)).toEqual({ localId: "e1" });
  });

  // 親に選んだ epic を、選んでいる下書きの項目が issue に倒して書き換える。子は
  // 親なしで送られるので、並びでも GitHub の epic のまとまりに置かない。
  it("親に選んだ epic を issue に倒して書き換えるなら、子は親なしに並ぶ", () => {
    let draft = setParent(createDraft(sample()), "i3", { itemId: "PVTI_e9" });
    draft = {
      ...draft,
      items: draft.items.map((d) =>
        d.item.localId === "i1"
          ? {
              ...d,
              updatesPrevious: true,
              item: { ...d.item, previousItemId: "PVTI_e9" },
            }
          : d,
      ),
    };

    expect(sentItem(draft, "i3")).not.toHaveProperty("parentItemId");
    expect(sentItem(draft, "i3")).not.toHaveProperty("parentLocalId");
    const groups = draftGroups(draft, previous);
    expect(groups.some((g) => g.onGitHub?.itemId === "PVTI_e9")).toBe(false);
    const last = groups.at(-1);
    expect(last?.epic).toBeUndefined();
    expect(last?.onGitHub).toBeUndefined();
    expect(last?.issues.map((it) => it.localId)).toContain("i3");
  });

  // 並びでは GitHub にある epic のまとまりに置く。「epic に属さない issue」に並べると、
  // 親を付けたのに親なしに見える。
  it("GitHub にある epic を親にした issue は、その epic のまとまりに並ぶ", () => {
    const draft = setParent(createDraft(sample()), "i3", { itemId: "PVTI_e9" });
    const groups = draftGroups(draft, previous);

    expect(groups.map((g) => g.epic?.localId ?? g.onGitHub?.itemId ?? "-")).toEqual([
      "e1",
      "PVTI_e9",
    ]);
    expect(groups[1]?.issues.map((it) => it.localId)).toEqual(["i3"]);
    // 並べ替えのために写しを作っても、渡すのは下書きの項目そのもの。
    expect(groups[1]?.issues[0]).toBe(draft.items[3]?.item);
  });
});

// 項目ごとの見え方（#565）。1 件の `DraftItem` から何で決まるかを固定する。
// 文言はコンポーネントが選ぶので、ここでは真偽値と番号だけを見る。
describe("itemViews", () => {
  function view(draft: Draft, localId: string) {
    const v = itemViews(draft).get(localId);
    if (!v) throw new Error(`${localId} の見え方が無い`);
    return v;
  }

  // 絵解いたままの項目。どの印も立たない。
  it("絵解いたままの項目は、選択と番号だけが立つ", () => {
    const draft = createDraft(sample());

    expect(view(draft, "i2")).toEqual({
      ordinal: 3,
      selected: true,
      createdItem: false,
      rewritten: false,
      unconfirmed: false,
      locked: false,
      updatesPrevious: false,
      besideConverted: false,
      orphan: false,
      removable: false,
      staysOpen: false,
    });
    expect(view(toggleItem(draft, "i2"), "i2").selected).toBe(false);
  });

  // 並びの位置で振り直さない。切れると: 取り除いた項目の後ろの番号が詰まる（#552）。
  it("番号は下書きの番号そのもの", () => {
    const withTwo = addItem(addItem(createDraft(sample())));
    const draft = removeItem(withTwo, withTwo.items[4]!.item.localId);
    const ids = draft.items.map((d) => d.item.localId);

    expect(ids.map((id) => view(draft, id).ordinal)).toEqual([1, 2, 3, 4, 6]);
  });

  // 切れると: 作った項目も書き換えた項目も同じ印になる（#513）。
  it("作った項目と、そのうち書き換えたものを分ける", () => {
    const first = markCreated(
      createDraft(sample()),
      createdRun([created("e1", "PVTI_e1"), created("i1", "PVTI_i1")]),
    );
    const draft = markCreated(
      toggleItem(first, "i1"),
      createdRun([{ ...created("i1", "PVTI_i1"), action: "updated" }], 2),
    );

    expect(view(draft, "e1")).toMatchObject({ createdItem: true, rewritten: false });
    expect(view(draft, "i1")).toMatchObject({ createdItem: true, rewritten: true });
    expect(view(draft, "i2")).toMatchObject({ createdItem: false, rewritten: false });
  });

  // 送り先の分からない作成だけが送れない（ADR 0056）。更新は相手の ID が
  // 分かっているので、未確定でも送れる。
  it("未確定の作成は送れず、未確定の更新は送れる", () => {
    const draft = markCreated(
      createDraft(sample()),
      createdRun([lostCreate("e1"), lostUpdate("i1", "PVTI_i1")]),
    );

    expect(view(draft, "e1")).toMatchObject({
      unconfirmed: true,
      locked: true,
      createdItem: false,
    });
    expect(view(draft, "i1")).toMatchObject({
      unconfirmed: true,
      locked: false,
      createdItem: true,
    });
    expect(view(draft, "i2")).toMatchObject({ unconfirmed: false, locked: false });
  });

  // LLM の答えではなく、従うかどうかの選択を返す（#112）。
  it("更新に従うかは、項目の選択を返す", () => {
    const draft = createDraft({
      summary: "s",
      contentHash: "h",
      items: [
        { localId: "n1", kind: "issue", title: "t", body: "", previousItemId: "PVTI_a" },
      ],
    });

    expect(view(draft, "n1").updatesPrevious).toBe(true);
    expect(view(setUpdatesPrevious(draft, "n1", false), "n1").updatesPrevious).toBe(
      false,
    );
  });

  // 切れると: 選択を外した項目にも「もう 1 つ作ります」と出る。
  it("変換された issue の代わりに作るのは、選んで新しく作るに倒した項目だけ", () => {
    const base = markUnavailable(
      createDraft({
        summary: "s",
        contentHash: "h",
        items: [
          {
            localId: "n1",
            kind: "issue",
            title: "t",
            body: "",
            previousItemId: "PVTI_a",
          },
          {
            localId: "n2",
            kind: "issue",
            title: "t",
            body: "",
            previousItemId: "PVTI_b",
          },
        ],
      }),
      [
        { itemId: "PVTI_a", reason: "converted" },
        { itemId: "PVTI_b", reason: "deleted" },
      ],
    );
    const draft = setUpdatesPrevious(setUpdatesPrevious(base, "n1", false), "n2", false);

    expect(view(base, "n1").besideConverted).toBe(false);
    expect(view(draft, "n1").besideConverted).toBe(true);
    expect(view(toggleItem(draft, "n1"), "n1").besideConverted).toBe(false);
    // 消された更新先は残らないので、もう 1 つにはならない。
    expect(view(draft, "n2").besideConverted).toBe(false);
  });

  // 切れると: 親の epic を外しても子に「epic に属さない issue」と出ない。
  it("親を失う issue だけが取り残される", () => {
    // epic を外すと子も外れる。子だけ選び直す。
    const draft = toggleItem(toggleItem(createDraft(sample()), "e1"), "i1");

    expect(view(draft, "i1").orphan).toBe(true);
    // 選ばれていない issue は数えない（`orphanedLocalIds`）。
    expect(view(draft, "i2").orphan).toBe(false);
    expect(view(draft, "i3").orphan).toBe(false);
    expect(view(createDraft(sample()), "i1").orphan).toBe(false);
  });

  // 足した項目で、まだ送っていないものだけ（#436）。
  it("取り除けるのは足して送っていない項目だけ", () => {
    const draft = addItem(createDraft(sample()));
    const added = draft.items.at(-1)!.item.localId;

    expect(view(draft, added).removable).toBe(true);
    expect(view(draft, "i1").removable).toBe(false);
    const sent = markCreated(draft, createdRun([created(added, "PVTI_n")]));
    expect(view(sent, added).removable).toBe(false);
  });
});
