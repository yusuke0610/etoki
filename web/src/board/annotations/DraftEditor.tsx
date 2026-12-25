import { type ReactNode, useEffect, useRef, useState } from "react";

import type {
  CreatedRun,
  Granularity,
  Interpretation,
  InterpretedItem,
  ItemKind,
  ProjectAccess,
  SyncItem,
} from "../../api/types";
import { ITEM_KIND_LABEL, itemKinds } from "./annotationLabel";
import { createControlOf } from "./CreationSection";
import { DetailBand, type InterpretControl } from "./DetailBand";
import {
  createButtonLabel,
  creatingNotice,
  creationNotice,
  leftBehindParentNote,
} from "./itemSummary";
import { ItemLink } from "./panelParts";
import {
  addItem,
  blockingReasons,
  bulkSelectionOf,
  canCreateInstead,
  buildInterpretation,
  createDraft,
  createdParentOf,
  type Draft,
  type DraftGroup,
  draftEdited,
  draftGroups,
  githubParentCandidates,
  itemViews,
  type ItemView,
  leftBehindItemIds,
  markCreated,
  markEditedOnGitHub,
  markUnavailable,
  type ParentChoice,
  parentCandidates,
  pendingGitHubEdit,
  pendingUnavailable,
  removeItem,
  renamedEpics,
  selectedActions,
  selectInBulk,
  setBody,
  setKind,
  setOverwrite,
  setParent,
  setTitle,
  setUpdatesPrevious,
  shownParentOf,
  targetItemIdOf,
  toggleItem,
} from "./interpretationDraft";
import { UpdateDiff } from "./UpdateDiff";
import type { CreationState } from "./panelShared";
import type { ProjectLink } from "../target/projectLink";

/**
 * 解釈結果を見せ、作るものを選ばせ、手直しさせる。
 *
 * summary は GitHub には作らない。LLM がこの囲みをどう読んだかを開発者が
 * 確かめるための材料（ADR 0006）なので、編集もさせない。
 *
 * 作成は取り消せない（ADR 0009）。押す前に中身が読めているだけでなく、
 * **LLM が決めたとおりに作るしかない状態にしない**（中核思想 3、ADR 0024）。
 *
 * **下書きをここで持つ。`BoardPage` に上げない。** 保存も解釈のやり直しも
 * `InterpretationState` を done から外すので、この枝ごと unmount されて編集は
 * 捨てられる。上げると `save` と `interpret` の両方に破棄を書き足すことになり、
 * 片方を忘れると保存したあとに古い編集が残る。
 *
 * **上げるのは手直ししたかだけ**（`onEditedChange`、#432）。離れる前と保存の前に
 * 確認を出すのは `BoardPage`（ADR 0021 の追記）。外れたら下ろすので、捨てられた
 * 手直しが確認を出し続けることは無い。
 */
