// 自動で読まれる規約の字数を、載る場面ごとに数えて上限で止める（#406）。
//
// 規約は「どこを触るときに要るか」で分けてあり（ADR 0111）、合計ではなく場面ごとに
// 載る。だから上限も場面ごとに置く。1 つの場面に載るのは、触ったファイルの上の
// 階層の `CLAUDE.md`（ルートを含む）と、`paths` がそのファイルに当たる
// `.claude/rules/*.md` を足したもの。
//
// 場面の中では、いちばん多く載るファイルで判定する。同じ場面のどこを触っても
// 上限に収まる、を約束にするため。

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

import { countChars } from "./token-report";

/**
 * 場面ごとの上限（文字数、コードポイント）。**値はここにだけ置く**（#406 の
 * 「決めたこと」）。指摘を規約に還して超えたら、その PR の中で縮めるか置き場所を
 * 変える。上げるなら、なぜ上げるかを ADR 0140 の追記に残す。
 */
export const SCENES: readonly Scene[] = [
  { name: "常時", prefix: null, limit: 8_000 },
  { name: "web/src/ を触る", prefix: "web/src/", limit: 45_000 },
  { name: "internal/ を触る", prefix: "internal/", limit: 30_000 },
];

export type Scene = {
  name: string;
  /** この接頭辞を持つファイルを触る場面。`null` はどこも触らない（ルートの `CLAUDE.md` だけ）。 */
  prefix: string | null;
  limit: number;
};

export type Rule = { path: string; globs: string[]; chars: number };

/**
 * rules の front matter から `paths` の glob を取り出す。YAML の読み手を足さずに
 * 済ませるため、`paths:` の下の `- "..."` の行だけを読む。コメントの行は飛ばす。
 * `paths` が無い rule は常時載るので、`["**"]` として扱う。
 */
export function parsePaths(text: string): string[] {
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  if (!m) return ["**"];
  const globs: string[] = [];
  let inPaths = false;
  for (const line of m[1].split("\n")) {
    if (/^paths:\s*$/.test(line)) {
      inPaths = true;
      continue;
    }
    if (!inPaths) continue;
    if (/^\s*#/.test(line) || line.trim() === "") continue;
    const item = /^\s+-\s+["']?([^"']+?)["']?\s*$/.exec(line);
    if (!item) {
      // インデントの無い行は次のキー。`paths` はそこで終わる。
      if (!/^\s/.test(line)) inPaths = false;
      continue;
    }
    globs.push(item[1]);
  }
  return globs.length > 0 ? globs : ["**"];
}

/** ファイルの上の階層にある `CLAUDE.md`。ルートから順に並べる。 */
export function ancestorClaudeMds(
  file: string,
  exists: (p: string) => boolean,
): string[] {
  const dirs: string[] = [];
  for (let d = dirname(file); d !== "." && d !== "/"; d = dirname(d)) dirs.unshift(d);
  return ["CLAUDE.md", ...dirs.map((d) => join(d, "CLAUDE.md"))].filter(exists);
}

export const matches = (glob: string, file: string): boolean =>
  new Bun.Glob(glob).match(file);

export type Load = {
  file: string;
  total: number;
  parts: { path: string; chars: number }[];
};

/** 1 つのファイルを触ったときに載るもの。 */
export function loadFor(
  file: string | null,
  claudeMds: Map<string, number>,
  rules: readonly Rule[],
): Load {
  const parts: { path: string; chars: number }[] = [];
  if (file === null) {
    parts.push({ path: "CLAUDE.md", chars: claudeMds.get("CLAUDE.md") ?? 0 });
  } else {
    for (const p of ancestorClaudeMds(file, (q) => claudeMds.has(q))) {
      parts.push({ path: p, chars: claudeMds.get(p) ?? 0 });
    }
    for (const r of rules) {
      if (r.globs.some((g) => matches(g, file)))
        parts.push({ path: r.path, chars: r.chars });
    }
  }
  return { file: file ?? "(なし)", total: parts.reduce((n, p) => n + p.chars, 0), parts };
}

/** 場面の中でいちばん多く載るファイル。 */
export function worstLoad(
  scene: Scene,
  files: readonly string[],
  claudeMds: Map<string, number>,
  rules: readonly Rule[],
): Load {
  if (scene.prefix === null) return loadFor(null, claudeMds, rules);
  const prefix = scene.prefix;
  let worst: Load = { file: "(なし)", total: 0, parts: [] };
  for (const f of files) {
    // 場面はコードを触るときのもの。規約そのもの（`CLAUDE.md`）を直す場面は
    // docs-consistency が載る別の場面で、上限を置く対象にしていない（#406）。
    if (!f.startsWith(prefix) || f.endsWith(".md")) continue;
    const l = loadFor(f, claudeMds, rules);
    if (l.total > worst.total) worst = l;
  }
  return worst;
}

const fmt = (n: number): string => n.toLocaleString("en-US");

/**
 * `git ls-files -z` の出力を、いまディスクにあるファイルの一覧にする。
 *
 * - **NUL で割る。** 改行区切りだと、git は ASCII の外の文字を含むパスを引用符で
 *   囲んでエスケープして返す（`core.quotePath`）。`.claude/rules/追加.md` が
 *   `".claude/rules/..."` になり、rules の接頭辞に当たらず数えられない。
 * - **消したファイルを落とす。** `--cached` はまだステージしていない削除の
 *   パスも返すので、読みに行くと ENOENT で検査が止まる。読めないほかの理由
 *   （権限など）は読む側で落ちるまま残す。
 */
export function listedFiles(out: string, exists: (p: string) => boolean): string[] {
  return out.split("\0").filter((f) => f !== "" && exists(f));
}

/**
 * ファイルがあるか。**無い（ENOENT）ときだけ false を返し、ほかの失敗は投げる。**
 * `existsSync` は親ディレクトリを辿れない権限エラーでも false を返すので、
 * 読めない規約を黙って数えずに通してしまう。
 */
export function onDisk(p: string, stat: (p: string) => unknown = statSync): boolean {
  try {
    stat(p);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
}

function main(): void {
  // 数えるのは git が見るファイルだけ（まだコミットしていないものも含める）。
  // node_modules や生成物を場面に含めない。
  const files = listedFiles(
    execFileSync(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        encoding: "utf8",
      },
    ),
    (p) => onDisk(p),
  );
  const read = (p: string): string => readFileSync(p, "utf8");

  const claudeMds = new Map(
    files
      .filter((f) => f === "CLAUDE.md" || f.endsWith("/CLAUDE.md"))
      .map((f) => [f, countChars(read(f))]),
  );
  const rules: Rule[] = files
    .filter((f) => f.startsWith(".claude/rules/") && f.endsWith(".md"))
    .map((f) => {
      const text = read(f);
      return { path: f, globs: parsePaths(text), chars: countChars(text) };
    });

  let failed = false;
  for (const scene of SCENES) {
    const w = worstLoad(scene, files, claudeMds, rules);
    const over = w.total > scene.limit;
    failed ||= over;
    console.log(
      `${over ? "NG" : "ok"} ${scene.name}: ${fmt(w.total)} / ${fmt(scene.limit)} 字（いちばん多いのは ${w.file}）`,
    );
    for (const p of w.parts) console.log(`     ${fmt(p.chars).padStart(7)}  ${p.path}`);
  }
  if (failed) {
    console.error(
      "\n自動で読まれる規約が上限を超えた。理由の言い直しを 1 文に縮めるか、" +
        "片側だけを触るときに要らないものを下の階層へ移す（#406、ADR 0140）。",
    );
    process.exit(1);
  }
}

if (import.meta.main) main();
