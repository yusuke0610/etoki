import type {
  Granularity,
  Interpretation,
  InterpretationContext,
  ProjectAccess,
  SyncItem,
  SyncState,
} from "../../api/types";
import { ErrorNotice } from "../../app/ErrorNotice";
import { GRANULARITY_LABEL, ITEM_KIND_LABEL } from "./annotationLabel";
import { contextSummary } from "./interpretationContext";
import { CreationResult } from "./CreationSection";
import { DraftEditor } from "./DraftEditor";
import {
  interpretationOrderLabel,
  selectedInterpretation,
  type InterpretationRun,
  type InterpretationState,
} from "./interpretationHistory";
import { DetailBand, type InterpretControl } from "./DetailBand";
import type { CreationState } from "./panelShared";
import type { ProjectLink } from "../target/projectLink";

type InterpretationSectionProps = {
  /** 説明文の id を注釈ごとに分けるために持つ。一覧に複数並ぶため。 */
  annotationId: string;
  /** 注釈の粒度。作成前に手直しできる範囲がこれで変わる。 */
  granularity: Granularity;
  /** 注釈の 3 状態。解釈を引く前の本文をこれで分ける（#290）。 */
  syncState: SyncState;
  state?: InterpretationState;
  creation?: CreationState;
  /** 保存中は下書きの編集も止める。 */
  saving: boolean;
  /** いま作成を始められない理由。押せるなら null（表は `exclusion.ts`）。 */
  creationBlocked: string | null;
  projectAccess: ProjectAccess;
  /** GitHub が未設定なら理由。使えるなら null（ADR 0030）。 */
  creationUnavailable: string | null;
  /** この注釈が GitHub に在らしめているもの（ADR 0026）。 */
  previous: SyncItem[];
  /**
   * `previous` に畳み込んだ最後の run の時刻（`AnnotationStatus.lastSyncedAt`）。
   * 未実行なら undefined。
   */
  previousSyncedAt?: string;
  /** 作成したものを確かめにいく先。組めなければ null（ADR 0025）。 */
  projectLink: ProjectLink | null;
  /** 作る先の見出し（`acme/web › #1 ロードマップ`）。帯の文に出す。 */
  targetLabel: string | null;
  /**
   * 未保存の変更があるか。**押せない理由には使わない。** 「絵解く」は未保存なら
   * 保存してから読む（`BoardPage`、#247）。ここでは、そうなることを案内するために使う。
   */
  stale: boolean;
  /** LLM が未設定なら理由。使えるなら null（ADR 0030）。 */
  interpretationUnavailable: string | null;
  /** いまのボードの背景（ADR 0093）。次に絵解くときに添えるもの。 */
  premise: string;
  /** ほかの囲みの解釈が走っているか。自分自身のぶんは含めない。 */
  interpretationBusyElsewhere: boolean;
  onInterpret: () => void;
  onSelectInterpretation: (runId: number) => void;
  /** 走っている解釈を取り消す（#330）。 */
  onCancelInterpretation: () => void;
  onCreate: (interpretationId: number, interpretation: Interpretation) => void;
  /** 下書きを手直ししたかを知らせる（#432）。 */
  onDraftEdited: (annotationId: string, edited: boolean) => void;
};

/**
/**
 * ほかの囲みの解釈が走っているあいだ「解釈する」を押せない理由。解釈は 1 人に
 * つき同時に 1 件までで（ADR 0044）、押すと 429 で断られる。断られてから知らせる
 * より、押す前に言う。
 */
const BUSY_ELSEWHERE_REASON = "ほかの囲みを絵解き中です。終わってから押せます。";

/**
 * 作成済みと変更ありで共通の、押したときに起きること（ADR 0026）。押しただけでは
 * 作らないことまで言う。言わないと「もう一度作ると重複する」と考えて止まる（#290）。
 */
const REINTERPRET_HINT =
  "「絵解く」を押すと読み直して、前回作ったものの更新を候補にした下書きを出します。" +
  "押しただけでは何も作りません。更新するか新しく作るかは、作る前に項目ごとに選べます。";

