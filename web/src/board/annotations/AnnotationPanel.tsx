import type { AnnotationStatus, DetachedAnnotation, Granularity } from "../../api/types";
import type { AnnotationMeta, SelectableFrame } from "../../excalidraw/annotation";
import {
  OFF_CANVAS_NOTICE,
  STATE_LABEL,
  annotationLabels,
  annotationSummary,
  fieldsNotSetCount,
  fieldsNotSetNotice,
  frameLabel,
} from "./annotationLabel";
import { sortByState } from "./annotationOrder";
import { DetachedSection } from "./DetachedSection";
import type { ResolutionProps, RunsProps } from "./panelShared";
import type { ProjectLink } from "../target/projectLink";

/**
 * カードのボタンの id。詳細を閉じたとき、焦点をここへ戻す（`AnnotationDetail`）。
 */
export function annotationCardButtonId(annotationId: string): string {
  return `annotation-open-${annotationId}`;
}

/** 一覧の見出しの id。開いていた詳細の注釈が消えたとき、焦点をここへ移す。 */
export const ANNOTATION_LIST_HEADING_ID = "annotation-list-heading";

/**
 * キャンバスの frame とのやりとりのうち、右のパネルが持つもの。
 *
 * **ひとまとまりで渡す。** どれも「いまキャンバスで何が選ばれ、どの frame が
 * 在るか」を答えるもので、1 つだけ差し替わることが無い（#146）。粒度・種別の
 * 選択と「キャンバスで見る」は注釈の詳細へ移した（#201）。
 */
type FramesProps = {
  /** 選択中の frame のうち、まだ注釈になっていないもの。 */
  markable: SelectableFrame[];
  /** 選択中の frame のうち、すでに注釈になっているもの。 */
  unmarkable: SelectableFrame[];
  /**
   * キャンバスにいま在る frame の ID。まだ分からなければ null。
   *
   * 状態は保存済みシーンが基準なので、未保存で消したフレームの注釈が一覧に
   * 残る。**分からないうちは無いことにしない。** 空配列と同じ扱いにすると、
   * マウント直後の一瞬だけ全部のカードが「キャンバスにありません」になる。
   */
  canvasIds: string[] | null;
  /** キャンバスで選択中の frame の ID。対応するカードを強調するために使う。 */
  selectedIds: string[];
  /**
   * キャンバスにいま在る注釈の粒度と種別。まだ分からなければ null。
   *
   * カードの要約と、保存していない絵の数に使う（#517）。詳細と同じく、カードも
   * キャンバスの値を出す。
   */
  metas: Record<string, AnnotationMeta> | null;
  /** キャンバスにいま在る注釈の名前。まだ分からなければ null。 */
  names: Record<string, string> | null;
  onMark: (frameId: string, granularity: Granularity) => void;
  onUnmark: (frameId: string) => void;
};

/**
 * **関心ごとに束ねて受け取る**（#146）。束は `BoardPage` が持つ関心の単位でも
 * あるので、そのまま渡せる。
 */
type Props = {
  annotations: AnnotationStatus[];
  /**
   * シーンから消えたのに GitHub 側にものが残っている注釈（#111）。
   *
   * **`annotations` と混ぜて渡さない。** 3 状態も名前も無いので、注釈の
   * カードと同じ形では出せない。
   */
  detached: DetachedAnnotation[];
  /**
   * 保存済みの一覧を一度でも引けたか。引けるまでの `annotations` は「無い」では
   * なく「まだ分からない」ので、保存していない絵を数えない（#546）。
   */
  listed: boolean;
  frames: FramesProps;
  runs: RunsProps;
  /** 届いたか分からない書き込みを確かめた結果で解く口（ADR 0126）。 */
  resolution: ResolutionProps;
  /** まだ作っていない解釈の結果がある注釈の ID（`hasUsableResult`、ADR 0148）。 */
  withResult: ReadonlySet<string>;
  /** 未保存の変更があるとき、状態表示は古い可能性がある。 */
  stale: boolean;
  /** 作成先へのリンク。組めなければ null（ADR 0025）。 */
  projectLink: ProjectLink | null;
  /** 注釈 1 件の詳細（`AnnotationDetail`）を開く。 */
  onOpenDetail: (annotationId: string) => void;
  /** 使い方のダイアログを開く（`UsageGuideDialog`、ADR 0094）。 */
  onOpenGuide: () => void;
};

