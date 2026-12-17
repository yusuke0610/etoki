import { readFileSync } from "node:fs";

import { describe, expect, test } from "bun:test";

import { ACCEPTED_PATH, auditArgs, parseAccepted } from "./web-audit";

const row = (...cols: string[]) => cols.join("\t");
const ok = row("GHSA-238p-pmpm-9mq7", "katex", "2026-12-17", "mermaid の経路");

describe("parseAccepted", () => {
  test("4 列を読み、空行と # の行は飛ばす", () => {
    const text = ["# 見出し", "", ok, ""].join("\n");
    expect(parseAccepted(text)).toEqual([
      {
        id: "GHSA-238p-pmpm-9mq7",
        pkg: "katex",
        date: "2026-12-17",
        reason: "mermaid の経路",
      },
    ]);
  });

  test("コメントと空行だけの一覧は、空として読む", () => {
    expect(parseAccepted("")).toEqual([]);
    expect(parseAccepted("# 見出し\n\n# 説明\n")).toEqual([]);
  });

  test("CRLF の行も読む", () => {
    expect(parseAccepted(`${ok}\r\n`)).toHaveLength(1);
  });

  // 理由の無い受け入れを通さない（ADR 0142）。切れると: 理由の列を落とした行が通る。
  test("列が 4 つでなければ、行番号を添えて投げる", () => {
    const text = ["# 見出し", row("GHSA-238p-pmpm-9mq7", "katex", "2026-12-17")].join(
      "\n",
    );
    expect(() => parseAccepted(text)).toThrow(`${ACCEPTED_PATH}:2: タブで区切った 4 列`);
  });

  test("理由が空白だけなら投げる", () => {
    expect(() =>
      parseAccepted(row("GHSA-238p-pmpm-9mq7", "katex", "2026-12-17", "  ")),
    ).toThrow("4 列目の理由が空です");
  });

  test("パッケージが空なら投げる", () => {
    expect(() =>
      parseAccepted(row("GHSA-238p-pmpm-9mq7", "", "2026-12-17", "理由")),
    ).toThrow("2 列目のパッケージが空です");
  });

  // bun audit の数値の ID は版ごとに別の番号が付くので、GHSA の ID に揃える。
  test("GHSA の ID でなければ投げる", () => {
    expect(() => parseAccepted(row("1241206", "katex", "2026-12-17", "理由"))).toThrow(
      "1 列目は GHSA の ID",
    );
  });

  test("日付が YYYY-MM-DD でなければ投げる", () => {
    expect(() =>
      parseAccepted(row("GHSA-238p-pmpm-9mq7", "katex", "2026/12/17", "理由")),
    ).toThrow("3 列目は受け入れた日");
  });

  test("同じ ID が 2 回載っていたら投げる", () => {
    expect(() => parseAccepted([ok, ok].join("\n"))).toThrow(
      `${ACCEPTED_PATH}:2: GHSA-238p-pmpm-9mq7 が 2 回載っています`,
    );
  });
});

describe("auditArgs", () => {
  // 切れると: 開発時だけの依存でも落ちるか、受け入れたものでも落ちる。
  test("同梱されるものだけを見て、受け入れたものを 1 件ずつ外す", () => {
    const accepted = parseAccepted(
      [ok, row("GHSA-r5fr-rjxr-66jc", "lodash-es", "2026-12-17", "理由")].join("\n"),
    );
    expect(auditArgs(accepted)).toEqual([
      "audit",
      "--production",
      "--ignore=GHSA-238p-pmpm-9mq7",
      "--ignore=GHSA-r5fr-rjxr-66jc",
    ]);
  });
});

// 置いてある一覧そのものが読めること。形の崩れた行を足すと、週 1 の検査で初めて
// 落ちるのではなく、make test で落ちる。件数は見ない。最後の 1 件を消して空に
// なった一覧も正しい（ADR 0142 の消す手順のあとに make test を落とさない）。
test("リポジトリの受け入れの一覧が読める", () => {
  expect(() => parseAccepted(readFileSync(ACCEPTED_PATH, "utf8"))).not.toThrow();
});