/**
 * 作成済みのまま描き直したときに、状態が動かないものの案内（#301）。
 *
 * `content_hash` が見るのは囲みの中の文字・人がつないだ矢印のつなぎ方・粒度・種別
 * だけで、図形・つないでいない矢印・貼った画像・座標は見ない（`internal/domain/hash.go`、
 * 仕様として固定してある）。囲みの名前も外してある（#321）。囲みの外にあるボードの
 * 背景も入らない（ADR 0093）。**文字は文面と要素の ID の組で見る**ので、同じ文面でも
 * 消して作り直すと動く。**どの文字が囲みの中かは座標ではなく所属（`frameId`）で
 * 決まる**ので、囲みの中で動かすだけなら動かず、囲みに出し入れすると動く。
 * 「置き場所」を囲みの中に限って言うのはそのため。動く側に書いておかないと、
 * そうして付いた「変更あり」の理由が読めない。一方で解釈は囲みの画像も読む（ADR 0018）ので、
 * 図形を描き直すと LLM が読むものは変わる。**状態が動かないことを言わないと、
 * 「作成済み」のままなのを、読み直す必要が無い印と読む。**
 *
 * **矢印は、人が図形につないだものだけが動く側に入る**（ADR 0129）。つなぎ先と
 * 矢じりの有無を見て、どちらの端もつながっていない矢印は見ない。「矢印」とだけ
 * 書くと、どちらに入るのかが読めない。
 *
 * ハッシュに画像を入れる案は採らない（ADR 0047 の追記）。言うのは状態が
 * 動かないことまでで、読み直すかは開発者が決める（中核思想 3）。
 *
 * **解釈の前の本文には混ぜず、作成済みのあいだは結果の有無によらず出す。** 作った
 * 直後は解釈を持ったまま状態が作成済みに変わり、作成済みの絵を読み直しても結果が
 * 並ぶ。前の本文に混ぜると、そのどちらでも消える。**走っているあいだと、失敗を
 * 出しているあいだは出さない**（前の本文と同じ）。読むべきなのはそちらの表示。
 * 解釈をまだ引いていない（`state` が無い）ときは出す。開いただけの作成済みの絵が、
 * この案内のいちばんの出番。
 *
 * **`content_hash` の入力を変えたら、この文も同じコミットで直す。** 動く変更と
 * 動かない変更の両方を言っているので、片方だけ古くなる。
 */
const SHAPE_ONLY_NOTE =
  "図形やつないでいない矢印、貼った画像、囲みの中での置き場所、絵の名前、ボードの背景だけを直しても" +
  "「作成済み」のままです（「変更あり」になるのは、絵の中の文字・矢印のつなぎ方・粒度・種別を変えたとき。文字を" +
  "囲みに出し入れしたときや、同じ文面でも消して作り直したときも含みます）。";

/**
 * 解釈を引く前の本文。注釈の 3 状態で分ける。
 *
 * **作成した解釈は、開き直すと戻らない**（ADR 0148）ので、作成済みでも変更ありでも
 * この文になる。状態で分けないと、作成済みなのに「まだ」と言い、変更ありの次の
 * 一手が画面に無い（#290）。状態を見せても、そこから何を選べるかが無いと選ばせた
 * ことにならない（中核思想 3）。
 *
 * 変更ありは「中身が変わった」とは言わない。前回の記録と一致しないという印で、
 * 種別を足した移行のように、中身が同じでも付く（ADR 0047）。
 */
function beforeInterpretationHint(syncState: SyncState): string {
  switch (syncState) {
    case "uncreated":
      return "まだ絵解きしていません。「絵解く」を押すと、この絵を読んで、作るものの下書きを出します。";
    case "created":
      return (
        "この絵から作ったものが GitHub にあります。作成に使った絵解きの結果は、" +
        "開き直したり、絵を変えて保存したりすると、ここには出なくなります。" +
        REINTERPRET_HINT
      );
    case "changed":
      return (
        "「変更あり」は、前回作ったときの記録といまの絵が一致しないという印で、" +
        "中身を書き換えていなくても付くことがあります。" +
        REINTERPRET_HINT
      );
  }
}

