import { useCallback, useEffect, useRef, useState } from "react";

import { ApiError, authApi } from "../api/boards";
import { describeFailure, type Failure } from "../api/errorMessage";
import type { AuthSession } from "../api/types";
import { ErrorNotice } from "../app/ErrorNotice";

type Props = {
  /** 開いているか。 */
  open: boolean;
  /** 閉じた。焦点を戻すのは呼ぶ側。 */
  onClose: () => void;
};

/** 日時の表示。セッションは数が少なく、相対表記で丸めるほどの理由が無い。 */
function formatTime(value: string): string {
  return new Date(value).toLocaleString("ja-JP", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

/** 切る操作が届いたか分からない失敗か。サーバーが断った 4xx は何も変えていない。 */
function mayHaveLanded(e: unknown): boolean {
  return !(e instanceof ApiError) || e.status >= 500;
}

/**
 * ログイン中のセッションの一覧と、ほかのセッションをまとめて切る口（#570、
 * ADR 0138）。
 *
 * **開くたびに引き直す。** セッションはほかのブラウザでのログインで増えるので、
 * 前に開いたときの一覧は古い。開くまでは引かない（押したときだけ引く、
 * `.claude/rules/async-ui.md`）。
 *
 * **切る前に、何が起きるかを見せて訊く**（中核思想 3）。ほかのブラウザで描いて
 * いる未保存の変更は、切ったあとは保存できない。etoki は自動で保存しないので、
 * 切る側の画面からはそれが在るかを知る手立てが無い。
 *
 * **切ったら、引き直しを待たずに手元からも外す。** サーバーが消したと答えて
 * いるので推測ではない。残るのはこのブラウザのセッションだけ。
 *
 * **切れたか分からない失敗（応答が届かない・5xx）は、一覧を読み直してから
 * 押し直させる**（`.claude/rules/async-ui.md`）。手元の一覧のままでは、切れた
 * セッションを残したまま押し直させることになる。サーバーが断った 4xx は何も
 * 変えていないので、一覧を残す。
 */
export function SessionsDialog({ open, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [sessions, setSessions] = useState<AuthSession[] | null>(null);
  // 一覧を読めなかった失敗と、切れなかった失敗は分けて持つ。切れたか分からない
  // ときは読み直すので、片方で持つと読み直しの開始で切る側の失敗が消える。
  const [error, setError] = useState<Failure | null>(null);
  const [logoutError, setLogoutError] = useState<Failure | null>(null);
  // 確認を出しているか。押す前に、ほかのブラウザで失うものを読ませる。
  const [confirming, setConfirming] = useState(false);
  // 二重に押させない守りは ref に置く（同じ tick の 2 回目が state の古い値を
  // 読む）。state は押したことが届いたかをボタンの文言で見せるための写し。
  const loggingOut = useRef(false);
  const [pending, setPending] = useState(false);
  // 読み込みと切る操作の世代。開き直したら前の応答は捨てる。
  const loading = useRef(0);
  // 確認を「やめる」で閉じたら、焦点を確認を開いたボタンへ戻す。ボタンは確認と
  // 入れ替わりで描き直されるので、描かれた時点で拾う（下の `triggerRef`）。
  const returnToTrigger = useRef(false);
  const closeButton = useRef<HTMLButtonElement>(null);

  /** 一覧を引き直す。`logoutFailure` は読み直しのあいだも出し続ける切る側の失敗。 */
  const load = useCallback(async (logoutFailure: Failure | null = null) => {
    const generation = ++loading.current;
    // 一覧を消してから引く。引き終えるまで、切る口（確認を含む）は出さない。
    setSessions(null);
    setError(null);
    setLogoutError(logoutFailure);
    setConfirming(false);
    try {
      const got = await authApi.sessions();
      if (generation === loading.current) setSessions(got.sessions);
    } catch (e) {
      if (generation === loading.current) {
        setError(describeFailure("セッションの一覧を読めませんでした", e));
      }
    }
  }, []);

  useEffect(() => {
    const element = dialog.current;
    if (element === null) return;
    if (open && !element.open) {
      element.showModal();
      // 開くたびに引き直す。ほかのブラウザで増えたセッションを見せるため。
      void load();
    } else if (!open && element.open) {
      element.close();
    }
  }, [load, open]);

  const logoutOthers = useCallback(async () => {
    if (loggingOut.current) return;
    loggingOut.current = true;
    setPending(true);
    setLogoutError(null);
    const generation = loading.current;
    try {
      await authApi.logoutOthers();
      if (generation !== loading.current) {
        // 待つあいだに開き直したか読み直した。その一覧は切る前のものかもしれない
        // ので、開いていれば引き直す。閉じていれば次に開いたときに引く。焦点は
        // 動かさない（押した確認はもう無い）。
        if (dialog.current?.open) void load();
        return;
      }
      // 外すのはこのブラウザ以外の全部。サーバーが消した範囲と同じ。
      setSessions((prev) => prev?.filter((s) => s.current) ?? prev);
      setConfirming(false);
      // 押した確認も、確認を開いたボタンも消える。焦点の行き場を残す。
      closeButton.current?.focus();
    } catch (e) {
      const failure = describeFailure("ほかのセッションをログアウトできませんでした", e);
      if (!mayHaveLanded(e)) {
        // 断られた。何も変わっていないので、一覧と確認を残して押し直させる。
        if (generation === loading.current) setLogoutError(failure);
        return;
      }
      if (generation !== loading.current && !dialog.current?.open) return;
      // 切れたかもしれない。読み直すまで押させない（確認も一覧と一緒に消える）。
      // 焦点の行き場を、読み直しのあいだも残る口に残す。
      if (generation === loading.current) closeButton.current?.focus();
      void load(failure);
    } finally {
      loggingOut.current = false;
      setPending(false);
    }
  }, [load]);

  /** 確認を出したら、そこへ焦点を移す。押したボタンは確認と入れ替わりで消える。 */
  const focusOnOpen = useCallback((node: HTMLElement | null) => {
    node?.focus();
  }, []);
  const triggerRef = useCallback((node: HTMLButtonElement | null) => {
    if (node === null || !returnToTrigger.current) return;
    returnToTrigger.current = false;
    node.focus();
  }, []);

  const others = sessions?.filter((s) => !s.current).length ?? 0;

  return (
    <dialog
      ref={dialog}
      className="modal-dialog sessions-dialog"
      aria-labelledby="sessions-heading"
      onClose={() => {
        // 閉じたら走っている読み込みの応答を捨てる（`.claude/rules/async-ui.md`）。
        // **effect の側では拾えない。** Esc はブラウザが先に閉じるので、`open` が
        // false になった時点で `<dialog>` はもう閉じている。
        loading.current++;
        onClose();
      }}
    >
      <h2 id="sessions-heading">ログイン中のセッション</h2>
      <p className="hint">
        どのブラウザや端末かは記録していません。ログインした日時で見分けてください。
      </p>

      {/* 失敗は一覧の隣に出す。操作した場所から離すと、どの操作の結果か読めない（ADR 0058）。 */}
      {logoutError && <ErrorNotice failure={logoutError} />}
      {error && <ErrorNotice failure={error} />}

      {sessions === null && error === null && <p className="hint">読み込んでいます…</p>}
      {sessions !== null && (
        <ul className="sessions-list">
          {sessions.map((session, i) => (
            <li
              // 契約は識別子を返さない（ADR 0138）ので並び順を鍵にする。一覧は
              // 開くたびに作り直し、並べ替えない。切ったあとに残るこのブラウザの
              // 行は先頭なので、鍵は変わらない。
              key={i}
              className="session"
            >
              <p className="session-name">
                {`${formatTime(session.createdAt)} にログイン`}
                {session.current && (
                  <span className="badge session-current">このブラウザ</span>
                )}
              </p>
              <p className="hint session-meta">{`期限 ${formatTime(session.expiresAt)}`}</p>
            </li>
          ))}
        </ul>
      )}

      {sessions !== null && others === 0 && (
        <p className="hint">ほかにログインしているセッションはありません。</p>
      )}
      {sessions !== null && others > 0 && !confirming && (
        <button
          ref={triggerRef}
          type="button"
          className="danger"
          onClick={() => setConfirming(true)}
        >
          ほかのセッションをすべてログアウト…
        </button>
      )}
      {sessions !== null && others > 0 && confirming && (
        <section
          className="sessions-confirm"
          aria-labelledby="sessions-confirm-title"
          // 見出しではなく枠を受け皿にする（`DeleteConfirm` と同じ）。読み上げは
          // aria-labelledby で見出しを読み、次のタブ移動が中のボタンに入る。
          tabIndex={-1}
          ref={focusOnOpen}
        >
          <h3 id="sessions-confirm-title">
            {`ほかの ${others} 件のセッションをログアウトしますか`}
          </h3>
          <p>
            {"ほかのブラウザや端末は、次の操作でログインを求められます。"}
            <strong>そこで保存していない変更は保存できなくなります。</strong>
          </p>
          <div className="dialog-actions">
            {/*
              **押させない形（disabled）にはしない。** 一瞬で返るので押せない
              理由を出す間が無い。守りは `logoutOthers` と「やめる」の ref の
              照合に置く（`.claude/rules/async-ui.md`）。
            */}
            <button type="button" className="danger" onClick={() => void logoutOthers()}>
              {pending ? "ログアウトしています…" : "ログアウトする"}
            </button>
            <button
              type="button"
              className="quiet"
              onClick={() => {
                // 送ったあとは取り消せない。やめたように見せると、応答で一覧が
                // 減ったときに読み違える。
                if (loggingOut.current) return;
                returnToTrigger.current = true;
                setConfirming(false);
              }}
            >
              やめる
            </button>
          </div>
        </section>
      )}

      <div className="dialog-actions sessions-close">
        {/*
          読めなかったときも、0 件のときも、開いたまま読み直せるようにする
          （`.claude/rules/async-ui.md`）。開き直さないと読めない形にしない。
          引いているあいだは出さない。
        */}
        {(sessions !== null || error !== null) && (
          <button type="button" className="quiet" onClick={() => void load()}>
            読み直す
          </button>
        )}
        <button ref={closeButton} type="button" onClick={() => dialog.current?.close()}>
          閉じる
        </button>
      </div>
    </dialog>
  );
}
