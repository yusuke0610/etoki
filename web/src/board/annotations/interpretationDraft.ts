import type {
  CreatedRun,
  EditedDraftIssue,
  Granularity,
  Interpretation,
  InterpretedItem,
  ItemKind,
  SyncItem,
  UnavailableDraftIssue,
} from "../../api/types";
import { groupByEpic } from "./interpretation";

/** 解釈結果の 1 件と、それを作るかどうか。 */
export type DraftItem = {
  item: InterpretedItem;
  selected: boolean;

  /**
   * 読み上げの名前に使う番号（「1 件目のタイトル」、#300）。1 から。
   *
   * **内部 ID（`localId`）を名前にしない。** 読み上げで e1 / i2 のような記号が
   * 聞こえ、どの項目かを隣の欄まで進んで推し量ることになる。
   *
   * **絵解いた時点の、画面に並ぶ順で振り、手直しでは変えない。** 編集の途中で
   * 名前が変わらないこと（ADR 0024）が先にある。種別を変えると画面の並びは
   * 組み直される（`groupByEpic`）ので、そのあとは番号と並びがずれうる。
   * 下書きで足した項目（#436）は、足した時点の最大の次。取り除いても詰めない。
   */
  ordinal: number;

  /**
   * 前回作ったものを書き換えるか、新しく作るか。
   *
   * **`item.previousItemId` は LLM が答えたままにしておく。** 消して表すと
   * 「新しく作る」に倒した操作を戻せず、LLM が何と答えたのかも読めなくなる。
   * 対応づけを解釈させたうえで**決めるのは開発者**（ADR 0026）なので、
   * 答えのほうは残したまま、従うかどうかだけをここで持つ。
   *
   * 既定は LLM の答え。**触られたときだけ変わる。**
   */
  updatesPrevious: boolean;

  /**
   * この下書きから作った draft issue の itemId。まだ作っていなければ undefined。
   *
   * **作れた項目を同じ下書きから新規に作らせない**（ADR 0052）。draft issue は
   * 削除できないので、押し直しで重複すると取り消せない。選び直せば、この ID を
   * 更新先として送る。
   *
   * **`item.previousItemId` には書き込まない。** あちらは LLM の答えで、残す
   * 約束がある（`updatesPrevious`）。
   */
  createdItemId?: string;

  /**
   * この下書きから最後に送ったとき、作ったのか書き換えたのか（応答の `action`）。
   * まだ送っていなければ undefined。
   *
   * **下書きの印を分けるために持つ**（#513）。`createdItemId` は書き換えでも入る
   * （送った先の ID なので）ため、それだけでは「作成した」としか言えず、書き換えた
   * ものを新しく作ったと読ませる。**送るものは変えない。** 更新先は
   * `targetItemIdOf` が `createdItemId` から決める。
   */
  lastAction?: SyncItem["action"];

  /**
   * この下書きから送ったが、GitHub に届いたか分からない項目（ADR 0056）。
   *
   * 作成では相手の ID が返ってこないので `createdItemId` も持てない。**押し直し
   * の対象から外す。** 受理されていた場合、もう一度送ると消せない draft issue が
   * 重複する。受理されていなかったのかを確かめられるのは GitHub を見た開発者
   * だけなので、etoki は見せるところまでにする（中核思想 3）。
   *
   * 更新では相手の ID が分かっているので `createdItemId` も入る。そちらは
   * 選び直せる。同じ item への書き直しは重複を作らない。
   */
  unconfirmed?: boolean;

  /**
   * 送ったら GitHub で直されていると止まったときの、GitHub のいまの内容
   * （ADR 0125）。止まっていなければ undefined。
   *
   * **どの item の内容かを持つ**（`itemId`）。止まったあとで送り先を変えたら
   * （新しく作るに倒すなど）、この内容はもうこの項目のものではない。見るときは
   * `pendingGitHubEdit` を通す。
   */
  githubEdit?: EditedDraftIssue;

  /**
   * GitHub で直された内容を上書きしてよいと選んだか（ADR 0125）。既定は false。
   *
   * **既定で上書きしない。** 消えるのは人が GitHub で書いたもので、取り消せない。
   */
  overwrite?: boolean;

  /**
   * 送ったら、更新先が GitHub で issue に変換されたか消されていたと止まった
   * ときの、その更新先（#434、ADR 0125）。止まっていなければ undefined。
   *
   * **etoki からは書き換えない。** 変換された issue は etoki のものではない。
   * 出口は選択を外すか、新しく作るに倒すかで、どちらかは開発者が選ぶ。
   * `githubEdit` と同じく、どの item のことかを持つ。見るときは
   * `pendingUnavailable` を通す。新しく作るに倒したあとも残すのは、変換された
   * issue とは別にもう 1 つできることを言うため（`createsBesideConverted`）。
   */
  unavailable?: UnavailableDraftIssue;

  /**
   * 開発者が下書きで足した項目か（#436）。絵解いた答えにあった項目は undefined。
   *
   * **取り除けるのは足した項目だけ**（`removeItem`）。絵解いた答えの項目は選択を
   * 外して薄く残す。何を外したかが見えなくなるため（ADR 0024）。LLM の答えと
   * 区別して記録はしない。送れば、ほかの項目と同じく `sync_items` に控えられる。
   */
  added?: boolean;
};

/**
 * 作成前に開発者が手を入れた解釈結果。
 *
 * `summary` と `contentHash` は持ち回るだけで編集させない。`summary` は GitHub に
 * 作らない確認材料（ADR 0006）、`contentHash` は解釈時点の保存済みシーンを指す
 * 値で、フロントが組み立ててよいものではない（ADR 0010）。
 */
