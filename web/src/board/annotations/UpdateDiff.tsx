import { useState } from "react";

import type { EditedDraftIssue, InterpretedItem, SyncItem } from "../../api/types";
import { diffLines } from "./lineDiff";

/**
 * 書き換える項目の差分（ADR 0125）。下書きの 1 件ぶんの中に出す。
 *
 * **2 つの差分を見せる。** 混ぜない。比べる相手が違い、答えている問いが違う。
 *
 * - 「前回 etoki が書いた内容 → 今回送る内容」。何を書き換えるのか。控え
 *   （`sync_items`、ADR 0023）から出せるので GitHub は読まない。**畳んで出す。**
 *   書き換える項目には必ず出るので、開いて並べると一覧が縦に伸びて全体が追えない。
 * - 「GitHub のいまの内容 → 今回送る内容」。何が消えるのか。送ったら GitHub で
 *   直されていると止まったときだけ出す。**開いて出す。** 消えるのは人が GitHub で
 *   書いたもので、ここを読まずに上書きを選ばせない。
 */
export function UpdateDiff({
  annotationId,
  ordinal,
  item,
  written,
  githubEdit,
  overwrite,
  selected,
  frozen,
  onOverwrite,
}: {
  annotationId: string;
  ordinal: number;
  /** 今回送る内容（手直しのあと）。 */
  item: InterpretedItem;
  /** 前回 etoki が書いた内容（畳み込みの控え）。畳み込みに無ければ undefined。 */
  written: SyncItem | undefined;
  /** 止まったときの GitHub のいまの内容。止まっていなければ undefined。 */
  githubEdit: EditedDraftIssue | undefined;
  overwrite: boolean;
  selected: boolean;
  frozen: boolean;
  onOverwrite: (overwrite: boolean) => void;
}) {
  const editedNoteId = `draft-github-edited-${annotationId}-${item.localId}`;
  // 控えを取り始める前（ADR 0023）に作った item は、控えが空のまま残っている。
  const noSnapshot =
    written === undefined || (written.title === "" && written.body === "");
  // 畳んだ差分は、開くまで組み立てない。書き換える項目には必ず出るので、閉じた
  // ままでも全行を描くと、長い本文を 1 文字直すたびに項目の数だけ作り直す。
  const [writtenOpen, setWrittenOpen] = useState(false);

  return (
    <>
      {githubEdit && (
        <div className="github-edited">
          <p className="github-edited-note" id={editedNoteId}>
            GitHub で直されています。送ると、GitHub のいまの内容を下の内容で置き換えます。
          </p>
          <details open>
            <summary>GitHub のいまの内容 → 今回送る内容</summary>
            <DiffView
              before={{ title: githubEdit.title, body: githubEdit.body }}
              after={item}
            />
          </details>
          {/*
            **既定で選ばない。** 消えるのは人が GitHub で書いたもので、取り消せない。
            選択を外した項目には出さず、送らないことを本文で言う。押せない
            チェックボックスにすると、なぜ押せないかを別に言う必要がある（ADR 0039）。
          */}
          {selected ? (
            <label className="github-edited-overwrite">
              <input
                type="checkbox"
                checked={overwrite}
                disabled={frozen}
                onChange={(e) => onOverwrite(e.target.checked)}
                aria-describedby={editedNoteId}
              />
              {`${ordinal} 件目は GitHub の内容を上書きする`}
            </label>
          ) : (
            <p className="hint">
              選択を外したので送りません。GitHub の内容はそのまま残ります。
            </p>
          )}
        </div>
      )}

      <details
        className="update-diff"
        onToggle={(e) => setWrittenOpen(e.currentTarget.open)}
      >
        <summary>前回 etoki が書いた内容 → 今回送る内容</summary>
        {noSnapshot ? (
          <p className="hint">
            前回書いた内容が記録されていません。GitHub で確かめてください。
          </p>
        ) : writtenOpen ? (
          <DiffView before={{ title: written.title, body: written.body }} after={item} />
        ) : null}
      </details>
    </>
  );
}

/**
 * タイトルと本文の、前と後の差分。
 *
 * **色だけで分けない。** 消える行と入る行には印（− / +）を付け、読み上げには
 * 「消える」「入る」と言わせる。
 */
function DiffView({
  before,
  after,
}: {
  before: { title: string; body: string };
  after: { title: string; body: string };
}) {
  const lines = diffLines(before.body, after.body);
  const bodyChanged = lines.some((l) => l.kind !== "same");

  return (
    <div className="diff-view">
      {before.title === after.title ? (
        <p className="hint">タイトルは変わりません。</p>
      ) : (
        <ol className="line-diff" aria-label="タイトルの差分">
          <DiffRow kind="removed" text={before.title} />
          <DiffRow kind="added" text={after.title} />
        </ol>
      )}
      {!bodyChanged ? (
        <p className="hint">本文は変わりません。</p>
      ) : (
        <ol className="line-diff" aria-label="本文の差分">
          {lines.map((l, i) => (
            <DiffRow key={i} kind={l.kind} text={l.text} />
          ))}
        </ol>
      )}
    </div>
  );
}

const DIFF_MARK = { same: " ", removed: "−", added: "+" } as const;
const DIFF_SPOKEN = { same: "", removed: "消える行: ", added: "入る行: " } as const;

function DiffRow({ kind, text }: { kind: "same" | "removed" | "added"; text: string }) {
  return (
    <li className={`diff-${kind}`}>
      <span className="diff-mark" aria-hidden="true">
        {DIFF_MARK[kind]}
      </span>
      {DIFF_SPOKEN[kind] !== "" && (
        <span className="visually-hidden">{DIFF_SPOKEN[kind]}</span>
      )}
      {text}
    </li>
  );
}
