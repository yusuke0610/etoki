/**
 * 決着をテストの側から付ける Promise。応答を待っているあいだの振る舞いを見るのに
 * 使う。**テストからだけ使う。**
 */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