export type Draft = {
  summary: string;
  contentHash: string;
  /**
   * 作成が照合する前提の run（ADR 0122）。解釈が読んだ最新の run から始め、
   * この下書きから作ったらその run に進める（`markCreated`）。無ければ一度も
   * 作っていない。**組み立てない。** 受け取った値を持ち回るだけ。
   */
  baseRunId?: number;
  items: DraftItem[];
  /**
   * これまでに足した項目の数（#436）。足した項目の localId をここから振る。
   *
   * **取り除いても減らさない。** 取り除いた epic を親に指したままの子が残る
   * （`removeItem`）ので、同じ ID を使い回すと、その子が新しい項目にぶら下がる。
   */
  addedCount: number;
  /**
   * これまでに振った番号の最大（`DraftItem.ordinal`、#552）。足した項目の番号は
   * この次から振る。
   *
   * **取り除いても減らさない。** 残っている項目の最大から振ると、取り除いた
   * 項目の番号を次に足した項目が使い回し、読み上げの名前が取り除く前と同じに
   * なる（「5 件目」を取り除いて足すと、また「5 件目」）。
   */
  lastOrdinal: number;
};

/** 解釈結果をそのまま下書きにする。既定は全件作る。 */
export function createDraft(result: Interpretation): Draft {
  // 画面に並ぶ順（epic ごとにまとめ、親の無い issue は末尾）。
  const shown = groupByEpic(result.items).flatMap((g) => [
    ...(g.epic ? [g.epic] : []),
    ...g.issues,
  ]);
  const ordinal = new Map(shown.map((item, i) => [item.localId, i + 1]));

  return {
    summary: result.summary,
    contentHash: result.contentHash,
    ...(result.baseRunId === undefined ? {} : { baseRunId: result.baseRunId }),
    items: result.items.map((item) => ({
      item,
      selected: true,
      ordinal: ordinal.get(item.localId) ?? 0,
      updatesPrevious: Boolean(item.previousItemId),
    })),
    addedCount: 0,
    lastOrdinal: shown.length,
  };
}

/**
 * その項目を送るときの更新先。新しく作るなら undefined。
 *
 * **作った ID が先。** 作ったあとに「新しく作る」へ倒せると、同じ下書きから
 * 重複を作る道が戻る。
 */
export function targetItemIdOf(d: DraftItem): string | undefined {
  if (d.createdItemId) return d.createdItemId;
  return d.updatesPrevious ? d.item.previousItemId : undefined;
}

/**
 * 作成の応答に載った項目を「この下書きから作ったもの」にする（ADR 0052）。
 *
 * 載った項目は選択を外す。全部作れたら何も選ばれていないので、ボタンは
 * `blockingReasons` の理由で止まる。途中で失敗したなら、残りだけが選ばれた
 * まま残る。
 *
 * **作った epic を外しても、その子は作った epic の子として送る**（ADR 0134）。
 * epic は書き換えず、サーバーが GitHub でいまのタイトルを読んで子の Parent に
 * 書く。epic を選び直せば、これまでどおり作った ID の更新として一緒に送られる。
 * **勝手に選び直さない。** 書き換えるかどうかは開発者が決める（中核思想 3）。
 * どちらで作られるかは画面に出ている（`createdParentOf`）。
 *
 * 渡すのは 1 回の作成で増えたぶんだけにする。前に作った項目を選び直して
 * いたのに、今回の作成に載らなかった（手前で失敗した）ものまで外すと、
 * 選んだ操作が黙って消える。
 *
 * **作成の前提をその run に進める**（ADR 0122）。保存が応答の版を次の基準に
 * するのと同じで、進めないと、この下書きから続けて押した作成（作った項目の
 * 選び直しや、途中で失敗した残り）が、自分の作った run と食い違って 409 になる。
 */
export function markCreated(draft: Draft, created: CreatedRun): Draft {
  const byLocalId = new Map(created.items.map((it) => [it.localId, it]));

  return {
    ...draft,
    baseRunId: created.runId,
    items: draft.items.map((d) => {
      const written = byLocalId.get(d.item.localId);
      if (written === undefined) return d;

      // **届いたか分からず、相手の ID も分からない**（ADR 0056）。作成の応答を
      // 失った項目がこれ。`createdItemId` を空文字で埋めると `targetItemIdOf` が
      // 落として新規作成に戻り、押し直しで重複する道が開く。
      // **止まった内容も外す**（ADR 0125）。書けたなら控えはいま書いた内容になり、
      // 前に止まったときの GitHub の内容と比べる理由が無い。残すと、選び直した
      // ときに古い内容で上書きを訊く。
      // 止まった更新先も外す（#434）。書けたなら送り先はもうそこではない。
      const sent = {
        ...d,
        githubEdit: undefined,
        overwrite: false,
        unavailable: undefined,
      };
      if (!written.confirmed && written.itemId === "") {
        return {
          ...sent,
          selected: false,
          unconfirmed: true,
          lastAction: written.action,
        };
      }

      return {
        ...sent,
        selected: false,
        createdItemId: written.itemId,
        unconfirmed: !written.confirmed,
        lastAction: written.action,
      };
    }),
  };
}

/**
 * GitHub で直されていると止まった項目に、GitHub のいまの内容を載せる（ADR 0125）。
 *
 * 載せるのは、いまの送り先が止まった item の項目だけ。**上書きは既定で選ばない。**
 * 前と違う版で止まったなら、上書きの選択も戻す。許したのは前に見せた内容を
 * 消すことで、いまの内容ではない。
 *
 * **載らなかった項目の止まりは消さない。** 上書きを選んだ項目は、版が合えば
 * サーバーが通すので次の 409 に載らない。それを「直されていない」と読んで選択を
 * 捨てると、送り直したときにその項目でまた止まる。
 */
export function markEditedOnGitHub(draft: Draft, edited: EditedDraftIssue[]): Draft {
  const byItemId = new Map(edited.map((it) => [it.itemId, it]));
  return {
    ...draft,
    items: draft.items.map((d) => {
      const target = targetItemIdOf(d);
      const now = target === undefined ? undefined : byItemId.get(target);
      if (now === undefined) return d;
      const same =
        d.githubEdit?.itemId === now.itemId && d.githubEdit.version === now.version;
      return { ...d, githubEdit: now, overwrite: same ? d.overwrite : false };
    }),
  };
}

/**
 * いまの送り先について止まった、GitHub のいまの内容。無ければ undefined
 * （ADR 0125）。
 *
 * 選択を外した項目でも返す。外すと送らないだけで、GitHub で直されていることは
 * 変わらない（画面は止まった内容を見せ続けてよい）。
 */
