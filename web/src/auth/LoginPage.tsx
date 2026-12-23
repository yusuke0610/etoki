import { useCallback, useEffect, useState } from "react";

import { authApi } from "../api/boards";
import { describeFailure, type Failure } from "../api/errorMessage";
import { ErrorNotice } from "../app/ErrorNotice";
import {
  boardLocationUrl,
  parseBoardLocation,
  parseLoginReturn,
  withoutLoginReturn,
} from "../app/location";
import { Wordmark } from "../app/Wordmark";

/**
 * 通さない相手だったときの断り（#492）。
 *
 * **切り替えてから、まで言う。** そのまま押し直すと、GitHub が同じアカウントで
 * 認可を通し、同じ断りに戻ってくる。
 */
const DENIED: Failure = {
  message:
    "このアカウントでは etoki を使えません。GitHub で別のアカウントに切り替えてから、もう一度ログインしてください。",
  detail: "",
};

/**
 * 取り消し以外の理由でログインを完了できなかったとき（#515）。
 *
 * 理由（始めた記録が無い・GitHub の 5xx など）は画面に出さず、サーバーのログに
 * ある。読むのはサーバーを動かしている本人（ADR 0108）なので、ログを指す。
 */
const FAILED: Failure = {
  message:
    "ログインを完了できませんでした。もう一度ログインしてください。繰り返すときは etoki のログを確かめてください。",
  detail: "",
};

/**
 * GitHub の認可の画面で取り消したとき（#515）。
 *
 * **失敗として出さない。** 自分の操作なので、やり直しやログの確認を促す文を
 * 並べると、何かが壊れたように読める。
 */
const CANCELLED = "GitHub でのログインを取り消しました。";

/**
 * ログインを促す画面。
 *
 * 遷移そのものはここで行う。サーバーからリダイレクトさせないのは、fetch での
 * リダイレクト追跡が cross-origin で扱いにくいため。サーバーは URL を返すだけ
 * にしてある（ADR 0015）。
 */
export function LoginPage() {
  const [error, setError] = useState<Failure | null>(null);
  const [starting, setStarting] = useState(false);
  // ログインを通せなかったとして戻ってきたか、その理由。**読むのは開いたときの
  // 1 度だけ。** 読んだら URL から消すので、読み直すと消えている。
  const [returned, setReturned] = useState(() =>
    parseLoginReturn(window.location.search),
  );

  // 印を URL に残さない。残すと読み込み直すたびに同じ断りが出て、下の戻り先
  // （いま見えている場所）にも載る。積まずに置き換える（引き返す先ではない）。
  //
  // **state から URL を導く effect ではない**（`web/src/app/CLAUDE.md` の
  // 「開いているボードと URL」が禁じている形）。開いたときに 1 度だけ、サーバーが
  // 付けてきた印を外す。押して `returned` が下りても URL は触らない。
  useEffect(() => {
    if (returned === null) return;
    const { pathname, search, hash } = window.location;
    window.history.replaceState(
      window.history.state,
      "",
      pathname + withoutLoginReturn(search) + hash,
    );
  }, [returned]);

  const start = useCallback(async () => {
    setStarting(true);
    setError(null);
    setReturned(null);
    try {
      // **いま見えている場所を戻り先として渡す**（ADR 0059）。セッションが
      // 切れてここへ落ちた人は、ボードの URL を開いたまま立っている。渡さないと
      // ログインし直した先が常に `/` になり、作業していたボードを探し直す。
      //
      // **戻り先はサーバーが cookie に持たせる**（state と一緒、ADR 0145）。認可の
      // 往復の URL には載らない。自オリジン以外は 400 で弾かれる。
      //
      // **渡すのは etoki が読む分だけ。** ほかから付いてきた param まで渡すと、
      // それが長いだけで弾かれ（cookie に載せるので上限がある）、ログインできない。
      const { authorizeUrl } = await authApi.start(
        boardLocationUrl(parseBoardLocation(window.location.search)),
      );
      window.location.assign(authorizeUrl);
    } catch (e) {
      setError(describeFailure("ログインを開始できませんでした", e));
      setStarting(false);
    }
    // 成功したら遷移するので starting は戻さない。戻すとボタンが一瞬
    // 押せる状態に見え、二重に押せてしまう。
  }, []);

  return (
    <div className="login">
      <div className="login-card">
        {/* ロゴが名前を持つので、見出しの名前は「etoki」のまま（ADR 0084）。 */}
        <h1 className="login-mark">
          <Wordmark height={48} />
        </h1>

        <p className="login-lead">
          {"ホワイトボードのブレストを、GitHub の draft issue に変えます。"}
        </p>

        {/*
          何をする道具なのかを 1 目で出す。**説明の代わりではなく、文の隣に置く。**
          絵だけで意味が伝わる保証は無いので、読み上げからは外す。
        */}
        <svg
          className="login-art"
          viewBox="0 0 320 84"
          aria-hidden="true"
          focusable="false"
        >
          <rect className="art-line" x="1" y="1" width="132" height="82" rx="8" />
          <rect className="art-shape" x="14" y="16" width="34" height="22" rx="4" />
          <rect className="art-shape" x="56" y="24" width="30" height="20" rx="4" />
          <rect className="art-shape" x="26" y="48" width="42" height="20" rx="4" />
          <rect className="art-frame" x="8" y="10" width="84" height="64" rx="6" />
          <path className="art-line" d="M150 42h28" />
          <path className="art-line" d="M173 37l6 5-6 5" />
          <rect className="art-line" x="195" y="1" width="124" height="82" rx="8" />
          <circle className="art-done" cx="211" cy="22" r="5" />
          <path className="art-text" d="M223 19h72M223 26h48" />
          <circle className="art-done" cx="211" cy="42" r="5" />
          <path className="art-text" d="M223 39h62M223 46h56" />
          <circle className="art-text" cx="211" cy="62" r="5" />
          <path className="art-text" d="M223 59h54M223 66h38" />
        </svg>

        {returned === "denied" && <ErrorNotice failure={DENIED} />}
        {returned === "failed" && <ErrorNotice failure={FAILED} />}
        {returned === "cancelled" && (
          <p className="login-notice" role="status">
            {CANCELLED}
          </p>
        )}
        {error && <ErrorNotice failure={error} />}

        <button
          type="button"
          className="primary login-start"
          disabled={starting}
          onClick={() => void start()}
        >
          {/* マークは飾り。押すものの名前は文字が持つ（読み上げには文字だけ届く）。 */}
          <svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
          </svg>
          {starting ? "GitHub へ移動中…" : "GitHub でログイン"}
        </button>

        <p className="hint login-note">
          {
            "ログインは、あなたが誰かを確かめるだけです。GitHub への読み書きは、etoki に設定した PAT で行います。"
          }
        </p>
      </div>
    </div>
  );
}
