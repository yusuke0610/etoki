/** 行単位の差分の 1 行。 */
export type DiffLine = {
  kind: "same" | "removed" | "added";
  text: string;
};

/**
 * 突き合わせを諦める大きさ（比べる行数の積）。
 *
 * **上限いっぱいの本文でも画面を止めない。** 突き合わせは行数の積に比例し、
 * 本文の上限（`domain.MaxBodyRunes`）いっぱいに短い行が並ぶと、積は億を超える。
 * メインスレッドが止まり、キャンバスごと固まる（`.claude/rules/validation-boundaries.md`）。
 * 超えたら、前後の同じ行を除いた残りを「全部消えて全部入る」として出す。
 * 読みにくくはなるが、消えるものと入るものは全部見える。
 */
const MAX_CELLS = 250_000;

/**
 * 前と後の本文を行単位で突き合わせる（ADR 0125）。
 *
 * 押す前に「何が消えて何が入るか」を見せるためのもの。**整形しない。** 改行
 * コードだけ揃え（GitHub の画面で直すと CRLF になる）、空白は揃えない。送る
 * のはこのテキストそのもので、揃えると見せたものと書くものがずれる。
 *
 * 前後の同じ行を先に除き、残りを最長共通部分列で突き合わせる。
 */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);

  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }

  const same = (lines: string[]): DiffLine[] =>
    lines.map((text) => ({ kind: "same", text }));
  const midA = a.slice(head, a.length - tail);
  const midB = b.slice(head, b.length - tail);

  return [
    ...same(a.slice(0, head)),
    ...diffMiddle(midA, midB),
    ...same(a.slice(a.length - tail)),
  ];
}

function splitLines(s: string): string[] {
  // 空の本文は 0 行。[""] にすると「空行が 1 行消えた」と出る。
  if (s === "") return [];
  return s.replace(/\r\n/g, "\n").split("\n");
}

function diffMiddle(a: string[], b: string[]): DiffLine[] {
  const removed = a.map((text): DiffLine => ({ kind: "removed", text }));
  const added = b.map((text): DiffLine => ({ kind: "added", text }));
  if (a.length === 0 || b.length === 0 || a.length * b.length > MAX_CELLS) {
    return [...removed, ...added];
  }

  // lcs(i, j) は a[i:] と b[j:] の最長共通部分列の長さ。1 本の配列に詰める。
  const width = b.length + 1;
  const table = new Int32Array((a.length + 1) * width);
  const lcs = (i: number, j: number): number => table[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * width + j] =
        a[i] === b[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a[i] ?? "";
    const y = b[j] ?? "";
    if (x === y) {
      out.push({ kind: "same", text: x });
      i++;
      j++;
    } else if (lcs(i + 1, j) >= lcs(i, j + 1)) {
      out.push({ kind: "removed", text: x });
      i++;
    } else {
      out.push({ kind: "added", text: y });
      j++;
    }
  }
  // **残りは 1 行ずつ足す。** `push(...rest)` と引数に展開すると、行数がエンジンの
  // 引数の上限を超えたところで RangeError になる。
  for (; i < a.length; i++) out.push({ kind: "removed", text: a[i] ?? "" });
  for (; j < b.length; j++) out.push({ kind: "added", text: b[j] ?? "" });
  return out;
}