/**
 * 解釈の結果と、下端の帯（`DetailBand`）。注釈の詳細（`AnnotationDetail`）の
 * 本文に出す。
 *
 * 解釈を 1 件選んでいれば、帯は下書きの手直し（`DraftEditor`）が描く。作成の
 * 口は下書きを持つ側にしか組めないため。まだ選べるものが無いうちは、ここで
 * 「解釈する」だけの帯を描く（**解釈するまで作成のボタンは出さない**）。
 */
export function InterpretationSection({
  annotationId,
  granularity,
  syncState,
  state,
  creation,
  saving,
  creationBlocked,
  projectAccess,
  creationUnavailable,
  previous,
  previousSyncedAt,
  projectLink,
  targetLabel,
  stale,
  interpretationUnavailable,
  premise,
  interpretationBusyElsewhere,
  onInterpret,
  onSelectInterpretation,
  onCancelInterpretation,
  onCreate,
  onDraftEdited,
}: InterpretationSectionProps) {
  const running = state?.running ?? false;
  const runs = state?.runs ?? [];
  // いま見ている解釈。1 件も返っていなければ undefined。
  const selected = selectedInterpretation(state);

  const interpret: InterpretControl = {
    annotationId,
    label: runs.length > 0 || state?.failure !== undefined ? "絵解き直す" : "絵解く",
    // 保存しているあいだも「絵解き中」に数える。押した操作の中で保存するので
    // （`BoardPage`）、保存が終わるまでの待ちも絵解きの一部。
    running: running || saving,
    // 押せない理由は設定の不足と、ほかの囲みの解釈が走っていること。**未保存では
    // 止めない。** 保存してから読むので、テキスト（保存済みシーン）と画像（画面）は
    // 揃う（ADR 0018）。設定の不足が先: 待っても設定は変わらない（ADR 0030）。
    blocked:
      interpretationUnavailable ??
      (interpretationBusyElsewhere ? BUSY_ELSEWHERE_REASON : null),
    onInterpret,
    // 取り消せるのは、走っているジョブが分かってから（`InterpretationState.jobId`）。
    // 保存の待ちや、始める途中では出さない。
    onCancel: running && state?.jobId !== undefined ? onCancelInterpretation : undefined,
    cancelling: state?.cancelling ?? false,
  };

  return (
    <div className="interpretation-result-area">
      {running && <p className="hint">絵解きしています…</p>}

      {/*
        作成と更新の結果はいちばん上（#513）。取り消せない操作の直後に読むのは
        これで、下の案内と下書きは次に何をするかの材料。**選んでいる解釈にはよらず
        出す。** 結果は注釈ごとに 1 つで、解釈を選び直しても起きたことは変わらない。
      */}
      <CreationResult state={creation} projectLink={projectLink} />

      {/*
        解釈の前でも詳細は開ける（粒度と種別を選ぶ場所がここなので）。何を押すと
        何が起きるかを出す。保存で絵が変われば解釈は捨てる（前提のシーンが
        変わる、ADR 0123）ので、開いたまま保存したときも同じ文に戻る。
      */}
      {!running && runs.length === 0 && !state?.failure && (
        <p className="hint">{beforeInterpretationHint(syncState)}</p>
      )}
      {/*
        **押す前に見せるのは背景だけ**（ADR 0093）。背景は開いた時点で手元にある。
        別の絵から作ったものまで見せるには、どれを渡すかの規則を画面でも持つことに
        なるので、そちらは結果に添えて見せる（下の `AddedContext`）。**空なら何も
        出さない。** 書くかどうかは人が決め、催促しない（中核思想 1）。
      */}
      {!running && runs.length === 0 && premise !== "" && (
        <details className="premise-preview">
          <summary>ボードの背景も添えて読みます</summary>
          <p className="premise-text">{premise}</p>
        </details>
      )}
      {!running && !state?.failure && syncState === "created" && (
        <p className="hint">{SHAPE_ONLY_NOTE}</p>
      )}
      {/*
        未保存のあいだだけ、保存が入ることを言う。**保存は入力が変わった絵の引いた
        解釈と作成の状態を捨てる**（ADR 0123）ので、この注釈の前の結果も、変えた
        ほかの注釈の結果も消える。黙って保存すると、結果が消えた理由が読めない。
        「いまの絵と違うかもしれない」と出した結果（`mayDiffer`）は、変えていない絵でも
        たいてい画像が一致せずに捨てる（`sameBasis`）ので、それも言う。
      */}
      {stale && !running && (
        <p className="hint">
          未保存の変更があります。「{interpret.label}」を押すと保存してから読みます。
          保存すると、ほかの絵も含めて、変えた絵のこれまでの絵解きの結果を捨てます。
          変えていない絵の結果は残ります。
          ただし、「いまの絵と違うかもしれません」と出ている結果は、保存した絵と一致しなければ捨てます。
        </p>
      )}

      {/*
        失敗しても過去の結果は消さない。引き直しに失敗しただけで前の結果まで
        消えると、やり直せば済むはずの失敗が取り返しのつかないものになる。
      */}
      {state?.failure && <ErrorNotice failure={state.failure} />}

      {/*
        2 件以上あるときだけ出す。1 件しか無いのに選択肢を並べると、選ぶ
        余地があるように見えて読むものが増える。
      */}
      {runs.length > 1 && (
        <InterpretationHistory
          annotationId={annotationId}
          runs={runs}
          selectedId={selected?.id ?? null}
          onSelect={onSelectInterpretation}
        />
      )}

      {/*
        画像が一致しなかっただけでは、絵が変わったとは言い切れない（画面の倍率が
        違う端末で開いたときなど）。捨てずに見せ、読み直すかは選ばせる（中核思想 3）。
      */}
      {selected?.mayDiffer && (
        <p className="hint">
          この結果は、開き直す前に絵解いたものです。読んだときの絵が、いまの絵と違うかもしれません。
          絵解き直すかどうかは選べます。
        </p>
      )}

      {selected && <AddedContext context={selected.result.context} premise={premise} />}

      {selected === undefined ? (
        <DetailBand interpret={interpret} />
      ) : selected.result.items.length === 0 ? (
        <NothingToCreate summary={selected.result.summary} interpret={interpret} />
      ) : (
        <DraftEditor
          // 選び直したら手直しは引き継がない。別の解釈に対する編集が
          // 混ざると、何を作るのかが読めなくなる（解釈し直したときと同じ）。
          key={selected.id}
          annotationId={annotationId}
          granularity={granularity}
          result={selected.result}
          created={selected.created ?? []}
          creation={creation}
          saving={saving}
          creationBlocked={creationBlocked}
          projectAccess={projectAccess}
          creationUnavailable={creationUnavailable}
          previous={previous}
          previousSyncedAt={previousSyncedAt}
          projectLink={projectLink}
          targetLabel={targetLabel}
          interpret={interpret}
          onCreate={(interpretation) => onCreate(selected.id, interpretation)}
          onEditedChange={onDraftEdited}
        />
      )}
    </div>
  );
}

