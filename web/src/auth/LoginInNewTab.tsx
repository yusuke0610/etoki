/**
 * ログインが切れた失敗に添える、別のタブでログインする口（#615）。
 *
 * **このタブでは開かない。** 画面を離れると未保存の絵を失う（ADR 0021 で手元に
 * 控えない）。開く先は一覧で、切れていればそこにログインの画面が出る。
 *
 * ログインしたあとに自動でやり直すことはしない。押し直すかはこのタブで人が決める
 * （中核思想 3）。
 */
export function LoginInNewTab() {
  return (
    <a className="login-in-new-tab" href="/" target="_blank" rel="noopener noreferrer">
      別のタブでログイン
    </a>
  );
}
