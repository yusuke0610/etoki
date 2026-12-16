import { describe, expect, test } from "bun:test";

import {
  ancestorClaudeMds,
  listedFiles,
  loadFor,
  matches,
  onDisk,
  parsePaths,
  type Rule,
  worstLoad,
} from "./rules-budget";

describe("parsePaths", () => {
  test("paths の下の項目だけを読み、コメントと次のキーは飛ばす", () => {
    const text = [
      "---",
      "paths:",
      '  - "internal/**"',
      "  # 説明のコメント",
      "  - 'web/src/**/*.ts'",
      "other: x",
      '  - "not/a/path"',
      "---",
      "",
      "# 本文",
    ].join("\n");
    expect(parsePaths(text)).toEqual(["internal/**", "web/src/**/*.ts"]);
  });

  test("front matter が無い rule は常時載るものとして扱う", () => {
    // 落とすと、paths を書き忘れた rule がどの場面にも数えられず、上限を素通りする。
    expect(parsePaths("# 本文だけ")).toEqual(["**"]);
  });

  test("paths が空なら常時載る", () => {
    expect(parsePaths("---\ndescription: x\n---\n")).toEqual(["**"]);
  });
});

describe("ancestorClaudeMds", () => {
  test("ルートから順に、在るものだけを返す", () => {
    const have = new Set(["CLAUDE.md", "web/CLAUDE.md", "web/src/board/CLAUDE.md"]);
    expect(
      ancestorClaudeMds("web/src/board/annotations/X.tsx", (p) => have.has(p)),
    ).toEqual(["CLAUDE.md", "web/CLAUDE.md", "web/src/board/CLAUDE.md"]);
  });
});

describe("matches", () => {
  test("`**/` は 0 段の階層にも当たる", () => {
    // Claude Code の paths と同じ読み方。当たらないと、ルート直下の Go のテストで
    // test-effectiveness を数え漏らす。
    expect(matches("**/*_test.go", "etoki_test.go")).toBe(true);
    expect(matches("**/*_test.go", "internal/domain/scene_test.go")).toBe(true);
  });

  test("拡張子で絞った glob は CSS に当たらない", () => {
    expect(matches("web/src/**/*.ts", "web/src/board/board.css")).toBe(false);
  });
});

const claudeMds = new Map([
  ["CLAUDE.md", 100],
  ["web/CLAUDE.md", 20],
  ["internal/CLAUDE.md", 7],
]);
const rules: Rule[] = [
  { path: ".claude/rules/ts.md", globs: ["web/src/**/*.ts"], chars: 3 },
  { path: ".claude/rules/go.md", globs: ["internal/**"], chars: 5 },
];

describe("loadFor", () => {
  test("上の階層の CLAUDE.md と当たる rules を全部足す", () => {
    const l = loadFor("web/src/a.ts", claudeMds, rules);
    expect(l.total).toBe(123);
    expect(l.parts.map((p) => p.path)).toEqual([
      "CLAUDE.md",
      "web/CLAUDE.md",
      ".claude/rules/ts.md",
    ]);
  });

  test("どこも触らない場面はルートだけ", () => {
    expect(loadFor(null, claudeMds, rules).total).toBe(100);
  });
});

describe("worstLoad", () => {
  const scene = { name: "web", prefix: "web/src/", limit: 0 };

  test("場面の中でいちばん多く載るファイルを選ぶ", () => {
    // CSS は ts.md が当たらないので 120、ts は 123。少ない側を選ぶ実装を落とす。
    const w = worstLoad(
      scene,
      ["web/src/a.css", "web/src/a.ts", "internal/x.go"],
      claudeMds,
      rules,
    );
    expect(w.file).toBe("web/src/a.ts");
    expect(w.total).toBe(123);
  });

  test("規約そのもの（Markdown）を触る場面は数えない", () => {
    const w = worstLoad(scene, ["web/src/a.css", "web/src/CLAUDE.md"], claudeMds, [
      { path: ".claude/rules/docs.md", globs: ["**/*.md"], chars: 50 },
    ]);
    expect(w.file).toBe("web/src/a.css");
    expect(w.total).toBe(120);
  });

  test("接頭辞の外のファイルは見ない", () => {
    const w = worstLoad(scene, ["internal/x.go"], claudeMds, rules);
    expect(w.total).toBe(0);
  });
});

describe("listedFiles", () => {
  test("NUL で割り、ASCII の外の文字を含むパスもそのまま返す", () => {
    // 改行で割る実装に戻すと、1 つの文字列のまま返って落ちる。
    const out = ".claude/rules/追加.md\0CLAUDE.md\0";
    expect(listedFiles(out, () => true)).toEqual([".claude/rules/追加.md", "CLAUDE.md"]);
  });

  test("ディスクに無いパス（ステージしていない削除）は落とす", () => {
    const out = "CLAUDE.md\0web/CLAUDE.md\0";
    expect(listedFiles(out, (p) => p !== "web/CLAUDE.md")).toEqual(["CLAUDE.md"]);
  });
});

describe("onDisk", () => {
  const failWith = (code: string) => () => {
    throw Object.assign(new Error(code), { code });
  };

  test("無い（ENOENT）ときだけ false を返す", () => {
    expect(onDisk("x", () => ({}))).toBe(true);
    expect(onDisk("x", failWith("ENOENT"))).toBe(false);
  });

  test("権限エラーなど、ほかの失敗は投げる", () => {
    // existsSync に戻すと false になり、読めない規約を数えずに通す。
    expect(() => onDisk("x", failWith("EACCES"))).toThrow("EACCES");
  });
});