/**
 * 注釈の一覧（右のパネルの「注釈」タブ）。
 *
 * **このパネルの主題は、注釈ごとの状態を一望すること。** カードには名前・
 * 状態・要約 1 行だけを置き、粒度と種別の選択、GitHub にあるもの、実行の履歴、
 * 解釈と作成は詳細へ移した（#201）。カードに並べていたころは、注釈が 3 つで
 * パネルが埋まり、ほかの注釈の状態が読めなくなった。
 */
export function AnnotationPanel({
  annotations,
  detached,
  listed,
  frames,
  runs,
  resolution,
  withResult,
  stale,
  projectLink,
  onOpenDetail,
  onOpenGuide,
}: Props) {
  // 見出しは 2 つの欄で共有する。同じ注釈が片方は名前、もう片方は番号で
  // 出ると、同じものが 2 つあるように見える。
  const labels = annotationLabels(annotations, frames.names);
  const unsaved = listed ? unsavedCount(annotations, frames.metas) : 0;

  return (
    <aside className="panel">
      {/* 見出しは見た目だけ隠す。右のパネルのタブに同じ名前が出ている（`SidePanel`）。 */}
      <h2 className="visually-hidden">絵解いた</h2>

      <section className="panel-section">
        {/*
          開いていた詳細の注釈が保存で消えたとき、焦点をここへ移す。押せる
          ものではないので Tab の順には入れない。
        */}
        <h3 id={ANNOTATION_LIST_HEADING_ID} tabIndex={-1}>
          絵 {annotations.length} 件
          {stale && <span className="stale"> （未保存の変更あり）</span>}
        </h3>

        {/*
          絵にしたばかりの注釈は、保存するまで一覧に出ない（状態は保存済みシーンが
          基準）。**カードには混ぜない。** 3 状態の無いカードが並ぶと、一覧の意味が
          2 つになる。代わりに数と、並ぶ条件を言う（#517）。0 件のときは「保存済みの
          絵はありません」の代わりに出す。
        */}
        {annotations.length === 0 && unsaved === 0 && (
          <p className="hint">保存済みの絵はありません。</p>
        )}
        {annotations.length > 0 && (
          <ul className="annotation-list">
            {sortByState(annotations).map((a) => {
              const onCanvas =
                frames.canvasIds === null || frames.canvasIds.includes(a.id);
              const selected = frames.selectedIds.includes(a.id);
              const stateId = `annotation-state-${a.id}`;
              const summaryId = `annotation-summary-${a.id}`;
              const unconfirmed = a.unconfirmedItems?.length ?? 0;
              const fieldsNotSet = fieldsNotSetCount(a.items ?? []);

              return (
                <li
                  key={a.id}
                  className={`annotation${selected ? " selected" : ""}`}
                  // キャンバスで選択したフレームがどのカードなのかを、色だけに
                  // 頼らず読み上げにも届く形で示す（ADR 0022）。
                  aria-current={selected ? "true" : undefined}
                >
                  {/*
                    カード全体を押すと詳細を開く。**キャンバスに無い注釈も押せる。**
                    詳細で GitHub にあるものや履歴を読めるようにするため。押せない
                    のは詳細の「キャンバスで見る」のほう（ADR 0022）。

                    **ボタンの中身は名前だけにする。** 状態と要約はボタンの外に
                    置き、説明として結ぶ。カード全体を押せるのは、ボタンがカードを
                    覆う（`annotations.css` の `.annotation-open::after`）ため。
                    中身ごとボタンにして名前を見出しだけに絞ると、見えている文字が
                    名前に含まれず、見えている文字を読み上げて押す音声操作で当たら
                    ない（WCAG 2.5.3、#311）。全部を名前にすると、名前で引く
                    読み上げと E2E の両方で長すぎる。
                  */}
                  <div className="annotation-card">
                    <span className="annotation-open-head">
                      <button
                        type="button"
                        className="annotation-open"
                        id={annotationCardButtonId(a.id)}
                        aria-describedby={`${stateId} ${summaryId}`}
                        onClick={() => onOpenDetail(a.id)}
                      >
                        {labels.get(a.id)}
                      </button>
                      <span id={stateId} className={`badge badge-${a.state}`}>
                        {STATE_LABEL[a.state]}
                      </span>
                    </span>
                    <span id={summaryId} className="annotation-open-summary">
                      {annotationSummary(a, frames.metas?.[a.id])}
                    </span>
                    <span className="annotation-open-chevron" aria-hidden="true">
                      ›
                    </span>
                  </div>

                  {/*
                    **押さなくても見えている必要があるもの**は、ボタンの外に
                    畳まずに出す。中身の一覧と続きの説明は詳細に出す。
                  */}
                  {!onCanvas && <p className="hint">{OFF_CANVAS_NOTICE}</p>}
                  {/*
                    開き直しても残っている結果に、詳細を開かなくても気づけるように
                    する（ADR 0148）。気づかないと、もう一度払って絵解き直す。
                    **状態（3 状態）は変えない。**
                  */}
                  {withResult.has(a.id) && (
                    <p className="hint">絵解いた結果があります。</p>
                  )}
                  {/*
                   **畳まない**（ADR 0056）。開発者が手を打つまで消えない。
                   */}
                  {unconfirmed > 0 && (
                    <p className="hint annotation-warning">
                      {`届いたか分からない書き込みが ${unconfirmed} 件あります。`}
                    </p>
                  )}
                  {/*
                    種別と親を設定できていない項目（ADR 0139）。**次の作成が
                    通っても消えない。** その項目を更新して張り直すまで残る。
                  */}
                  {fieldsNotSet > 0 && (
                    <p className="hint annotation-warning">
                      {fieldsNotSetNotice(fieldsNotSet)}
                    </p>
                  )}
                  {/*
                    前回の実行が途中で失敗したことは、詳細を開かなくても見える
                    ところに出す（ADR 0043）。**状態（3 状態）は変えない。**
                  */}
                  {a.lastRunOutcome === "incomplete" && (
                    <p className="hint">前回の実行は途中で失敗しました。</p>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {unsaved > 0 && <p className="hint">{unsavedNotice(unsaved)}</p>}
      </section>

      <DetachedSection
        annotations={detached}
        runs={runs}
        resolution={resolution}
        projectLink={projectLink}
      />

      {/*
        付け外しの口は一覧の下に置く。いちばん読むのは一覧で、こちらは
        フレームを選んだときにだけ使う。
      */}
      <section className="panel-section">
        <h3>選択中のフレーム</h3>
        {frames.markable.length === 0 && frames.unmarkable.length === 0 ? (
          <>
            <p className="hint">
              フレームツール（F）で囲んでから、そのフレームを選択してください。
            </p>
            {/*
              手順の全体はここでは言い切れないので、使い方へ渡す（ADR 0094）。
              何を選べばよいか分からない人がいちばん最初に目にする文がここ。
            */}
            <button type="button" className="quiet" onClick={onOpenGuide}>
              使い方を見る
            </button>
          </>
        ) : (
          <ul className="plain-list">
            {/*
              どのフレームに対する操作なのかを項目ごとに出す。複数を選んだとき、
              ボタンの文言だけでは項目が区別できない（ADR 0022）。
            */}
            {frames.markable.map((frame) => (
              <li key={frame.id}>
                <button type="button" onClick={() => frames.onMark(frame.id, "")}>
                  {frameLabel(frame.name)}
                  <span className="kind">を絵にする</span>
                </button>
              </li>
            ))}
            {frames.unmarkable.map((frame) => (
              <li key={frame.id}>
                <button type="button" onClick={() => frames.onUnmark(frame.id)}>
                  {labels.get(frame.id) ?? frameLabel(frame.name)}
                  <span className="kind">を絵から外す</span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </aside>
  );
}

/**
 * キャンバスに在って、保存済みの一覧にまだ無い注釈の数（#517）。キャンバスを
 * まだ読めていなければ 0。一覧を引けているかは呼ぶ側が見る（`listed`）。
 */
function unsavedCount(
  annotations: AnnotationStatus[],
  metas: Record<string, AnnotationMeta> | null,
): number {
  if (metas === null) return 0;
  const listed = new Set(annotations.map((a) => a.id));
  return Object.keys(metas).filter((id) => !listed.has(id)).length;
}

/** 保存していない絵があることの知らせ。並ぶ条件（保存）まで言う。 */
function unsavedNotice(count: number): string {
  return `保存していない絵が ${count} 件あります。保存するとここに並びます。`;
}