export function pendingGitHubEdit(d: DraftItem): EditedDraftIssue | undefined {
  if (d.githubEdit === undefined) return undefined;
  return d.githubEdit.itemId === targetItemIdOf(d) ? d.githubEdit : undefined;
}

/**
 * 更新先が GitHub で issue に変換されたか消されていたと止まった項目に、
 * そのことを載せる（#434、ADR 0125）。
 *
 * 載せるのは、いまの送り先が止まった item の項目だけ。**載らなかった項目の
 * 止まりは消さない**（`markEditedOnGitHub` と同じ理由）。変換も削除も GitHub で
 * 戻ることは無い。
 */
export function markUnavailable(draft: Draft, gone: UnavailableDraftIssue[]): Draft {
  const byItemId = new Map(gone.map((it) => [it.itemId, it]));
  return {
    ...draft,
    items: draft.items.map((d) => {
      const target = targetItemIdOf(d);
      const now = target === undefined ? undefined : byItemId.get(target);
      return now === undefined ? d : { ...d, unavailable: now };
    }),
  };
}

/**
 * いまの送り先が、GitHub で issue に変換されたか消されていたなら、その更新先。
 * 無ければ undefined（#434）。新しく作るに倒すと外れる。
 */
export function pendingUnavailable(d: DraftItem): UnavailableDraftIssue | undefined {
  if (d.unavailable === undefined) return undefined;
  return d.unavailable.itemId === targetItemIdOf(d) ? d.unavailable : undefined;
}

/**
 * 変換された issue の代わりに新しく作るに倒した項目か（#434）。
 *
 * 押す前に「変換された issue とは別に draft issue がもう 1 つできる」と言う
 * ために見る。etoki が変換された issue を書き換えないので、そちらは残る。
 */
export function createsBesideConverted(d: DraftItem): boolean {
  // この下書きから作った項目は、送り先が作った ID に決まっていて新しくは作らない
  // （`targetItemIdOf`）。
  return d.unavailable?.reason === "converted" && targetItemIdOf(d) === undefined;
}

/** GitHub で直された内容を上書きするかを決める（ADR 0125）。 */
export function setOverwrite(draft: Draft, localId: string, overwrite: boolean): Draft {
  return {
    ...draft,
    items: draft.items.map((d) => (d.item.localId === localId ? { ...d, overwrite } : d)),
  };
}

/**
 * その項目をもう一度送れるか。
 *
 * **送り先が分からない項目だけを止める**（ADR 0056）。相手の ID が分かって
 * いれば、届いたか分からなくても書き直しで重複は作らない。
 */
export function canResend(d: DraftItem): boolean {
  return !d.unconfirmed || Boolean(d.createdItemId);
}

/**
 * 「新しく作る」に切り替えられるか。
 *
 * この下書きから作った項目は更新にしか送れない（`setUpdatesPrevious` が
 * 切り替えを受け付けない）。送り先の分からない項目は選び直させない（ADR 0056）。
 * 項目の中の案内と、作成ボタンを止める理由の両方がこれを見る。
 */
export function canCreateInstead(d: DraftItem): boolean {
  return !d.createdItemId && canResend(d);
}

/**
 * 親の指し方（ADR 0134）。下書きの epic は localId で、GitHub にある epic は
 * itemId で指す。
 */
export type ParentChoice = { localId: string } | { itemId: string };

/**
 * その項目を送るときの親。持てないなら undefined。
 *
 * **この 1 つの規則で、親を失う 3 つの経路がまとめて片づく。** 親の epic を
 * 選択から外した / 親を issue に変えた / そもそも親が指定されていない。
 *
 * サーバーの `Interpretation.Validate` は、指す先の無い parentLocalId も、
 * epic が親を持つことも、issue を親にすることも拒む
 * （`internal/domain/interpretation_validate.go`）。ここを通した親だけを送れば、
 * 画面から作れる組み合わせがその検証に引っかかることはない。
 *
 * **GitHub にある epic は書き換えずに itemId で指す**（ADR 0134）。2 つの経路が
 * ある。
 *
 * - この下書きから作った epic の選択を外したまま、その子を送る（ADR 0052 の
 *   部分失敗のあと）。epic を選び直さなくても、作った epic の子として作る。
 * - 親の欄で「GitHub にある」epic を選ぶ。ただし、選んでいる下書きの epic が
 *   それを書き換えるなら、その epic を localId で指す。書き換えた後のタイトルを
 *   親にするため（サーバーは itemId で指すのを 400 で弾く）。
 */
function sentParentOf(
  items: DraftItem[],
  target: InterpretedItem,
): ParentChoice | undefined {
  // epic は親を持てない。kind を epic に変えた項目もここで落ちる。
  if (target.kind === "epic") return undefined;

  const parentItemId = target.parentItemId;
  if (parentItemId !== undefined) {
    const rewriting = items.find((d) => d.selected && targetItemIdOf(d) === parentItemId);
    if (rewriting === undefined) return { itemId: parentItemId };
    // 同じ item を issue に倒して書き換えるなら、親は無くなる。
    return rewriting.item.kind === "epic"
      ? { localId: rewriting.item.localId }
      : undefined;
  }

  const parentLocalId = target.parentLocalId;
  if (parentLocalId === undefined) return undefined;

  const parent = items.find((d) => d.item.localId === parentLocalId);
  if (!parent) return undefined;
  if (parent.item.kind !== "epic") return undefined;
  if (parent.selected) return { localId: parentLocalId };
  // 作った epic は GitHub にあるので、選び直さなくても指せる（ADR 0134）。
  // **選び直さない**（ADR 0052）。届いたか分からない作成は ID が無いので指せない。
  if (parent.createdItemId) return { itemId: parent.createdItemId };
  return undefined;
}

/**
 * 選択を外した、この下書きから作った epic を書き換えずに親とする項目なら、その
 * epic（ADR 0134）。そうでなければ undefined。
 *
 * 押す前に「作成済みの epic の子として作られる。epic は書き換えない」と言うために
 * 見る。親なしと言えば嘘になり、何も言わなければ epic を選び直さないとつながらない
 * ように読める。
 */
