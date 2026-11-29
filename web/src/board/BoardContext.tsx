import type { ProjectAccess } from "../api/types";
import { formatSceneSize } from "../excalidraw/size";

type Props = {
  /** 作る先の見出し（「owner/repo › #1 Project」）。作成先が未選択なら null。 */
  targetLabel: string | null;
  /** `targetLabel` が null のときに出すリポジトリ名。 */
  repository: string;
  /** 作成先を GitHub で開く先。組めなければ null（`projectLink`）。 */
  linkHref: string | null;
  /** 開く先が Project 本体か（false ならリポジトリの Projects 一覧）。 */
  linkExact: boolean;
  projectAccess: ProjectAccess;
  /** 作成先の Project に書けるかを確かめ終えたか（`useProjectAccess`）。 */
  projectAccessChecked: boolean;
  targetLocked: boolean;
  /** いまのシーンのバイト数。まだ測っていなければ null。 */
  sceneBytes: number | null;
};

/**
 * 下に出す。**常に見えている状態だけ**（ADR 0064 / 0065）。押すものは置かない。
 * #230 で `BoardPage` から切り出し。
 *
 * Excalidraw の `Footer` に載る。**描くたびに作り直さない**（ADR 0065）。
 * 要素を `useMemo` で持つのは `BoardPage`。
 */
export function BoardContext({
  targetLabel,
  repository,
  linkHref,
  linkExact,
  projectAccess,
  projectAccessChecked,
  targetLocked,
  sceneBytes,
}: Props) {
  return (
    // 確かめ終えたかは印にだけ出す（`data-project-access`）。帯は allowed と
    // unknown のとき何も出さないので、印が無いと「書けません」が出ていないことを
    // 確かめ終える前の画面で見てしまう（`web/e2e/projectAccess.spec.ts`）。
    <div
      className="board-context etoki-ui"
      data-project-access={projectAccessChecked ? projectAccess : "checking"}
    >
      {/*
        どこに作られるのかは、作る直前ではなく常に見えている必要がある。
        作った draft issue は取り消せない（ADR 0009）。

        飛び先が組めるならリンクにする。取り消せない操作の結果を確かめる
        導線がここから始まる（ADR 0025）。組めないのは作成先が未選択の
        ボードだけなので、そのときはこれまでどおり文字のまま出す。

        **Project まで書く**（#217）。1 つのリポジトリに Project は複数ありうる
        ので、リポジトリ名だけでは作る先が決まらない。組み立ては詳細の帯の
        「作る先」（`targetLabel`）と同じものを使う。
      */}
      {linkHref !== null ? (
        <a
          className="badge badge-target"
          href={linkHref}
          target="_blank"
          rel="noreferrer"
          title={
            linkExact
              ? "作成先の Project を GitHub で開く"
              : "リポジトリの Projects を GitHub で開く"
          }
        >
          {targetLabel ?? repository}
        </a>
      ) : (
        <span className="badge badge-target">{targetLabel ?? repository}</span>
      )}
      {/*
        作成先の Project に書けるか（ADR 0017）。**書けないと分かったときだけ
        出す**（#217）。`unknown`（まだ確かめていない・確かめられなかった）を
        「書けません」に見せない。なぜ書けないかの本文は詳細の帯にある。
      */}
      {projectAccess === "denied" && (
        <span className="badge badge-denied">書けません</span>
      )}
      {/*
        作成先が固定済みかは**状態**なので、ここにも出す（#62 が読めなければ
        ならないものとして挙げている）。メニューの中の文は「作成先を変更」が
        無い理由で、閉じているあいだは読めない。役目が違うので両方に置く。
      */}
      {targetLocked && <span className="badge badge-locked">作成先は確定</span>}
      {/*
        いまの大きさを出す。**上限との比は出さない。** 比を出すには上限を
        フロントが知る必要があり、それは判定を 2 箇所に持つのと同じこと
        になる（ADR 0018 / 0038）。「大きいときだけ」出さないのも同じ
        理由で、上限を知らない以上どこからが大きいのかを決められない。
      */}
      {sceneBytes !== null && (
        <span className="badge badge-size" title="ボードの大きさ（貼った画像を含む）">
          {formatSceneSize(sceneBytes)}
        </span>
      )}
    </div>
  );
}
