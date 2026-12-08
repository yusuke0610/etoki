import type { AnnotationCounts, BoardListEntry, SyncState } from "../api/types";
import {
  STATE_LABEL,
  unconfirmedWritesNotice,
} from "../board/annotations/annotationLabel";
import { updatedLabel } from "./updatedLabel";

/** 件数を並べる順（#200）。注釈の 3 状態を、進む順に並べる。 */
const STATE_ORDER: SyncState[] = ["uncreated", "created", "changed"];

type Props = {
  board: BoardListEntry;
  /** 更新時刻を書く基準。一覧を読み込んだ時刻（`BoardList.fetchedAt`）。 */
  now: Date;
  /**
   * 作成先が未選択のボードを開くと、作成先の選択から始まるか。GitHub が未設定と
   * 分かっている構成では false で、キャンバスがそのまま開く（ADR 0090）。
   */
  choosesTarget: boolean;
  onOpen: (id: string) => void;
};

/**
 * ボード一覧のカード（#200）。**カード全体を押すと** ボードを開く。
 *
 * **ボタンの中身はボード名だけにする。** 更新時刻・状態・知らせはボタンの外に
 * 置き、説明として結ぶ。カード全体を押せるのは、ボタンがカードを覆う
 * （`boards.css` の `.board-card-open::after`）ため。中身ごとボタンにして名前を
 * ボード名だけに絞ると、見えている文字が名前に含まれず、見えている文字を
 * 読み上げて押す音声操作で当たらない（WCAG 2.5.3、#311）。全部を名前にすると、
 * 名前で引く読み上げと E2E の両方で長すぎる（注釈のカードと同じ形）。
 */
export function BoardCard({ board, now, choosesTarget, onOpen }: Props) {
  const ids = {
    updated: `board-card-updated-${board.id}`,
    states: `board-card-states-${board.id}`,
    warnings: `board-card-warnings-${board.id}`,
    note: `board-card-note-${board.id}`,
  };
  // 開くと作成先の選択から始まるカード。**未選択でも、選べない構成では立てない。**
  // 立てると、開いた先がキャンバスなのに「開くと作成先を選べます」と言う。
  // 未選択であること自体は節の見出し（「作成先が未選択」）が言っている。
  const choosesOnOpen = board.projectId === "" && choosesTarget;
  const unconfirmed = board.unconfirmedWriteCount;
  // シーンを読めなかったボードでは数えられない。届いたか分からない書き込みの
  // ほうはシーンに依らないので、そちらだけは出す（#442）。
  const incomplete = board.annotationCounts?.incomplete ?? 0;
  const warns = unconfirmed > 0 || incomplete > 0;
  const described = [
    ids.updated,
    ids.states,
    ...(warns ? [ids.warnings] : []),
    ...(choosesOnOpen ? [ids.note] : []),
  ];

  return (
    // 開くと作成先の選択から始まるカードは枠を破線にする。ほかのカードと
    // 同じ見た目だと押した先で驚く。
    <li className={`board-card${choosesOnOpen ? " unselected" : ""}`}>
      <button
        type="button"
        className="board-card-open"
        aria-describedby={described.join(" ")}
        onClick={() => onOpen(board.id)}
      >
        {board.name}
      </button>
      <time id={ids.updated} className="board-card-updated" dateTime={board.updatedAt}>
        {updatedLabel(board.updatedAt, now)}
      </time>
      <span id={ids.states} className="board-card-states">
        <StateBadges counts={board.annotationCounts} />
      </span>
      {/*
        作成が途中で止まったボード（#442）。注釈のパネルでは注釈ごとに出している
        知らせを、開く前に件数で出す。**状態のバッジには混ぜない。** 3 状態は
        変わらない（ADR 0009 / 0056）ので、バッジの件数を書き換えると「作成済み」が
        嘘になる。**数えて見せるだけ**で、GitHub に確かめにはいかない（中核思想 3）。
      */}
      {warns && (
        <span id={ids.warnings} className="board-card-warnings">
          {/* 文は削除の確認と同じもの。「失敗」とは書かない（ADR 0056）。 */}
          {unconfirmed > 0 && (
            <span className="board-card-warning">
              {unconfirmedWritesNotice(unconfirmed)}
            </span>
          )}
          {/* 注釈のパネルの「前回の実行は途中で失敗しました。」と同じ判定（ADR 0043）。 */}
          {incomplete > 0 && (
            <span className="hint">
              {`前回の実行が途中で失敗した絵が ${incomplete} 件あります。`}
            </span>
          )}
        </span>
      )}
      {choosesOnOpen && (
        // 押した先で何が起きるかを開く前に言う。
        <span id={ids.note} className="hint board-card-note">
          開くと作成先を選べます
        </span>
      )}
    </li>
  );
}

/**
 * 注釈の 3 状態の件数。0 件のものは出さない（#200）。
 *
 * **色だけで伝えない。** バッジには状態の名前を文字で添える（#62）。
 */
function StateBadges({ counts }: { counts: AnnotationCounts | null }) {
  // シーンを読めなかったボード。一覧全体は失敗させず、このボードだけそう書く
  // （#207）。「注釈なし」にすると、読めなかったことが 0 件に化ける。
  if (counts === null) {
    return <span className="hint">絵の状態を読めません</span>;
  }

  const shown = STATE_ORDER.filter((state) => counts[state] > 0);
  if (shown.length === 0) {
    return <span className="badge badge-none">絵なし</span>;
  }
  return (
    <>
      {shown.map((state) => (
        <span key={state} className={`badge badge-${state}`}>
          {STATE_LABEL[state]} {counts[state]}
        </span>
      ))}
    </>
  );
}