export function createdParentOf(draft: Draft, localId: string): DraftItem | undefined {
  const d = draft.items.find((x) => x.item.localId === localId);
  if (!d || !d.selected || d.item.parentLocalId === undefined) return undefined;
  const sent = sentParentOf(draft.items, d.item);
  if (sent === undefined || !("itemId" in sent)) return undefined;
  return draft.items.find(
    (x) => x.item.localId === d.item.parentLocalId && x.createdItemId === sent.itemId,
  );
}

/**
 * 作る / 作らないを切り替える。
 *
 * **epic を外すと、その epic を親に持つ issue も一緒に外れる。** 親だけ消えて
 * 子が残ると、開発者が選んだつもりのない「親なしの issue」が GitHub にできる。
 *
 * 戻すときは連動させない。外したものを勝手に戻すと、外した操作がどこまで
 * 効いているのか分からなくなる。子は 1 件ずつ戻せる（戻したものは親なしの
 * issue として作られる。それは画面に出す）。
 */
export function toggleItem(draft: Draft, localId: string): Draft {
  const target = draft.items.find((d) => d.item.localId === localId);
  if (!target) return draft;

  // **送り先の分からない項目は選び直させない**（ADR 0056）。外すのは通す。
  // 止めるのは「もう一度 GitHub に送る」ことだけで、選択を外して他の項目を
  // 送ることまで塞ぐ理由は無い。
  if (!target.selected && !canResend(target)) return draft;

  const selected = !target.selected;
  const cascades = !selected && target.item.kind === "epic";

  return {
    ...draft,
    items: draft.items.map((d) => {
      if (d.item.localId === localId) return { ...d, selected };
      if (cascades && d.item.parentLocalId === localId) return { ...d, selected: false };
      return d;
    }),
  };
}

/**
 * 「まとめて選ぶ」が選ぶ項目か（#614）。
 *
 * この下書きから送った項目は選ばない。選ぶと、作ったものは書き換えになり（ADR 0052）、
 * 届いたか分からないものは重複しうる（ADR 0056）。どちらも 1 件ずつ見て決める。
 * GitHub で issue に変換されたか消されていた更新先も、選んでも送れない（#434）ので
 * 選ばない。
 */
function canSelectInBulk(d: DraftItem): boolean {
  return !isSent(d) && pendingUnavailable(d) === undefined;
}

/**
 * まとめて選ぶ欄の状態（#614）。押しても何も変わらないなら null で、欄を出さない。
 *
 * `"all"` は、まとめて選べる項目が全部選ばれていること。送った項目は数えない。
 * **まとめて選べる項目が無くても、選ばれている項目があれば `"all"`。** 選び直した
 * 送り済みの項目や、選んだあとに更新先が無くなった項目を、まとめて外せるようにする。
 */
export function bulkSelectionOf(
  draft: Draft,
  localIds: ReadonlySet<string>,
): "all" | "some" | "none" | null {
  const scope = draft.items.filter((d) => localIds.has(d.item.localId));
  const selectable = scope.filter(canSelectInBulk);
  const anySelected = scope.some((d) => d.selected);
  if (selectable.length === 0) return anySelected ? "all" : null;
  if (selectable.every((d) => d.selected)) return "all";
  return anySelected ? "some" : "none";
}

/**
 * まとめて選ぶ・外す（#614）。
 *
 * **選ぶときと外すときで、対象が違う。** 選ぶのは `canSelectInBulk` の項目だけ。外す
 * のは範囲の全部で、選び直した送り済みの項目も外す。外して GitHub に起きることは無い。
 */
export function selectInBulk(
  draft: Draft,
  localIds: ReadonlySet<string>,
  selected: boolean,
): Draft {
  return {
    ...draft,
    items: draft.items.map((d) =>
      localIds.has(d.item.localId) && (!selected || canSelectInBulk(d))
        ? { ...d, selected }
        : d,
    ),
  };
}

/** 1 件だけを差し替える。 */
function editItem(
  draft: Draft,
  localId: string,
  edit: (item: InterpretedItem) => InterpretedItem,
): Draft {
  return {
    ...draft,
    items: draft.items.map((d) =>
      d.item.localId === localId ? { ...d, item: edit(d.item) } : d,
    ),
  };
}

/**
 * 種別を変える。
 *
 * **`parentLocalId` は消さない。** epic に変えた項目の親は送信時に落ちるだけ
 * なので、issue に戻せば親も戻る。ここで消すと、変えた操作が取り消せなくなる。
 */
export function setKind(draft: Draft, localId: string, kind: ItemKind): Draft {
  return editItem(draft, localId, (item) => ({ ...item, kind }));
}

export function setTitle(draft: Draft, localId: string, title: string): Draft {
  return editItem(draft, localId, (item) => ({ ...item, title }));
}

export function setBody(draft: Draft, localId: string, body: string): Draft {
  return editItem(draft, localId, (item) => ({ ...item, body }));
}

/**
 * 空の項目を足す（#436）。LLM が取りこぼしたものを、絵解き直さずに足せるようにする。
 *
 * 中身は人が書くので空から始める。種別は issue、親なし、新しく作る。番号はこれまでに
 * 振った最大の次で、取り除いた項目の番号も使い回さない（`Draft.lastOrdinal`）。
 * localId は絵解いた答えの ID とも重ならないように振る（サーバーが一意を確かめる）。
 */
export function addItem(draft: Draft): Draft {
  const taken = new Set(draft.items.map((d) => d.item.localId));
  let addedCount = draft.addedCount;
  let localId: string;
  do {
    addedCount += 1;
    localId = `added-${addedCount}`;
  } while (taken.has(localId));

  const ordinal = draft.lastOrdinal + 1;
  return {
    ...draft,
    addedCount,
    lastOrdinal: ordinal,
    items: [
      ...draft.items,
      {
        item: { localId, kind: "issue", title: "", body: "" },
        selected: true,
        ordinal,
        updatesPrevious: false,
        added: true,
      },
    ],
  };
}

/** 下書きから取り除けるか（#436）。足した項目で、まだ送っていないものだけ。 */
export function canRemove(d: DraftItem): boolean {
  return Boolean(d.added) && !isSent(d);
}

