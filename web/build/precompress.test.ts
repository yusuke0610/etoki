import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

import { afterEach, beforeEach, expect, it } from "vitest";

import { writeGzipCopies } from "./precompress.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "etoki-precompress-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const long = "console.log('etoki');\n".repeat(200);

it("文字のファイルの隣に、元に戻せる写しを置く", async () => {
  await mkdir(path.join(dir, "assets"));
  await writeFile(path.join(dir, "assets", "app-abc.js"), long);

  await writeGzipCopies(dir);

  const packed = await readFile(path.join(dir, "assets", "app-abc.js.gz"));
  expect(packed.length).toBeLessThan(long.length);
  expect(gunzipSync(packed).toString()).toBe(long);
  // 元のファイルは残す。gzip を受けない相手と範囲指定にはこちらを返す。
  expect(await readFile(path.join(dir, "assets", "app-abc.js"), "utf8")).toBe(long);
});

// どちらも縮めても減らない。写しを置くと、配る側はそれを選んでしまう。
it("小さいファイルと、圧縮済みの形式には置かない", async () => {
  await writeFile(path.join(dir, "small.js"), "x".repeat(1023));
  await writeFile(path.join(dir, "font.woff2"), long);

  expect(await writeGzipCopies(dir)).toEqual([]);
  expect((await readdir(dir)).sort()).toEqual(["font.woff2", "small.js"]);
});
