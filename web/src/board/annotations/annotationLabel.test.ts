import { describe, expect, it } from "vitest";

import type { AnnotationStatus, SyncItem } from "../../api/types";
import {
  annotationLabel,
  annotationLabels,
  annotationSummary,
  fieldsNotSetCount,
  fieldsNotSetNotice,
  frameLabel,
  markLabels,
  ITEM_KIND_LABEL,
  itemKinds,
} from "./annotationLabel";

describe("itemKinds", () => {
  // 作るものの種別の選択肢は表から並べる。手書きの <option> にすると、契約に
  // 種別を足したときに tsc が気づかない（#156）。
  it("表の種別を 1 つずつ、表の並びで返す", () => {
    expect(itemKinds()).toEqual(["epic", "issue"]);
    expect(itemKinds()).toEqual(Object.keys(ITEM_KIND_LABEL));
  });
});

function status(id: string, name: string): AnnotationStatus {
  return {
    id,
    name,
    granularity: "",
    interpretationInput: `input-${id}`,
    state: "uncreated",
  };
}

describe("annotationLabel", () => {
  it("名前があればそのまま使う", () => {
    expect(annotationLabel("ログイン", 0)).toBe("ログイン");
  });

  it("名前が無ければ一覧上の位置で採番する", () => {
    expect(annotationLabel("", 1)).toBe("絵2");
  });

  // Excalidraw は空白だけの名前も受け取る。見た目が「名前なし」と同じものを
  // 名前として扱うと、見出しが空欄のカードが並ぶ。
  it("空白だけの名前は名前なしとして扱う", () => {
    expect(annotationLabel("   ", 2)).toBe("絵3");
  });
});

describe("annotationLabels", () => {
  // 採番は名前の有無ではなく一覧上の位置で振る。名前ありを飛ばして数えると、
  // 「絵2」が 2 番目のカードを指さなくなる。
  it("名前ありを飛ばさずに位置で採番する", () => {
    const got = annotationLabels([
      status("a", "ログイン"),
      status("b", ""),
      status("c", ""),
    ]);

    expect(got.get("a")).toBe("ログイン");
    expect(got.get("b")).toBe("絵2");
    expect(got.get("c")).toBe("絵3");
  });

  it("空の一覧では何も引けない", () => {
    expect(annotationLabels([]).size).toBe(0);
  });

  // 注釈 ID は人が書けるので、`toString` のような名前もありうる。キャンバスから
  // 消えたその注釈で、継承した関数をキャンバスの名前と読まない（#546）。
  // 切れると: 見出しを作るところで投げ、画面ごと落ちる。
  it("キャンバスに無い注釈は、ID が継承したキーの名前でも保存済みの名前に戻る", () => {
    const got = annotationLabels([status("toString", "保存名")], {});
    expect(got.get("toString")).toBe("保存名");
  });
});

describe("markLabels", () => {
  // カードと同じ見出しを、キャンバスの名前を優先して引く。
  it("カードと同じ規則で、キャンバスの名前を優先する", () => {
    const got = markLabels(
      [status("a", "ログイン"), status("b", ""), status("c", "旧名")],
      {
        a: "",
        c: "新名",
      },
    );

    expect(got.get("a")).toBe("絵1");
    expect(got.get("b")).toBe("絵2");
    expect(got.get("c")).toBe("新名");
  });

  // パネルの境界の外で引くので、壊れた一覧で投げると画面ごと落ちる（ADR 0027）。
  // 壊れた要素を飛ばしても、番号は一覧の位置のまま。
  it("壊れた一覧でも投げず、番号は一覧の位置で振る", () => {
    const broken = [null, status("b", "")] as unknown as AnnotationStatus[];
    expect(markLabels(broken, null).get("b")).toBe("絵2");
    expect(markLabels(null as unknown as AnnotationStatus[], null).size).toBe(0);
  });

  // パネルの境界の外で引くので、ここで投げると画面ごと落ちる（#546）。
  it("キャンバスに無い注釈は、ID が継承したキーの名前でも保存済みの名前に戻る", () => {
    const got = markLabels([status("toString", ""), status("constructor", "保存名")], {});
    expect(got.get("toString")).toBe("絵1");
    expect(got.get("constructor")).toBe("保存名");
  });
});

describe("frameLabel", () => {
  it("名前があればそのまま使う", () => {
    expect(frameLabel("ただの枠")).toBe("ただの枠");
  });

  // まだ注釈でない frame は一覧に並んでいないので番号を持たない。
  // 番号を振ると、状態欄の「絵n」と食い違う番号が同じ画面に 2 種類出る。
  it("名前が無ければ番号を振らない", () => {
    expect(frameLabel("")).toBe("名前のないフレーム");
  });
});

describe("annotationSummary", () => {
  const base: AnnotationStatus = {
    id: "a1",
    name: "ログイン",
    granularity: "",
    interpretationInput: "input-a1",
    state: "uncreated",
  };

  it("選んでいない粒度と種別は「未指定」と書く", () => {
    expect(annotationSummary(base)).toBe("粒度 未指定 · 種別 未指定");
  });

  it("選んだ粒度と種別は表示名で書く", () => {
    expect(annotationSummary({ ...base, granularity: "epic", kind: "sequence" })).toBe(
      "粒度 epic · 種別 シーケンス図",
    );
  });

  // 0 件を並べると、未作成のカードがどれも同じ長さの行で埋まる。
  it("GitHub の件数は 1 件以上のときだけ添える", () => {
    const item = {
      itemId: "PVTI_1",
      kind: "issue",
      title: "t",
      body: "",
      localId: "i1",
      action: "created",
      confirmed: true,
    } as const;
    expect(annotationSummary({ ...base, items: [] })).toBe("粒度 未指定 · 種別 未指定");
    expect(
      annotationSummary({ ...base, items: [item, { ...item, itemId: "PVTI_2" }] }),
    ).toBe("粒度 未指定 · 種別 未指定 · GitHub に 2 件");
  });
});

describe("fieldsNotSetCount", () => {
  const item = (fieldsSet?: boolean): SyncItem => ({
    itemId: "PVTI_x",
    kind: "issue",
    title: "t",
    body: "",
    localId: "i1",
    action: "created",
    confirmed: true,
    ...(fieldsSet === undefined ? {} : { fieldsSet }),
  });

  // **記録していない項目（省略）を数えない**（ADR 0139）。数えると、列を足す前に
  // 作った項目すべてに打ち手の無い知らせが出る。設定し終えた項目も数えない。
  it("設定し終えなかった項目だけを数える", () => {
    expect(fieldsNotSetCount([item(false), item(true), item(), item(false)])).toBe(2);
  });

  it("1 件も無ければ 0", () => {
    expect(fieldsNotSetCount([item(true), item()])).toBe(0);
  });
});

describe("fieldsNotSetNotice", () => {
  it("件数を添えて、種別と親のことだと言う", () => {
    expect(fieldsNotSetNotice(3)).toBe("種別と親を設定できていない項目が 3 件あります。");
  });
});