/**
 * 足した項目を取り除く（#436）。取り除けない項目なら、下書きをそのまま返す。
 *
 * **絵解いた答えの項目は取り除かない。** 選択を外して薄く残す（ADR 0024）。
 * **送った項目も取り除かない。** GitHub にあるものが下書きから見えなくなる。
 *
 * **取り除いた epic を親に指す子の親は消さない。** 子は親なしで作られ、それを
 * 画面に出す（`orphanedLocalIds`）。黙って親を外すと、構造が変わったことが
 * 見えない（ADR 0024）。
 */
export function removeItem(draft: Draft, localId: string): Draft {
  const target = draft.items.find((d) => d.item.localId === localId);
  if (!target || !canRemove(target)) return draft;
  return { ...draft, items: draft.items.filter((d) => d !== target) };
}

/**
 * 親の epic を付け替える（#436）。undefined なら親なし。GitHub にある epic は
 * itemId で指す（ADR 0134）。
 *
 * **送るときの規則は変えない**（`sentParentOf`）。選択の外れた epic を選んでも、
 * その epic を選び直すまでは、作っていれば書き換えずにその子として、作って
 * いなければ親なしで作られる。**epic を勝手に選び直さない**（ADR 0052）。
 */
export function setParent(
  draft: Draft,
  localId: string,
  parent: ParentChoice | undefined,
): Draft {
  return editItem(draft, localId, (item) => {
    // なしはキーごと落とす。絵解いた答えで親の無い項目と同じ形にする。
    // 2 つの欄は同時に持たない（サーバーが 400 で弾く）。
    const next = { ...item };
    delete next.parentLocalId;
    delete next.parentItemId;
    if (parent === undefined) return next;
    return "localId" in parent
      ? { ...next, parentLocalId: parent.localId }
      : { ...next, parentItemId: parent.itemId };
  });
}

/**
 * 親の候補（#436）。いま epic の項目すべて。
 *
 * **作成済みで選択の外れた epic も出す。** 選び直せば親子がつながる。候補から
 * 消すと、つなぐ道が画面から見えなくなる。
 */
export function parentCandidates(draft: Draft): DraftItem[] {
  return draft.items.filter((d) => d.item.kind === "epic");
}

/**
 * 親の候補のうち、その注釈の「GitHub にある」epic（ADR 0134）。書き換えずに
 * 親にできる。サーバーが指せるのもこの範囲だけ（ADR 0026 の更新先と同じ）。
 *
 * **この下書きから作った epic は出さない。** 下書きの epic として候補に出ていて、
 * 選べば同じ item を指す。2 つ並ぶと、どちらを選べばよいのかが分からない。
 */
export function githubParentCandidates(draft: Draft, previous: SyncItem[]): SyncItem[] {
  const created = new Set(draft.items.map((d) => d.createdItemId).filter(Boolean));
  return previous.filter((it) => it.kind === "epic" && !created.has(it.itemId));
}

/**
 * 親の欄に出す親。送る親（`sentParentOf`）と同じものを出す。GitHub にある epic を
 * 指したまま、それを下書きの epic が作った・書き換えたなら、その下書きの epic を
 * 出す。どちらにも当たらなければ undefined（なし）。
 *
 * 選択は見ない。選択の外れた epic を親にした子は、欄にはその epic を出し、
 * どう作られるかを別に出す（`orphanedLocalIds` / `createdParentOf`）。
 */
export function shownParentOf(
  draft: Draft,
  localId: string,
  previous: SyncItem[],
): ParentChoice | undefined {
  const item = draft.items.find((d) => d.item.localId === localId)?.item;
  if (item === undefined) return undefined;
  if (item.parentItemId !== undefined) {
    const itemId = item.parentItemId;
    if (githubParentCandidates(draft, previous).some((it) => it.itemId === itemId)) {
      return { itemId };
    }
    // 下書きの epic が同じ item を作った・書き換えたので候補から外れた。送るのは
    // その item（`sentParentOf`）なので、欄にはそれに当たる下書きの epic を出す。
    // 「なし」と出すと、出ている親と送る親が食い違う。
    const same = draft.items.find(
      (d) => d.item.kind === "epic" && targetItemIdOf(d) === itemId,
    );
    return same ? { localId: same.item.localId } : undefined;
  }
  const parentLocalId = item.parentLocalId;
  if (parentLocalId === undefined) return undefined;
  const parent = draft.items.find((d) => d.item.localId === parentLocalId);
  return parent?.item.kind === "epic" ? { localId: parentLocalId } : undefined;
}

/**
 * 下書きの並びの 1 まとまり。`epic` か `onGitHub` のどちらか（または両方無し）。
 */
export type DraftGroup = {
  /** 下書きの epic。 */
  epic?: InterpretedItem;
  /** 書き換えずに親にする、GitHub にある epic（ADR 0134）。 */
  onGitHub?: SyncItem;
  issues: InterpretedItem[];
};

/**
 * 下書きを epic ごとにまとめる。親の無い issue は末尾（`groupByEpic`）。
 *
 * **GitHub にある epic を親に選んだ issue は、その epic のまとまりに置く**
 * （ADR 0134）。「epic に属さない issue」に並べると、親を付けたのに親なしに見える。
 * 選んでいる下書きの epic がその item を書き換えるなら、その epic の下に置く。
 */
