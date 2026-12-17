// 画面に同梱される web の依存の advisory を調べ、受け入れたものを外して落とす
// （#573、ADR 0142）。
//
// 受け入れた advisory は `.github/bun-audit-accepted.tsv` に 1 行 1 件で置き、ここで
// 形を検査してから `bun audit --production --ignore=…` に渡す。**理由と日付の無い
// 行は通さない。** 受け入れの一覧は、何を受け入れたかと同じだけ、なぜ受け入れたか
// を読むためのもの。

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const ACCEPTED_PATH = ".github/bun-audit-accepted.tsv";

export type Accepted = { id: string; pkg: string; date: string; reason: string };

/**
 * 受け入れの一覧を読む。空行と `#` で始まる行は飛ばす。
 *
 * 1 行はタブで区切った 4 列（GHSA の ID・パッケージ・受け入れた日・理由）。形の
 * 違う行があれば、行番号を添えて投げる。**黙って飛ばさない。** 飛ばすと、受け入れた
 * つもりの advisory で週 1 の検査が落ち続けるか、理由の無い受け入れが通る。
 */
export function parseAccepted(text: string): Accepted[] {
  const out: Accepted[] = [];
  const seen = new Set<string>();
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, "");
    if (line.trim() === "" || line.startsWith("#")) continue;
    const at = `${ACCEPTED_PATH}:${i + 1}`;
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length !== 4) {
      throw new Error(
        `${at}: タブで区切った 4 列（GHSA の ID・パッケージ・受け入れた日・理由）が要ります`,
      );
    }
    const [id, pkg, date, reason] = cols;
    if (!/^GHSA-[0-9a-z]{4}-[0-9a-z]{4}-[0-9a-z]{4}$/.test(id)) {
      throw new Error(`${at}: 1 列目は GHSA の ID（GHSA-xxxx-xxxx-xxxx）です: ${id}`);
    }
    if (pkg === "") throw new Error(`${at}: 2 列目のパッケージが空です`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new Error(`${at}: 3 列目は受け入れた日（YYYY-MM-DD）です: ${date}`);
    }
    if (reason === "") throw new Error(`${at}: 4 列目の理由が空です`);
    if (seen.has(id)) throw new Error(`${at}: ${id} が 2 回載っています`);
    seen.add(id);
    out.push({ id, pkg, date, reason });
  }
  return out;
}

/** `bun audit` に渡す引数。見るのは画面に同梱されるものだけ（#573）。 */
export function auditArgs(accepted: readonly Accepted[]): string[] {
  return ["audit", "--production", ...accepted.map((a) => `--ignore=${a.id}`)];
}

if (import.meta.main) {
  const accepted = parseAccepted(readFileSync(ACCEPTED_PATH, "utf8"));
  const run = spawnSync("bun", auditArgs(accepted), { cwd: "web", stdio: "inherit" });
  process.exit(run.status ?? 1);
}
