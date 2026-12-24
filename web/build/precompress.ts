import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { constants, gzip } from "node:zlib";

import type { Plugin } from "vite";

/**
 * 圧縮した写しを作る拡張子。文字のファイルだけ。woff2 や画像は中で圧縮済みで、
 * もう一度縮めても小さくならない。
 */
const TEXT = new Set([".css", ".html", ".js", ".json", ".svg", ".txt"]);

/** これより小さいものは縮めない。減る量がヘッダの長さと変わらない。 */
const MIN_BYTES = 1024;

const gzipAsync = promisify(gzip);

/**
 * `dir` の下の文字のファイルの隣に、gzip で縮めた写し（`<名前>.gz`）を置く。
 * 作った写しのパスを返す。
 */
export async function writeGzipCopies(dir: string): Promise<string[]> {
  const written: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !TEXT.has(path.extname(entry.name))) continue;

    const file = path.join(entry.parentPath, entry.name);
    const raw = await readFile(file);
    if (raw.length < MIN_BYTES) continue;

    const packed = await gzipAsync(raw, { level: constants.Z_BEST_COMPRESSION });
    if (packed.length >= raw.length) continue;

    await writeFile(`${file}.gz`, packed);
    written.push(`${file}.gz`);
  }
  return written;
}

/**
 * 画面の成果物に、gzip で縮めた写しを添える（#618、ADR 0032 の追記）。
 *
 * 配るのは etoki 自身で（`internal/httpapi/webui.go`）、`Accept-Encoding` を見て
 * 写しのほうを返す。**拡張子 `.gz` は両方で揃える。** 片方だけ変えても画面は動き、
 * 縮まずに配られるだけなので、`web/e2e-stack/assets.spec.ts` が見ている。
 *
 * **書き出しがすべて済んでから走らせる**（`closeBundle`）。`writeBundle` は
 * プラグインどうしで並んで走るので、ほかのプラグインが書いている途中のファイルを
 * 読みうる。
 */
export function precompress(): Plugin {
  let dir: string | undefined;
  return {
    name: "etoki:precompress",
    apply: "build",
    // 出力先は引数で受け取る。outDir を読み直すと、設定を変えたときにここだけ
    // 古い場所を縮める。
    writeBundle(options) {
      dir = options.dir;
    },
    closeBundle: {
      order: "post",
      async handler() {
        if (dir !== undefined) await writeGzipCopies(dir);
      },
    },
  };
}