export function draftGroups(draft: Draft, previous: SyncItem[]): DraftGroup[] {
  // 選んでいる下書きの項目が書き換える item。送るときの規則（`sentParentOf`）と
  // 揃える。**種別は見ずに引き、引いてから種別で分ける。** issue に倒して書き換える
  // なら、その item を親にした子は親なしで送られる。選択の外れた項目は書き換えない
  // ので、子は GitHub にある epic を指す。
  const rewrittenBy = new Map<string, InterpretedItem>();
  for (const d of draft.items) {
    const target = targetItemIdOf(d);
    if (d.selected && target !== undefined && !rewrittenBy.has(target)) {
      rewrittenBy.set(target, d.item);
    }
  }

  const onGitHub = new Map<string, DraftGroup>();
  const rest: InterpretedItem[] = [];
  for (const { item } of draft.items) {
    if (item.kind === "issue" && item.parentItemId !== undefined) {
      const rewriting = rewrittenBy.get(item.parentItemId);
      if (rewriting !== undefined) {
        // 並べ替えのための写し。親なしは末尾の「epic に属さない issue」に並ぶ。
        const copy: InterpretedItem = { ...item };
        if (rewriting.kind === "epic") copy.parentLocalId = rewriting.localId;
        else delete copy.parentItemId;
        rest.push(copy);
        continue;
      }
      const epic = previous.find(
        (it) => it.itemId === item.parentItemId && it.kind === "epic",
      );
      if (epic !== undefined) {
        const group = onGitHub.get(epic.itemId) ?? { onGitHub: epic, issues: [] };
        group.issues.push(item);
        onGitHub.set(epic.itemId, group);
        continue;
      }
    }
    rest.push(item);
  }

  // 並べ替えのために作った写しは返さない。手直しの欄に渡るのは下書きの項目そのもの。
  const original = new Map(draft.items.map((d) => [d.item.localId, d.item]));
  const back = (it: InterpretedItem) => original.get(it.localId) ?? it;
  const groups: DraftGroup[] = groupByEpic(rest).map((g) => ({
    ...g,
    issues: g.issues.map(back),
  }));

  // 親の無い issue のまとまりは末尾のまま。GitHub にある epic はその手前に置く。
  const tail = groups.at(-1)?.epic === undefined ? groups.splice(-1) : [];
  return [...groups, ...onGitHub.values(), ...tail];
}

/**
 * 前回作ったものを書き換えるか、新しく作るかを決める。
 *
 * **LLM が対応づけた先が GitHub から消えていると、更新のままでは作成が必ず
 * 失敗する。** その item は畳み込みに残り続けるので、解釈をやり直しても同じ
 * ところで止まりうる。ここが無いと、出口はその項目ごと外すことしか無い。
 *
 * **`previousItemId` は書き換えない。** 戻せる形にしておく（`DraftItem`）。
 * LLM が「新しく作る」と答えた項目には指す先が無いので、true に倒しても
 * 送るものは増えない（`buildInterpretation`）。
 */
export function setUpdatesPrevious(
  draft: Draft,
  localId: string,
  updatesPrevious: boolean,
): Draft {
  return {
    ...draft,
    items: draft.items.map((d) =>
      // 作った項目は更新にしか送れない（`targetItemIdOf`）。切り替えだけ
      // 受け付けると、画面と送るものが食い違う。
      d.item.localId === localId && !d.createdItemId ? { ...d, updatesPrevious } : d,
    ),
  };
}

/**
 * 作成リクエストに載せる内容。選んだものだけを、持てる親だけつけて返す。
 *
 * 項目は 1 つずつ組み立て直す。まるごと写すと、契約に増えたフィールドが
 * 黙って通り抜ける。ここが落ちるなら、増えたフィールドを画面で扱うかどうかを
 * 決めるべきところ。
 */
export function buildInterpretation(draft: Draft): Interpretation {
  const items = draft.items
    .filter((d) => d.selected)
    .map((d) => {
      const parent = sentParentOf(draft.items, d.item);
      const item: InterpretedItem = {
        localId: d.item.localId,
        kind: d.item.kind,
        title: d.item.title,
        body: d.item.body,
      };
      if (parent !== undefined && "localId" in parent)
        item.parentLocalId = parent.localId;
      if (parent !== undefined && "itemId" in parent) item.parentItemId = parent.itemId;
      // 対応づけは開発者が確かめたものを送り返す。**新しく作るに倒したら
      // 送らない**（ADR 0026）。この下書きから作った項目は、作った ID を送る
      // （ADR 0052）。サーバー側の検査（previous_item_unknown）はそのまま効く。
      const target = targetItemIdOf(d);
      if (target) item.previousItemId = target;
      // 上書きを選んだなら、見せた版を送り返す（ADR 0125）。サーバーは版が
      // 合うときだけ通すので、見せたあとで直されていればまた止まる。
      const edited = pendingGitHubEdit(d);
      if (edited !== undefined && d.overwrite) item.overwriteVersion = edited.version;
      return item;
    });

  return {
    summary: draft.summary,
    contentHash: draft.contentHash,
    ...(draft.baseRunId === undefined ? {} : { baseRunId: draft.baseRunId }),
    items,
  };
}

/**
 * 親を失ったまま作られる issue の localId。
 *
 * 画面に出すために持つ。**構造が変わったことを黙って起こさない**のが目的で、
 * 便利のための表示ではない。
 */
export function orphanedLocalIds(draft: Draft): Set<string> {
  const out = new Set<string>();

  for (const d of draft.items) {
    if (!d.selected) continue;
    // epic はもともと親を持たない。持っていた parentLocalId は無視される。
    if (d.item.kind === "epic") continue;
    if (d.item.parentLocalId === undefined && d.item.parentItemId === undefined) continue;
    if (sentParentOf(draft.items, d.item) === undefined) out.add(d.item.localId);
  }

  return out;
}

/**
 * 項目 1 件の見え方（#565）。下書きの画面が項目ごとに出し分ける印の材料。
 *
 * **真偽値と番号だけを持つ。文言は持たない。** どの見え方になるかはここで決めて
 * 単体テストで固定し、何と言うかは画面が選ぶ。見え方を足すなら、ここと
 * `itemViews` に足す。画面の中で `DraftItem` から式を組まない（単体テストから
 * 引けなくなる）。
 */