/** 「作るものは無い」という答えのときに、作成の口の代わりに出す文。 */
const NOTHING_TO_CREATE =
  "この絵から作るものは無い、と読みました。描き足したり囲み直したりしてから、絵解き直せます。";

/**
 * 「作るものは無い」という答え（items が空、ADR 0103）。
 *
 * **作成の口は出さない。** 下書きの画面に回すと「作るものが 1 件も選ばれて
 * いません」と押せない理由が出て、選べば作れるように読める。代わりに、そう読んだ
 * ことを言う（理由を出す約束は、出さないボタンにも掛かる）。なぜそう読んだかは
 * summary にある。帯の「絵解き直す」は残す。
 */
function NothingToCreate({
  summary,
  interpret,
}: {
  summary: string;
  interpret: InterpretControl;
}) {
  return (
    <>
      <div className="interpretation-result">
        <p className="summary">{summary}</p>
        <p className="hint">{NOTHING_TO_CREATE}</p>
      </div>
      <DetailBand interpret={interpret} />
    </>
  );
}

/**
 * 引いた解釈を並べて、どれを見るか選ばせる。
 *
 * **DB には置かない。** 解釈は GitHub にも DB にも何も作らない。開き直したときは、
 * サーバーのメモリに残っているジョブから戻す（ADR 0148）。保存で絵が変わると前提の
 * シーンが変わるので、そこで捨てる（`BoardPage` の `discardAfterSave`、ADR 0123）。
 *
 * 実行時刻と粒度を添えるのは、見比べる材料がその 2 つだから。同じ粒度で
 * 引き直したのか、指定を変えて引いたのかが読めないと、選ぶ理由が無い。
 */