export function DraftEditor({
  annotationId,
  granularity,
  result,
  created,
  creation,
  saving,
  creationBlocked,
  projectAccess,
  creationUnavailable,
  previous,
  previousSyncedAt,
  projectLink,
  targetLabel,
  interpret,
  onCreate,
  onEditedChange,
}: {
  annotationId: string;
  granularity: Granularity;
  result: Interpretation;
  /** この解釈から作ったもの。作成の 1 回ごとに 1 要素（ADR 0052）。 */
  created: CreatedRun[];
  creation?: CreationState;
  /** 保存中は入力も止める。保存が解釈ごと捨てうるため（ADR 0123）。 */
  saving: boolean;
  /** いま作成を始められない理由。押せるなら null（表は `exclusion.ts`）。 */
  creationBlocked: string | null;
  projectAccess: ProjectAccess;
  /** GitHub が未設定なら理由。使えるなら null（ADR 0030）。 */
  creationUnavailable: string | null;
  /** この注釈が GitHub に在らしめているもの。取り残しの算出に使う。 */
  previous: SyncItem[];
  /** `previous` に畳み込んだ最後の run の時刻。未実行なら undefined。 */
  previousSyncedAt?: string;
  projectLink: ProjectLink | null;
  /** 作る先の見出し（`acme/web › #1 ロードマップ`）。帯の文に出す。 */
  targetLabel: string | null;
  /** 帯の「絵解き直す」。帯はここで描くので受け取って並べる。 */
  interpret: InterpretControl;
  onCreate: (interpretation: Interpretation) => void;
  /** 手直ししたかを知らせる（#432）。外れるときは false で知らせる。 */
  onEditedChange: (annotationId: string, edited: boolean) => void;
}) {
  // 作ったものは作り直した下書きにも反映する。解釈を選び直して戻ってきた
  // ときに、作成済みの項目が全部選ばれた状態に戻ると押し直しで重複する
  // （ADR 0052）。
  const [draft, setDraft] = useState(() =>
    markChangedOnGitHub(created.reduce(markCreated, createDraft(result)), creation),
  );
  // 下書きに反映した作成の回数。**増えたぶんだけを反映する。** 前に作った
  // 項目を選び直していたのに、今回の作成に載らなかったものまで外すと、選んだ
  // 操作が黙って消える（`markCreated`）。
  const [appliedCreations, setAppliedCreations] = useState(created.length);
  if (created.length > appliedCreations) {
    // 描画中に揃える。effect にすると、作成が済んだのに選択が残った 1 フレームで
    // ボタンが押せてしまう。
    setAppliedCreations(created.length);
    setDraft((d) => created.slice(appliedCreations).reduce(markCreated, d));
  }

  // GitHub で直されていたか、draft issue でなくなっていたと止まったら、それを
  // 項目に載せる（ADR 0125、#434）。**届いた失敗ごとに 1 回だけ反映する。**
  // 描くたびに載せ直す必要は無く、応答が変わったときだけ見る。載せ直しても、
  // 版が同じ項目は選んだ上書きを残す（`markEditedOnGitHub`）。描画中に揃えるのは
  // 作成の反映と同じ理由。
  const failed = creation?.status === "error" ? creation : undefined;
  const [appliedFailure, setAppliedFailure] = useState(failed);
  if (failed !== appliedFailure) {
    setAppliedFailure(failed);
    if (failed !== undefined) setDraft((d) => markChangedOnGitHub(d, failed));
  }

  // 手直ししたか（#432）。比べる相手は絵解いた答えそのもの。
  const [original] = useState(() => createDraft(result));
  const edited = draftEdited(draft, original);
  useEffect(() => {
    onEditedChange(annotationId, edited);
  }, [annotationId, edited, onEditedChange]);
  // 外れたら下ろす。保存・絵解き直し・解釈の選び直しで外れると、手直しも一緒に
  // 消えている。残すと、失うものが無いのに確認が出続ける。
  useEffect(
    () => () => onEditedChange(annotationId, false),
    [annotationId, onEditedChange],
  );

  // 編集後の kind で組み直す。構造を変えたことがその場で見えるようにする。
  const groups = draftGroups(draft, previous);
  // 項目ごとの見え方（#565）。規則は `itemViews` にあり、ここでは引くだけ。
  const views = itemViews(draft);
  const reasons = blockingReasons(draft, granularity);
  // 今回の作成で GitHub 側に置き去りになるもの（ADR 0026）。
  const leftBehind = leftBehindItemIds(draft, previous);

  // 作成中と保存中は入力も止める。ボタンだけ止めても、押せないあいだに
  // 編集できるのでは何を作っているのかが定まらない。
  const frozen = creation?.status === "running" || saving;
  // 止めている理由（#436）。項目を足す・取り除くボタンも止まるので、押せない
  // 理由を本文に出す（ADR 0039）。**排他の表（`exclusion.ts`）からは引かない。**
  // あちらは操作どうしの排他で、ここで止めているのはこの下書きの入力。止める
  // 条件も違う（ほかの注釈の作成中は止めない）。
  const frozenReason = !frozen
    ? null
    : saving
      ? "保存が終わるまで下書きは直せません。"
      : "作成が終わるまで下書きは直せません。";
  const frozenId = `draft-frozen-${annotationId}`;

  // 描き直したあとに焦点を置く先（#436）。
  //
  // - 足したら、その項目のタイトル。足したあとに打つのはタイトルなので、一覧の
  //   中から探させない。
  // - 親か種別を選び直したら、同じ項目のその欄。項目は別の epic の下へ移って
  //   描き直されるので、置かないと焦点が文書の先頭へ飛ぶ。
  // - まとめて外したら、押した欄が消えたときだけ（`ifLost`）、その範囲の項目の
  //   チェック（#614）。
  //
  // **毎回新しいオブジェクトで頼む。** 同じ欄をもう一度選び直したときも効かせる。
  const [focusOn, setFocusOn] = useState<{ id: string; ifLost?: boolean } | null>(null);
  useEffect(() => {
    if (focusOn === null) return;
    const active = document.activeElement;
    if (focusOn.ifLost && active !== null && active !== document.body) return;
    document.getElementById(focusOn.id)?.focus();
  }, [focusOn]);
  // 取り除いたら「項目を足す」へ戻す。押したボタンが消えると、焦点が文書の先頭へ
  // 飛ぶ。
  const addButton = useRef<HTMLButtonElement>(null);

  // 親の候補（#436）。いま epic の項目すべてと、GitHub にある epic（ADR 0134）。
  // 粒度が issue の注釈では空になる。
  const candidates = [
    ...parentCandidates(draft).map((d) => ({
      value: parentValue({ localId: d.item.localId }),
      label: `${d.item.title.trim() || "タイトル未入力"}（${d.ordinal} 件目）`,
    })),
    ...githubParentCandidates(draft, previous).map((it) => ({
      value: parentValue({ itemId: it.itemId }),
      label: `${it.title}（GitHub にある）`,
    })),
  ];

  // 粒度に issue を指定した注釈では epic を 1 件も作れない（サーバーの
  // Validate が弾く）。選ばせる理由が無いので種別は変えさせない。
  const editableKind = granularity !== "issue";

  // 畳んだ項目（#614）。**項目ごとに持つ。** まとまりで持つと、親を付け替えて移った
  // 項目が、移った先に合わせて開いたり畳まれたりする。足した項目は入っていないので、
  // 畳んだあとに足しても開いて出る。手直しではないので `draftEdited` には数えない。
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  // 中の欄（親・更新するか）を選び直した項目は、開いたままにする。畳まない理由
  // （`staysOpen`）がその操作で消えると、触っている欄ごと消えて焦点が飛ぶ。
  const unfold = (localId: string) =>
    setFolded((prev) => new Set([...prev].filter((id) => id !== localId)));
  const bulkTools = (items: InterpretedItem[], name: BulkName) => {
    const ids = new Set(items.map((it) => it.localId));
    // 畳まない項目は数えない。数えると、何も畳まれないのにボタンの名前だけが変わる。
    const foldable = items
      .map((it) => it.localId)
      .filter((id) => !views.get(id)?.staysOpen);
    const allFolded = foldable.every((id) => folded.has(id));
    // 押した欄が消えたときに焦点を置く先。選べない項目のチェックは焦点を受け取らない。
    const landing = items.find((it) => !views.get(it.localId)?.locked);
    return (
      <DraftBulkTools
        name={name}
        selection={bulkSelectionOf(draft, ids)}
        frozen={frozen}
        frozenId={frozenReason !== null ? frozenId : undefined}
        fold={foldable.length === 0 ? null : allFolded ? "開く" : "畳む"}
        onSelect={(selected) => {
          setDraft((d) => selectInBulk(d, ids, selected));
          if (landing) {
            setFocusOn({
              id: draftSelectId(annotationId, landing.localId),
              ifLost: true,
            });
          }
        }}
        onFold={() =>
          setFolded((prev) => {
            const next = new Set(prev);
            for (const id of foldable) {
              if (allFolded) next.delete(id);
              else next.add(id);
            }
            return next;
          })
        }
      />
    );
  };

  const draftOf = new Map(draft.items.map((d) => [d.item.localId, d]));

  // 書き換える項目の差分（ADR 0125）。作るだけの項目には比べる相手が無い。
  // **送り終えて選択を外した項目には出さない。** 選び直すまで何も送らない。
  // 比べる相手は前回 etoki が書いた内容。
  //
  // **この下書きから書いた内容を、畳み込みの控えより先に見る。** 作成のあとの
  // 状態の取り直しだけが失敗すると、畳み込みは書く前のまま残る。控えだけを
  // 見ると、選び直した項目に、直前に書いた内容ではなくその前の内容との差分を出す。
  //
  // ただし見るのは、控えが畳み込んだ最後の run より古くないものだけ。別の
  // 解釈から書いたあとでこの解釈を選び直すと、ここに残る run は控えより古い。
  // 届いたか分からない書き込み（`confirmed: false`）も、書いた内容とは読まない。
  const syncedAt = previousSyncedAt ? Date.parse(previousSyncedAt) : NaN;
  const writtenOf = (itemId: string): SyncItem | undefined => {
    for (let i = created.length - 1; i >= 0; i--) {
      const run = created[i];
      if (!run || Date.parse(run.createdAt) < syncedAt) continue;
      const hit = run.items.find((it) => it.itemId === itemId && it.confirmed);
      if (hit) return hit;
    }
    return previous.find((it) => it.itemId === itemId);
  };
  // 書き換えずに親とする作成済みの epic の名前。**下書きの名前は使わない。**
  // 選択を外した epic の名前は手直しできるが送られず、GitHub の名前は変わらない。
  // 出すのは確定した控えの名前。**届いたか分からない書き込みのあとと、控えが
  // 無いときは名前を言わない。** GitHub の名前を言い切れない（サーバーは書く前に
  // GitHub のいまの名前を読む）。
  const createdParentOfItem = (localId: string): { title?: string } | undefined => {
    const parent = createdParentOf(draft, localId);
    if (!parent?.createdItemId) return undefined;
    if (parent.unconfirmed) return {};
    const written = writtenOf(parent.createdItemId);
    return written ? { title: written.title } : {};
  };
  const updateDiffOf = (item: InterpretedItem): ReactNode => {
    const d = draftOf.get(item.localId);
    const target = d && targetItemIdOf(d);
    if (!d || target === undefined) return null;
    if (d.createdItemId && !d.selected) return null;
    return (
      <UpdateDiff
        annotationId={annotationId}
        ordinal={d.ordinal}
        item={item}
        written={writtenOf(target)}
        githubEdit={pendingGitHubEdit(d)}
        overwrite={d.overwrite ?? false}
        unavailable={pendingUnavailable(d)?.reason}
        canCreateInstead={canCreateInstead(d)}
        selected={d.selected}
        frozen={frozen}
        onOverwrite={(overwrite) =>
          setDraft((x) => setOverwrite(x, item.localId, overwrite))
        }
      />
    );
  };

  const fields = (item: InterpretedItem) => (
    <DraftItemFields
      item={item}
      // draftGroups は下書きの項目そのものを並べ替えて返すので、引けない localId は
      // 無い。それでも既定を持つのは、無いものを「選ばれている」と倒さないため。
      view={views.get(item.localId) ?? NO_VIEW}
      folded={folded.has(item.localId)}
      annotationId={annotationId}
      frozen={frozen}
      editableKind={editableKind}
      frozenId={frozenReason !== null ? frozenId : undefined}
      parent={parentValue(shownParentOf(draft, item.localId, previous))}
      parentCandidates={candidates}
      createdParent={createdParentOfItem(item.localId)}
      updateDiff={updateDiffOf(item)}
      actions={{
        onParent: (value) => {
          setDraft((d) => setParent(d, item.localId, parseParentValue(value)));
          unfold(item.localId);
          setFocusOn({ id: draftParentId(annotationId, item.localId) });
        },
        onRemove: () => {
          setDraft((d) => removeItem(d, item.localId));
          setFocusOn(null);
          addButton.current?.focus();
        },
        onToggle: () => setDraft((d) => toggleItem(d, item.localId)),
        onKind: (kind) => {
          setDraft((d) => setKind(d, item.localId, kind));
          setFocusOn({ id: draftKindId(annotationId, item.localId) });
        },
        onTitle: (title) => setDraft((d) => setTitle(d, item.localId, title)),
        onBody: (body) => setDraft((d) => setBody(d, item.localId, body)),
        onUpdatesPrevious: (updates) => {
          setDraft((d) => setUpdatesPrevious(d, item.localId, updates));
          unfold(item.localId);
        },
      }}
    />
  );

  const selectedCount = draft.items.filter((d) => d.selected).length;
  const leftBehindItems = previous.filter((it) => leftBehind.has(it.itemId));
  // epic のタイトルを書き換えると、触らない子の Parent は前のタイトルを指して残る（#298）。
  const parentNote = leftBehindParentNote(renamedEpics(draft, previous), leftBehindItems);
  // 押せるときに帯に出す文。**取り消せないことと作る先を、押す直前に言う。**
  // 作るものと書き換えるものは分けて数える（#289）。ボタンは主となる操作の緑で、
  // 赤にしない（#203）。
  const actions = selectedActions(draft);
  // 押したあとは、同じ場所で何件めまで書いたかを言う（ADR 0150）。
  const notice =
    creation?.status === "running"
      ? creatingNotice(actions, creation.progress)
      : creationNotice(actions, targetLabel ?? "作成先", leftBehindItems.length);

  return (
    <>
      <div className="interpretation-result">
        <p className="summary">{draft.summary}</p>

        <div className="draft-bulk-head">
          <h3>作るもの（{selectedCount} 件を選択中）</h3>
          {draft.items.length > 1 &&
            bulkTools(
              draft.items.map((d) => d.item),
              ALL_ITEMS,
            )}
        </div>
        {groups.length === 0 ? (
          <p className="hint">作成される項目はありません。</p>
        ) : (
          <ul className="plain-list">
            {groups.map((g, i) => (
              <li key={g.epic?.localId ?? g.onGitHub?.itemId ?? `orphans-${i}`}>
                <div className="draft-bulk-head">
                  {g.onGitHub ? (
                    // 書き換えないので、手直しの欄は出さない（ADR 0134）。
                    <span className="hint">
                      GitHub にある epic「{g.onGitHub.title}」（書き換えません）
                    </span>
                  ) : (
                    !g.epic && <span className="hint">epic に属さない issue</span>
                  )}
                  {/*
                    まとまりが 1 つなら、上の「すべて」と同じことしかできない。
                    1 件だけのまとまりも、その項目のチェックで足りる。
                  */}
                  {groups.length > 1 &&
                    itemsOf(g).length > 1 &&
                    bulkTools(itemsOf(g), groupName(g, views))}
                </div>
                {g.epic && fields(g.epic)}

                {g.issues.length > 0 && (
                  <ul className="plain-list">
                    {g.issues.map((it) => (
                      <li key={it.localId}>{fields(it)}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        )}

        {/*
          LLM が取りこぼしたものを、絵解き直さずに足す（#436）。足したものは
          LLM の答えと区別して記録しない（タイトルや本文の手直しと同じ、ADR 0024）。
        */}
        <div className="draft-add">
          <button
            ref={addButton}
            type="button"
            disabled={frozen}
            onClick={() => {
              const next = addItem(draft);
              setDraft(next);
              const added = next.items.at(-1)?.item.localId;
              if (added !== undefined)
                setFocusOn({ id: draftTitleId(annotationId, added) });
            }}
            aria-describedby={frozenReason !== null ? frozenId : undefined}
          >
            項目を足す
          </button>
          {frozenReason !== null && (
            <p className="hint" id={frozenId}>
              {frozenReason}
            </p>
          )}
        </div>
      </div>

      <LeftBehind
        items={leftBehindItems}
        parentNote={parentNote}
        projectLink={projectLink}
      />

      {/* 作成の結果は本文のいちばん上に出す（`InterpretationSection`、#513）。 */}
      <DetailBand
        interpret={interpret}
        create={createControlOf({
          state: creation,
          creationBlocked,
          reasons,
          projectAccess,
          creationUnavailable,
          notice,
          // 文言は送るものに合わせる（ADR 0125）。数え方は帯の文と同じ。
          label: createButtonLabel(actions),
          onCreate: () => onCreate(buildInterpretation(draft)),
        })}
      />
    </>
  );
}

/** 引けない項目の見え方。何も立てない（選ばれていない、番号 0）。 */
const NO_VIEW: ItemView = {
  ordinal: 0,
  selected: false,
  createdItem: false,
  rewritten: false,
  unconfirmed: false,
  locked: false,
  updatesPrevious: false,
  besideConverted: false,
  orphan: false,
  removable: false,
  staysOpen: false,
};

/** まとまりの項目。epic があれば先頭。 */
function itemsOf(g: DraftGroup): InterpretedItem[] {
  return g.epic ? [g.epic, ...g.issues] : g.issues;
}

/** まとめて扱う口の、見える文と読み上げの名前。 */
type BulkName = {
  /** 見える文の頭（「すべて」「まとまりを」）。 */
  text: string;
  /** 読み上げの名前の頭。どのまとまりのことかを足す。 */
  spoken: string;
};

const ALL_ITEMS: BulkName = { text: "すべて", spoken: "すべて" };

/**
 * まとまりの読み上げの名前。**epic の番号で呼ぶ。** タイトルで呼ぶと、手直しの途中で
 * 名前が変わる（ADR 0024）。
 */
function groupName(g: DraftGroup, views: Map<string, ItemView>): BulkName {
  const which = g.epic
    ? `${views.get(g.epic.localId)?.ordinal ?? 0} 件目の epic の`
    : g.onGitHub
      ? `GitHub にある epic「${g.onGitHub.title}」の`
      : "epic に属さない issue の";
  return { text: "まとまりを", spoken: `${which}まとまりを` };
}

/**
 * まとめて選ぶ・外す・畳む・開く（#614）。下書き全体と、epic のまとまりごとに出す。
 *
 * **選ぶと外すは 1 つのチェックボックスにする。** ボタンを 2 つ並べると、全部選んで
 * いるときの「選ぶ」と、1 件も選んでいないときの「外す」が押せないボタンになり、理由を
 * 出すことになる（ADR 0039）。一部だけ選んでいれば中間の印にし、押すと全部選ぶ。
 *
 * **畳むのは止めない。** 見え方が変わるだけなので、作成中も保存中も押せる。
 */
function DraftBulkTools({
  name,
  selection,
  frozen,
  frozenId,
  fold,
  onSelect,
  onFold,
}: {
  name: BulkName;
  /** 押しても何も変わらないなら null（`bulkSelectionOf`）。チェックを出さない。 */
  selection: "all" | "some" | "none" | null;
  frozen: boolean;
  frozenId: string | undefined;
  /** 押すと起きること。畳める項目が無ければ null で、ボタンを出さない。 */
  fold: "開く" | "畳む" | null;
  onSelect: (selected: boolean) => void;
  onFold: () => void;
}) {
  return (
    <div className="draft-bulk">
      {selection !== null && (
        <label>
          <input
            type="checkbox"
            checked={selection === "all"}
            // 中間の印は属性に無く、要素に直に書くしかない。
            ref={(el) => {
              if (el) el.indeterminate = selection === "some";
            }}
            disabled={frozen}
            onChange={() => onSelect(selection !== "all")}
            aria-label={`${name.spoken}選ぶ`}
            aria-describedby={frozenId}
          />
          {name.text}選ぶ
        </label>
      )}
      {fold !== null && (
        <button
          type="button"
          className="quiet"
          onClick={onFold}
          aria-label={`${name.spoken}${fold}`}
        >
          {name.text}
          {fold}
        </button>
      )}
    </div>
  );
}

/** 項目 1 件への操作。どれも下書きのその項目だけを書き換える。 */
type ItemActions = {
  onToggle: () => void;
  onKind: (kind: ItemKind) => void;
  onTitle: (title: string) => void;
  onBody: (body: string) => void;
  onUpdatesPrevious: (updatesPrevious: boolean) => void;
  onParent: (value: string) => void;
  onRemove: () => void;
};

/**
 * 解釈結果 1 件ぶんの、作るかどうかと中身。
 *
 * ラベルは番号（`DraftItem.ordinal`）で分ける。一覧に同じ役割の入力が何組も
 * 並ぶので、タイトルで分けると編集の途中でラベルが変わってしまう（ADR 0024）。
 * `localId` で分けると、読み上げで内部 ID（e1 / i2）が聞こえる（#300）。
 */
function DraftItemFields({
  item,
  view,
  folded,
  annotationId,
  frozen,
  editableKind,
  frozenId,
  parent,
  parentCandidates,
  createdParent,
  updateDiff,
  actions,
}: {
  item: InterpretedItem;
  /** 項目の見え方（`itemViews`、#565）。どの印を出すかはここから決める。 */
  view: ItemView;
  /**
   * 畳むか（#614）。畳むと、選ぶ・種別・タイトル・印の 1 行だけにする。
   * `view.staysOpen` の項目は畳まない。
   */
  folded: boolean;
  /**
   * 説明文の id を注釈ごとに分けるために持つ。
   *
   * **`localId` だけでは足りない。** 解釈の中でしか一意でないので、注釈が
   * 並ぶ一覧では別のカードの `i1` と同じ id になる。同じ id が 2 つあると、
   * 読み上げはどちらを読むか決められない（`web/CLAUDE.md`）。
   */
  annotationId: string;
  frozen: boolean;
  editableKind: boolean;
  /** 止めている理由の要素の id。止めていなければ undefined（#436）。 */
  frozenId: string | undefined;
  /** 親の欄の値（`parentValue`）。なしなら空文字（`shownParentOf`）。 */
  parent: string;
  /**
   * 親の候補。いま epic の項目すべて（`parentCandidates`）と、GitHub にある
   * epic（`githubParentCandidates`、ADR 0134）。
   */
  parentCandidates: { value: string; label: string }[];
  /**
   * 書き換えずに親とする、この下書きから作った epic（`createdParentOf`、ADR 0134）。
   * そうでなければ undefined。`title` は確定した控えの名前で、言い切れなければ無い。
   */
  createdParent: { title?: string } | undefined;
  /** 書き換える項目の差分（`UpdateDiff`、ADR 0125）。書き換えないなら null。 */
  updateDiff: ReactNode;
  actions: ItemActions;
}) {
  const {
    ordinal,
    selected,
    createdItem,
    rewritten,
    unconfirmed,
    locked,
    updatesPrevious,
    besideConverted,
    orphan,
    removable,
    staysOpen,
  } = view;
  const { onToggle, onKind, onTitle, onBody, onUpdatesPrevious, onParent, onRemove } =
    actions;
  const unconfirmedId = `draft-unconfirmed-${annotationId}-${item.localId}`;
  const showsHeadOnly = folded && !staysOpen;

  return (
    <div
      className={`draft-item${selected ? "" : " unselected"}${showsHeadOnly ? " folded" : ""}`}
    >
      <div className="draft-head">
        <input
          id={draftSelectId(annotationId, item.localId)}
          type="checkbox"
          checked={selected}
          // **押し直せない項目は選ばせない**（ADR 0056）。押せない理由は
          // 下の本文に出す（ADR 0039）。title に隠さない。
          disabled={frozen || locked}
          onChange={onToggle}
          aria-label={`${ordinal} 件目を作成する`}
          aria-describedby={locked ? unconfirmedId : undefined}
        />

        {editableKind ? (
          <select
            id={draftKindId(annotationId, item.localId)}
            className="draft-kind"
            value={item.kind}
            disabled={frozen}
            onChange={(e) => onKind(e.target.value as ItemKind)}
            aria-label={`${ordinal} 件目の種別`}
          >
            {itemKinds().map((k) => (
              <option key={k} value={k}>
                {ITEM_KIND_LABEL[k]}
              </option>
            ))}
          </select>
        ) : (
          <span className="kind">{ITEM_KIND_LABEL[item.kind]}</span>
        )}

        <input
          id={draftTitleId(annotationId, item.localId)}
          className="draft-title"
          value={item.title}
          disabled={frozen}
          onChange={(e) => onTitle(e.target.value)}
          aria-label={`${ordinal} 件目のタイトル`}
        />

        {/*
          作るのか書き換えるのかは、押す前に見えている必要がある（ADR 0026）。
          どちらも取り消せないが、取り返しのつかなさが違う。書き換えは前の内容を
          消す。

          **印だけでなく、覆せる形で出す。** 対応づけを解釈させるのは LLM でも、
          決めるのは開発者（ADR 0026）。指す先が GitHub から消えていると、
          更新のままでは作成が必ず失敗する。
        */}
        {unconfirmed ? (
          // **「作成した」より先に出す**（ADR 0056）。届いたか分からない
          // ものを「作成した」と名乗らせない。
          <span className="badge badge-unconfirmed">確認できていません</span>
        ) : createdItem ? (
          // 色は作ったときと揃える。どちらも「送り終えた」印で、これから書き換える
          // 印（`badge-updated`、注意の色）とは分ける。
          <span className="badge badge-created">
            {rewritten ? "更新した" : "作成した"}
          </span>
        ) : item.previousItemId && updatesPrevious ? (
          <span className="badge badge-updated">更新</span>
        ) : (
          // 新しく作る項目にも印を付ける（#201）。印が「更新」にしか無いと、
          // 印の無い項目が何になるのかを読み手が補うことになる。
          <span className="badge badge-new">新規</span>
        )}
      </div>

      {!showsHeadOnly && (
        <>
          {/*
        分からないことを分からないと出す（中核思想 3）。**「失敗しました」とは
        書かない。** GitHub が受理したあとで応答だけを失った場合も、受理せずに
        返した場合も、etoki からは区別できない。
      */}
          {unconfirmed && (
            <p className="hint" id={unconfirmedId}>
              {locked
                ? "GitHub に届いたか確認できていません。作られているかもしれないので、この下書きからは送り直せません。GitHub を見て確かめてください。"
                : "GitHub に届いたか確認できていません。選び直すと、同じ draft issue に書き直します。"}
            </p>
          )}

          {/*
        作った項目は、選び直すと書き換えになることを先に言う。チェックだけ
        外れていると、作り損ねたのか作ったのかが読めない。
      */}
          {createdItem && !unconfirmed && (
            <p className="hint">{sentItemHint(rewritten, selected)}</p>
          )}

          {/*
        **切り替えは見出しの行に置かない。** パネルは狭く、種別とタイトルが
        すでに並んでいる。同じ行に足すとタイトルが読めなくなり、押す前に中身が
        見えているという前提（ADR 0024）が崩れる。

        LLM が言ったこととの差も添える。既定のままなら出さない。「残ります」は
        ここでは言わない。取り残しは作成ボタンの手前にまとめて出しており
        （ADR 0026）、同じことを 2 箇所で数えることになる。
      */}
          {/*
        作った項目には出さない。作った ID の書き換えにしか送れないので
        （`markCreated`）、選ばせるものが無い。

        **送り直せない項目にも出さない**（ADR 0056）。選択そのものを止めて
        いるので、切り替えても送るものが変わらない。効かない選択肢を並べるのは
        状態を見せることにならない（中核思想 3）。
      */}
          {item.previousItemId && !createdItem && !locked && (
            <div className="draft-previous">
              <select
                value={updatesPrevious ? "update" : "create"}
                disabled={frozen}
                onChange={(e) => onUpdatesPrevious(e.target.value === "update")}
                aria-label={`${ordinal} 件目を更新するか新しく作るか`}
              >
                <option value="update">更新する</option>
                <option value="create">新しく作る</option>
              </select>
              {!updatesPrevious && (
                <span className="hint">
                  絵解きの結果では、既存の draft issue の更新でした。
                </span>
              )}
            </div>
          )}
          {besideConverted && (
            <p className="hint">
              変換された issue とは別に、draft issue をもう 1 つ作ります。
            </p>
          )}

          {/*
        親の epic を選び直す（#436）。LLM がつなぎ違えた親子を、絵解き直さずに
        直す。**見出しの行に置かない**（「更新する / 新しく作る」と同じ理由）。

        **選択の外れた epic も候補に出す。** 選び直せば親子がつながる。選んだ
        epic を勝手に選び直しはしない（ADR 0052）。そのあいだは下の文が、親なしで
        作られることを言う。候補が無い（粒度が issue の注釈など）なら欄ごと出さない。
      */}
          {item.kind === "issue" && parentCandidates.length > 0 && (
            <div className="draft-parent">
              <span aria-hidden="true">親の epic</span>
              <select
                id={draftParentId(annotationId, item.localId)}
                value={parent}
                disabled={frozen}
                onChange={(e) => onParent(e.target.value)}
                aria-label={`${ordinal} 件目の親の epic`}
                aria-describedby={frozenId}
              >
                <option value="">なし</option>
                {parentCandidates.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {/*
        親が消えたことを黙って起こさない（ADR 0024）。作られるものが変わって
        いるので、押す前に見えている必要がある。
      */}
          {orphan && <p className="hint">epic に属さない issue として作られます。</p>}
        </>
      )}

      {/*
        作った epic の選択を外したまま送る子（ADR 0134）。epic を選び直さなくても
        つながることと、epic には触らないことを押す前に言う。

        **畳んでも残す**（#614）。`staysOpen` には入れない。epic だけ作れて止まると残りの
        子が全部これになり、直すものが無いのに 1 件も畳めなくなる。
      */}
      {createdParent !== undefined && (
        <p className="hint">
          {createdParent.title === undefined
            ? "作成済みの epic の子として作られます。epic は書き換えません。"
            : `作成済みの epic「${createdParent.title}」の子として作られます。epic は書き換えません。`}
        </p>
      )}

      {!showsHeadOnly && (
        <>
          {updateDiff}

          <DraftItemBody
            ordinal={ordinal}
            body={item.body}
            frozen={frozen}
            onBody={onBody}
          />

          {/*
        **取り除けるのは足した項目だけ**（#436）。絵解いた答えの項目は選択を
        外して薄く残す。何を外したかが見えなくなる（ADR 0024）。
      */}
          {removable && (
            <div className="draft-remove">
              <button
                type="button"
                className="quiet"
                disabled={frozen}
                onClick={onRemove}
                aria-label={`${ordinal} 件目を取り除く`}
                aria-describedby={frozenId}
              >
                取り除く
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * タイトルの入力欄の id。足した項目へ焦点を移すのに使う（#436）。
 *
 * 注釈ごとに分ける。`localId` は解釈の中でしか一意でない（`annotationId` の説明）。
 */
function draftTitleId(annotationId: string, localId: string): string {
  return `draft-title-${annotationId}-${localId}`;
}

/** 選ぶ欄の id。まとめて外す欄が消えたあとに焦点を移すのに使う（#614）。 */
function draftSelectId(annotationId: string, localId: string): string {
  return `draft-select-${annotationId}-${localId}`;
}

/** 種別の欄の id。選び直したあとに焦点を戻すのに使う（#436）。 */
function draftKindId(annotationId: string, localId: string): string {
  return `draft-kind-${annotationId}-${localId}`;
}

/** 親の欄の id。選び直したあとに焦点を戻すのに使う（#436）。 */
function draftParentId(annotationId: string, localId: string): string {
  return `draft-parent-${annotationId}-${localId}`;
}

/**
 * この下書きから送った項目に添える、選び直すと何が起きるかの文（ADR 0052）。
 *
 * **最後に送ったときに作ったのか書き換えたのかで言い分ける**（#513）。どちらでも
 * 選び直せば同じ draft issue の書き換えになる（`targetItemIdOf`）。書き換えたものに
 * 「作成しました」と言うと、新しく作ったと読ませる。
 */
function sentItemHint(rewritten: boolean, selected: boolean): string {
  if (rewritten) {
    return selected
      ? "更新した draft issue をもう一度書き換えます。"
      : "更新しました。選び直すと、同じ draft issue をもう一度書き換えます。";
  }
  return selected
    ? "作成した draft issue を書き換えます。"
    : "作成しました。選び直すと、作成した draft issue を書き換えます。";
}

/**
 * これから作る draft issue の本文。**開いたまま出す**（#201）。
 *
 * 畳んでいたのは、狭い右のパネルで全部開くと一覧が縦に伸びて全体像が追え
 * なかったから。詳細は広い面なので、その理由が無い。空なら欄の中に「本文なし」と
 * 出す（`ItemBody` と同じ呼び方。読むときと直すときで呼び方が変わると別物に
 * 見える、ADR 0023）。**整形しない。** GitHub に送るのはこのテキストそのもので、
 * 整形すると「確認したもの」と「作られるもの」がずれる。
 */
function DraftItemBody({
  ordinal,
  body,
  frozen,
  onBody,
}: {
  ordinal: number;
  body: string;
  frozen: boolean;
  onBody: (body: string) => void;
}) {
  return (
    <textarea
      className="draft-body"
      value={body}
      rows={3}
      placeholder="本文なし"
      disabled={frozen}
      onChange={(e) => onBody(e.target.value)}
      aria-label={`${ordinal} 件目の本文`}
    />
  );
}

/**
 * 今回の作成で GitHub 側に置き去りになるもの（ADR 0026）。
 *
 * **消す判断はしない。** draft issue は削除できないので、etoki にできるのは
 * 「残ります」と見せるところまで。黙って落とすと、開発者は自分が何を置き去りに
 * したのかを確かめられない（中核思想 3）。
 *
 * 0 件なら何も出さない。常に枠を出すと、取り残しが無いことと 0 件であることの
 * 区別に注意を割かせる。
 */
function LeftBehind({
  items,
  parentNote,
  projectLink,
}: {
  items: SyncItem[];
  /**
   * 触らない issue が親を失うことの案内（#298、`leftBehindParentNote`）。親を
   * 失うものが無ければ undefined。「上の issue のうち」と言うので、一覧の下に出す。
   */
  parentNote: string | undefined;
  projectLink: ProjectLink | null;
}) {
  if (items.length === 0) return null;

  return (
    <div className="left-behind">
      <h3>触らないほう {items.length} 件</h3>
      <p className="hint">
        {`前回作った ${items.length} 件は、今回の作成では書き換わりません。`}
        {"GitHub 側にそのまま残ります。"}
      </p>
      <ul className="plain-list">
        {items.map((it) => (
          <li key={it.itemId}>
            <span className="kind">{it.kind}</span> {it.title}
            <ItemLink link={projectLink} item={it} />
          </li>
        ))}
      </ul>
      {parentNote && <p className="hint">{parentNote}</p>}
    </div>
  );
}

/**
 * 作成が GitHub の側の変化で止まったなら、その項目を下書きに載せる
 * （ADR 0125、#434）。直された項目と、draft issue でなくなっていた項目は、
 * 1 回の 409 に一緒に載りうる。
 */
function markChangedOnGitHub(draft: Draft, creation: CreationState | undefined): Draft {
  if (creation?.status !== "error") return draft;
  return markUnavailable(
    markEditedOnGitHub(draft, creation.editedOnGitHub ?? []),
    creation.unavailable ?? [],
  );
}

/**
 * 親の欄の値。下書きの epic と GitHub にある epic を 1 つの欄で選ぶので、
 * どちらの ID かを値に持たせる（ADR 0134）。localId と itemId が同じ文字列でも
 * 取り違えない。
 */
function parentValue(parent: ParentChoice | undefined): string {
  if (parent === undefined) return "";
  return "localId" in parent ? `draft:${parent.localId}` : `github:${parent.itemId}`;
}

/** `parentValue` の逆。なし（空文字）は undefined。 */
function parseParentValue(value: string): ParentChoice | undefined {
  if (value.startsWith("draft:")) return { localId: value.slice("draft:".length) };
  if (value.startsWith("github:")) return { itemId: value.slice("github:".length) };
  return undefined;
}