export type ItemView = {
  /** 読み上げの名前に使う番号（`DraftItem.ordinal`）。 */
  ordinal: number;
  selected: boolean;
  /**
   * この解釈から作った項目か（ADR 0052）。
   *
   * 作った項目は新規には戻せない。選び直すと、作った draft issue の書き換えに
   * なる。
   */
  createdItem: boolean;
  /**
   * 作った項目のうち、最後に送ったときに書き換えたものか（`lastAction`、#513）。
   * `createdItem` でないときは常に false。
   *
   * 書き換えたものを「作成した」と言うと、新しく作ったのか書き換えたのかを
   * 取り違える。作成の結果の一覧と同じく、作ったか書き換えたかを分けて残す
   * （ADR 0026）。
   */
  rewritten: boolean;
  /**
   * 送ったが、GitHub に届いたか分からない項目か（ADR 0056）。
   *
   * **`createdItem` と重ならないとは限らない。** 更新では相手の ID が分かって
   * いるので、届いたか分からなくても書き直しには送れる。
   */
  unconfirmed: boolean;
  /**
   * もう一度送れない項目か（`canResend` の裏返し、ADR 0056）。
   *
   * 送り先の ID が分からない未確定の作成がこれ。受理されていた場合、もう一度
   * 送ると消せない draft issue が重複する。
   */
  locked: boolean;
  /**
   * LLM が対応づけた更新先に、実際に書き込むか（`DraftItem.updatesPrevious`）。
   * 既定は従う（ADR 0026）。
   *
   * `previousItemId` を持たない項目では常に false。切り替えも出さない。指す先が
   * 無いので、選ばせるものが無い。
   */
  updatesPrevious: boolean;
  /**
   * 選んだうえで、GitHub で issue に変換された更新先の代わりに新しく作る項目か
   * （#434）。変換された issue は残るので、もう 1 つできることを押す前に言う。
   * 送らないなら何も起きないので、選んでいない項目では false。
   */
  besideConverted: boolean;
  /**
   * 親を失ったまま作られる issue か（`orphanedLocalIds`）。
   *
   * 選ばれていない項目は最初から含まれない。画面で `selected` と重ねて判定
   * しない。同じことを 2 箇所で決めることになる。
   */
  orphan: boolean;
  /** 取り除けるか（`canRemove`）。足した項目で、まだ送っていないものだけ。 */
  removable: boolean;
  /**
   * 畳んでも開いたままにするか（#614）。作成を止めている項目と、押す前に読ませる
   * 文がある項目。畳むと「タイトルが空の項目があります」とだけ出て、どれのことかが
   * 見えない。
   *
   * **書き換えと、送り終えたことは入れない。** 畳んでも残る行に印が出ている。
   */
  staysOpen: boolean;
};

/**
 * 下書きの項目ごとの見え方を、`localId` で引ける形で返す（#565）。
 *
 * 取り残し（`orphan`）だけは下書き全体から決まるので、1 回だけ数える。
 */
export function itemViews(draft: Draft): Map<string, ItemView> {
  const orphans = orphanedLocalIds(draft);
  return new Map(
    draft.items.map((d) => {
      const createdItem = Boolean(d.createdItemId);
      return [
        d.item.localId,
        {
          ordinal: d.ordinal,
          selected: d.selected,
          createdItem,
          rewritten: createdItem && d.lastAction === "updated",
          unconfirmed: Boolean(d.unconfirmed),
          locked: !canResend(d),
          updatesPrevious: d.updatesPrevious,
          besideConverted: d.selected && createsBesideConverted(d),
          orphan: orphans.has(d.item.localId),
          removable: canRemove(d),
          staysOpen:
            !canResend(d) ||
            orphans.has(d.item.localId) ||
            (d.selected &&
              (d.item.title.trim() === "" ||
                createsBesideConverted(d) ||
                pendingGitHubEdit(d) !== undefined ||
                pendingUnavailable(d) !== undefined)),
        },
      ];
    }),
  );
}

/**
 * このまま作成させない理由。空なら押させてよい。
 *
 * **正本はサーバーの `Interpretation.Validate`。** ここに置いてあるのは、画面から
 * 作れてしまう組み合わせを押す前に止めるためのもので、判定を移したわけではない。
 * 食い違ったときに起きるのは「押せて 400 が返る」までで、画面が通したものが
 * 検証を素通りすることはない。
 *
 * 粒度が issue の注釈では kind を変えさせないので、「issue 指定なのに epic が
 * ある」はここに要らない。
 *
 * **この下書きから送ったあとに何も選ばれていなければ、送り終えたことだけを言う**
 * （#513）。送れた項目は選択を外す（`markCreated`）ので、選んだものを全部送れた
 * 直後はこの形になる。「選ばれていません」は失敗の言い方で、押し直したくなる。粒度 epic の
 * 理由も重ねない。作った epic を選び直させる案内になり、選び直すと書き換えになる。
 * 「作り終えた」と言わないのは、書き換えと、届いたか分からない書き込み（ADR 0056）も
 * ここに来るため。どちらも送ったことまでは確か。
 */
export function blockingReasons(draft: Draft, granularity: Granularity): string[] {
  const selected = draft.items.filter((d) => d.selected);
  const reasons: string[] = [];

  if (selected.length === 0 && draft.items.some(isSent)) {
    return ["選んだものは GitHub に送り終えました。"];
  }
  if (selected.length === 0) {
    reasons.push("作るものが 1 件も選ばれていません。");
  }
  if (selected.some((d) => d.item.title.trim() === "")) {
    reasons.push("タイトルが空の項目があります。");
  }
  // 上書きも選択の取り消しもしないまま押せば、同じ 409 が返る（ADR 0125）。
  if (selected.some((d) => pendingGitHubEdit(d) !== undefined && !d.overwrite)) {
    reasons.push("GitHub で直された項目があります。上書きするか、選択を外してください。");
  }
  // etoki は draft issue でないものを書き換えない（#434）。送れば同じ 409 が返る。
  // **切り替えられない項目に「新しく作る」を案内しない。** この下書きから送った
  // 項目は更新にしか送れない（`setUpdatesPrevious`）ので、出口は選択を外すだけ。
  const unavailable = selected.filter((d) => pendingUnavailable(d) !== undefined);
  if (unavailable.length > 0) {
    const switchable = unavailable.filter(canCreateInstead).length;
    const exit =
      switchable === unavailable.length
        ? "選択を外すか、「新しく作る」に切り替えてください。"
        : switchable === 0
          ? "選択を外してください。"
          : "選択を外すか、切り替えられる項目は「新しく作る」に切り替えてください。";
    reasons.push(`GitHub で issue に変換されたか消された項目があります。${exit}`);
  }
  // GitHub にある epic の子も epic の下に作るものとして数える（ADR 0134）。
  // サーバーの粒度の検査と同じ（`validateGranularity`）。
  const underEpic = (d: DraftItem) => {
    const parent = sentParentOf(draft.items, d.item);
    return parent !== undefined && "itemId" in parent;
  };
  if (
    granularity === "epic" &&
    !selected.some((d) => d.item.kind === "epic" || underEpic(d))
  ) {
    reasons.push(
      "粒度に epic を指定しているので、epic を少なくとも 1 件選んでください。",
    );
  }

  return reasons;
}

