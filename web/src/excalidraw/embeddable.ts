/**
 * 中身を外のスクリプトで組み立てる埋め込み。Excalidraw は既定でこれらも埋め込む。
 *
 * etoki が配る画面は、自分が配ったものでないスクリプトを止める（ADR 0144）ので、
 * 埋め込んでも空の箱になる。
 */
const SCRIPT_BUILT_HOSTS: ReadonlySet<string> = new Set([
  "gist.github.com",
  "reddit.com",
  "twitter.com",
  "x.com",
]);

/**
 * 埋め込んでよいリンクか。Excalidraw の `validateEmbeddable` に渡す。
 *
 * 断るのは空の箱になるものだけで、残りは undefined を返して Excalidraw の既定の
 * 一覧に任せる。**true を返さない。** 返すと、既定の一覧に無いホストまで開く。
 */
export function validateEmbeddable(link: string): false | undefined {
  let host: string;
  try {
    host = new URL(link).hostname;
  } catch {
    return undefined;
  }
  return SCRIPT_BUILT_HOSTS.has(host.replace(/^www\./, "")) ? false : undefined;
}
