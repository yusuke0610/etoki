import { type Failure } from "../../api/errorMessage";
import type {
  CreatedRun,
  CreationProgress,
  EditedDraftIssue,
  SyncRun,
  UnavailableDraftIssue,
  UnconfirmedResolution,
} from "../../api/types";

/**
 * 注釈パネルの複数のファイルが同じ値を指す必要があるもの（#146）。
 *
 * **ここに置くのは、分けたファイルどうしで揃っていないと壊れるものだけ。**
 * `CreationState` / `RunHistoryState` は `BoardPage` が作って渡す状態。
 */

/** 注釈 1 つぶんの作成の進み具合。 */
export type CreationState =
  | {
      status: "running";
      /** いま何件めまで書いたか（ADR 0150）。読めるまでは無い。 */
      progress?: CreationProgress;
    }
  | { status: "done"; run: CreatedRun }
  | {
      status: "error";
      failure: Failure;
      /**
       * GitHub で直されていると止まった項目のいまの内容（ADR 0125）。それ以外の
       * 失敗では undefined。下書きがこれを項目に載せ、差分と上書きの選択を出す。
       */
      editedOnGitHub?: EditedDraftIssue[];
      /**
       * GitHub で issue に変換されたか消されていた更新先（#434、ADR 0125）。
       * それ以外の失敗では undefined。下書きがこれを項目に載せ、選択を外すか
       * 新しく作るかを選ばせる。直された項目と同じ 409 に一緒に載りうる。
       */
      unavailable?: UnavailableDraftIssue[];
    };

/**
 * 注釈 1 つぶんの実行履歴の読み込み具合。
 *
 * 未実行（キーが無い）と「引いたが 0 件」は別物。前者はまだ押していない、
 * 後者は「一度も作っていない」ことが分かっている状態。
 */
export type RunHistoryState =
  | { status: "loading" }
  | { status: "done"; runs: SyncRun[] }
  | { status: "error"; failure: Failure };

/**
 * 届いたか分からない書き込み 1 件を、確かめた結果で解く進み具合（ADR 0126）。
 *
 * `done` は記録できた行。取り直した一覧からは消えるが、取り直しが失敗しても
 * 手元から外すために残す。
 */
export type ResolutionState =
  { status: "pending" } | { status: "done" } | { status: "error"; failure: Failure };

/** 届いたか分からない書き込みを確かめた結果で解く口（ADR 0126）。 */
export type ResolutionProps = {
  /** 記録の ID（`SyncItem.recordId`）をキーにした進み具合。 */
  states: Record<number, ResolutionState>;
  onResolve: (
    annotationId: string,
    recordId: number,
    resolution: UnconfirmedResolution,
    itemUrl?: string,
  ) => void;
};

/** 実行の履歴（ADR 0007）。 */
export type RunsProps = {
  /**
   * 注釈 ID をキーにした実行履歴。**まだ押していない注釈は入っていない。**
   *
   * 開いただけで全注釈ぶん引かない（中核思想 3）。
   */
  states: Record<string, RunHistoryState>;
  onLoad: (annotationId: string) => void;
};