/**
 * 今回の作成で取り残される draft issue の itemId（ADR 0026）。
 *
 * 前回までに作ったもののうち、選ばれている項目のどれからも指されていないもの。
 *
 * **消す判断はしない。** GitHub の draft issue は削除できないので、etoki に
 * できるのは「これは GitHub 側に残ります」と見せるところまで。黙って落とすと、
 * 開発者は自分が何を置き去りにしたのかを確かめられない（中核思想 3）。
 *
 * **新しく作るに倒した項目の更新先も取り残しに戻る。** 選択を外したときと
 * 同じ扱いにする。どちらも「そこへは書かない」という同じ結果になるので、
 * 片方だけ取り残しに出さないと、押す前に見せている数が実際と食い違う。
 */
export function leftBehindItemIds(draft: Draft, previous: SyncItem[]): Set<string> {
  const claimed = new Set<string>();
  for (const d of draft.items) {
    // **この下書きから作ったものは、選択を外していても数えない**（ADR 0052）。
    // 作った直後の item は畳み込みに入ってくるので、数えると自分が今作った
    // ものが「置き去り」として並ぶ。
    if (d.createdItemId) {
      claimed.add(d.createdItemId);
      continue;
    }
    const target = targetItemIdOf(d);
    if (d.selected && target) claimed.add(target);
  }

  return new Set(previous.map((it) => it.itemId).filter((id) => !claimed.has(id)));
}

/** 今回の作成でタイトルが変わる epic。前のタイトルと、書き換えたあとのタイトル。 */
export type RenamedEpic = { from: string; to: string };

/**
 * 今回の作成で、前に作った epic のタイトルを書き換えるもの（#298、ADR 0026）。
 *
 * GitHub の `Parent` は親の epic をタイトルで指す（ADR 0006）。epic のタイトルを
 * 書き換えると、今回送らない子（取り残し）の `Parent` は前のタイトルを指したまま
 * 残り、親を失う。**それを押す前に言うために拾う。** 張り直しはしない（中核思想 3）。
 *
 * **どの子がどの epic に属していたかは結びつけない。** 前回までのものは item ごとに
 * 最新の記録を畳んだもので、`localId` は記録した実行ごとに振り直される。実行を
 * またいで `parentLocalId` を照らすと、別の epic に結びつけうる。言うのは「この
 * epic に属していたものは」までにする。
 *
 * 比べるのは送るときの値（手直しのあと）。送り先は送るときと同じ規則で決める
 * （`targetItemIdOf`）。この下書きから作ったものは、もう送らないので数えない。
 */
export function renamedEpics(draft: Draft, previous: SyncItem[]): RenamedEpic[] {
  const out: RenamedEpic[] = [];
  for (const d of draft.items) {
    // **下書きの種別は見ない。** epic を issue に倒しても、前の epic を書き換える
    // なら、子の Parent が指す前のタイトルは消える。
    if (!d.selected || d.createdItemId) continue;
    const target = targetItemIdOf(d);
    if (!target) continue;
    const before = previous.find((it) => it.itemId === target && it.kind === "epic");
    if (before && before.title !== d.item.title) {
      out.push({ from: before.title, to: d.item.title });
    }
  }
  return out;
}

/** 選んだ項目のうち、新しく作るものと、前に作ったものを書き換えるものの数。 */
export type SelectedActions = { create: number; update: number };

/**
 * 選んだ項目を、新しく作るものと書き換えるものに分けて数える（ADR 0026、#289）。
 *
 * 押す直前の帯に出す（`creationNotice`）。**分け方は送るときと同じ規則にする**
 * （`targetItemIdOf`）。作った ID が先で、新しく作るに倒した項目は新規。別の規則で
 * 数えると、帯に出した数と実際に送るものが食い違う。
 */
export function selectedActions(draft: Draft): SelectedActions {
  const selected = draft.items.filter((d) => d.selected);
  const update = selected.filter((d) => targetItemIdOf(d) !== undefined).length;
  return { create: selected.length - update, update };
}

/** その項目を、この下書きから GitHub へ送ったか（作れた・届いたか分からない）。 */
function isSent(d: DraftItem): boolean {
  return Boolean(d.createdItemId) || Boolean(d.unconfirmed);
}

/**
 * 下書きが、絵解いた答えから手直しされているか（#432）。離れる前と保存の前に
 * 確認を出すかを、これで決める（ADR 0021 の追記）。`original` は絵解いた答えを
 * そのまま下書きにしたもの（`createDraft`）。
 *
 * 数えるのは、まだ送っていない項目のタイトル・本文・種別・親の epic・「更新する /
 * 新しく作る」と、足した項目（#436）。**選択は、この下書きからまだ何も送っていないあいだだけ数える。** 作る
 * ものを選ぶのも手間の一部だが、作ったあとに残る選択は作った残りで、失っても
 * 困らない。**送った項目は数えない。** 手直しは GitHub に届いているか、送った
 * ところまで記録に残っている。
 */
export function draftEdited(draft: Draft, original: Draft): boolean {
  const sentAny = draft.items.some(isSent);
  const before = new Map(original.items.map((d) => [d.item.localId, d]));

  return draft.items.some((d) => {
    if (isSent(d)) return false;
    const o = before.get(d.item.localId);
    // 絵解いた答えに無い項目は、下書きで足したもの（#436）。失えば戻らない。
    if (o === undefined) return true;
    return (
      d.item.title !== o.item.title ||
      d.item.body !== o.item.body ||
      d.item.kind !== o.item.kind ||
      d.item.parentLocalId !== o.item.parentLocalId ||
      d.item.parentItemId !== o.item.parentItemId ||
      d.updatesPrevious !== o.updatesPrevious ||
      (!sentAny && d.selected !== o.selected)
    );
  });
}