function InterpretationHistory({
  annotationId,
  runs,
  selectedId,
  onSelect,
}: {
  annotationId: string;
  /** 新しい順。 */
  runs: InterpretationRun[];
  selectedId: number | null;
  onSelect: (runId: number) => void;
}) {
  // 一覧に複数の注釈が並ぶので、id は注釈ごとに分ける。
  const selectId = `interpretation-history-${annotationId}`;

  return (
    <div className="interpretation-history">
      <label htmlFor={selectId}>絵解きの結果</label>
      <select
        id={selectId}
        value={selectedId ?? ""}
        onChange={(e) => onSelect(Number(e.target.value))}
      >
        {runs.map((run, i) => (
          <option key={run.id} value={run.id}>
            {`${interpretationOrderLabel(i)}・${formatRunTime(run.at)}・粒度 ${
              GRANULARITY_LABEL[run.granularity]
            }`}
          </option>
        ))}
      </select>
    </div>
  );
}

/**
 * 解釈に、囲みの外から添えたもの（ADR 0093）。選んでいる結果に添える。
 *
 * **黙って材料を足さない。** 結果だけを見せると、出力がなぜそうなったかを読めない
 * （中核思想 3）。中身は長くなりうるので畳み、見出しで「何を何件」を言う
 * （`contextSummary`）。
 *
 * **いまの背景と違えば、畳まずに言う。** 背景を書き換えても引いた解釈は捨てない
 * （ADR 0093）ので、古い背景で読んだ結果が残る。見分ける手掛かりがここしか無い。
 * 比べるのは本文そのもので、どちらもサーバーが整えた形なのでそのまま比べてよい。
 */
function AddedContext({
  context,
  premise,
}: {
  context: InterpretationContext;
  /** いまのボードの背景。 */
  premise: string;
}) {
  const summary = contextSummary(context);
  const differs = context.premise !== premise;
  if (summary === null && !differs) return null;

  return (
    <div className="interpretation-context">
      {differs && (
        <p className="hint">
          {context.premise === ""
            ? "この結果は、ボードの背景を書く前に読んだものです。"
            : "この結果は、いまとは違うボードの背景で読んだものです。"}
          いまの背景で読み直すかどうかは選べます。
        </p>
      )}
      {summary !== null && (
        <details>
          <summary>{summary}</summary>
          {context.premise !== "" && (
            <>
              <h3>ボードの背景</h3>
              <p className="premise-text">{context.premise}</p>
            </>
          )}
          {context.otherItems.length > 0 && (
            <>
              <h3>同じボードの別の絵から作ったもの</h3>
              {/*
                種別とタイトルだけ。**更新先の候補ではない**（ref を振っていない、
                ADR 0093）ので、作るものの一覧とは形を変えて並べる。
              */}
              <ul className="plain-list">
                {context.otherItems.map((item, i) => (
                  <li key={i}>
                    <span className="badge">{ITEM_KIND_LABEL[item.kind]}</span>{" "}
                    <span>{item.title}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </details>
      )}
    </div>
  );
}

/**
 * 解釈を引いた時刻。
 *
 * 日付は出さない。解釈は画面のメモリにだけ持つので、画面に並ぶのは同じ
 * セッションのものだけになる。
 */
function formatRunTime(at: string): string {
  return new Date(at).toLocaleTimeString("ja-JP");
}
