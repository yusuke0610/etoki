import { describe, expect, it } from "vitest";

import {
  SAVE_BATCH_CHARS,
  filesToSave,
  openedFiles,
  referencedFileIds,
  saveBatches,
} from "./files";
import type { SceneSource } from "./image";

/** 画像データ。中身で見分けられるように dataURL に印を入れる。 */
function file(id: string, mark: string) {
  return {
    id,
    mimeType: "image/png",
    dataURL: `data:image/png;base64,${mark}`,
    created: 1,
  };
}

/** キャンバスの代わり。要素と画像の実体だけを返す。 */
function canvas(elements: unknown[], files: Record<string, unknown>): SceneSource {
  return {
    getSceneElements: () => elements,
    getAppState: () => ({}),
    getFiles: () => files,
  };
}

describe("referencedFileIds", () => {
  // 同じ画像を貼った要素が 2 つあっても 1 回だけ。重ねて返すと、同じ画像を
  // 2 回送ることになる。
  it("重複を除き、要素の順に返す", () => {
    expect(
      referencedFileIds([{ fileId: "f-2" }, { fileId: "f-1" }, { fileId: "f-2" }]),
    ).toEqual(["f-2", "f-1"]);
  });
});

describe("filesToSave", () => {
  // **送るのはサーバーがまだ持っていない画像だけ**（ADR 0074）。持っている画像を
  // 送り直すと、図形を動かしただけの保存で画像を丸ごと送ることになる。
  it("サーバーが持っている画像は送らない", () => {
    const api = canvas(
      [
        { id: "a", type: "image", fileId: "held" },
        { id: "b", type: "image", fileId: "new" },
      ],
      { held: file("held", "HELD"), new: file("new", "NEW") },
    );

    const sent = filesToSave(api, new Set(["held"]));

    expect(Object.keys(sent)).toEqual(["new"]);
    expect(JSON.parse(sent.new ?? "")).toEqual(file("new", "NEW"));
  });

  // Excalidraw は消した要素の画像もキャンバスに持ち続ける（元に戻すため）。
  // 送るとサーバーが「参照されていない」で 400 を返す。
  it("参照していない画像は、キャンバスにあっても送らない", () => {
    const api = canvas([{ id: "a", type: "image", fileId: "gone", isDeleted: true }], {
      gone: file("gone", "GONE"),
      loose: file("loose", "LOOSE"),
    });

    expect(filesToSave(api, new Set())).toEqual({});
  });

  // 貼っている途中の要素は実体が遅れて届く。送れないものは送らず、`held` に
  // 入らないまま次の保存へ持ち越す。
  it("キャンバスに実体の無い画像は送らない", () => {
    const api = canvas([{ id: "a", type: "image", fileId: "pending" }], {});

    expect(filesToSave(api, new Set())).toEqual({});
  });
});

describe("saveBatches", () => {
  /** 長さが `n` 文字の画像データ。中身は見ないので、長さだけを決める。 */
  const ofLength = (n: number) => "x".repeat(n);

  // 目安は Excalidraw が貼らせる 1 枚の上限（4 MiB）を base64 にした長さ
  // （ADR 0120）。式を写すと、式を変えても通るので、値そのもので見る。
  it("1 回の目安は 4 MiB を base64 にした長さ", () => {
    expect(SAVE_BATCH_CHARS).toBe(5_592_408);
  });

  // シーンは毎回送るので、画像が無くても保存は 1 回走る。空の並びを返すと、
  // 画像の無い保存がリクエストを 1 つも出さずに終わる。
  it("送る画像が無ければ、空の束を 1 つ返す", () => {
    expect(saveBatches({})).toEqual([{}]);
  });

  it("合計が目安ちょうどなら 1 回に載せる", () => {
    const files = {
      a: ofLength(SAVE_BATCH_CHARS - 100),
      b: ofLength(100),
    };

    expect(saveBatches(files)).toEqual([files]);
  });

  // 次の回は移した画像から数え直す。前の回の合計を持ち越すと、残りが 1 枚ずつに
  // ばらける。
  it("合計が目安を 1 文字でも超えたら、超える画像から次の回に回して数え直す", () => {
    const a = ofLength(SAVE_BATCH_CHARS - 100);
    const b = ofLength(101);
    const c = ofLength(10);

    expect(saveBatches({ a, b, c })).toEqual([{ a }, { b, c }]);
  });

  // 1 枚は分けられない。目安を超える画像も弾かず、ほかの画像と混ぜずに送る。
  // 混ぜると 1 回の大きさが「最大の 1 枚」より大きくなる。
  it("1 枚で目安を超える画像は、1 枚だけで送る", () => {
    const small = ofLength(10);
    const huge = ofLength(SAVE_BATCH_CHARS + 1);
    const after = ofLength(10);

    expect(saveBatches({ small, huge, after })).toEqual([{ small }, { huge }, { after }]);
    // 先頭でも、前に空の回を作らない。空の回はシーンだけを送り直す。
    expect(saveBatches({ huge })).toEqual([{ huge }]);
  });

  // 並びは要素の順（`filesToSave`）のまま。束の中でも束どうしでも入れ替えない。
  it("並び順を保ったまま前から詰める", () => {
    const third = Math.floor(SAVE_BATCH_CHARS / 3);
    const files = {
      p: ofLength(third),
      q: ofLength(third),
      r: ofLength(third),
      s: ofLength(third),
    };

    const batches = saveBatches(files);

    expect(batches.map((b) => Object.keys(b))).toEqual([["p", "q", "r"], ["s"]]);
  });
});

describe("openedFiles", () => {
  it("開く口が返した JSON を、キャンバスに渡せる画像にする", () => {
    expect(openedFiles({ f: JSON.stringify(file("f", "F")) })).toEqual({
      f: file("f", "F"),
    });
  });

  // 読めない画像は落とす。Excalidraw が空白の画像として描くので、見えなくは
  // ならない。サーバーは持ったままなので、保存しても失われない。
  it("読めない画像は落とし、読めるものは残す", () => {
    expect(
      openedFiles({
        broken: "{",
        text: '"not an object"',
        list: "[]",
        ok: JSON.stringify(file("ok", "OK")),
      }),
    ).toEqual({ ok: file("ok", "OK") });
  });
});
