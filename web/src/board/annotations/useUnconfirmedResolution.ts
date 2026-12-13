import { useCallback, useMemo, useState } from "react";

import { ApiError, boardsApi } from "../../api/boards";
import { describeFailure } from "../../api/errorMessage";
import type { UnconfirmedResolution } from "../../api/types";
import { useReentryGuard } from "../exclusion";
import type { ResolutionState } from "./panelShared";

export type UnconfirmedResolutions = {
  /** 記録の ID（`SyncItem.recordId`）をキーにした進み具合。押していない行は無い。 */
  states: Record<number, ResolutionState>;
  /** 届いたか分からない書き込み 1 件に、GitHub を見て確かめた結果を書く。 */
  resolve: (
    annotationId: string,
    recordId: number,
    resolution: UnconfirmedResolution,
    itemUrl?: string,
  ) => Promise<void>;
};

/**
 * 届いたか分からない書き込みを、開発者が確かめた結果で解く（ADR 0126）。
 *
 * **GitHub には何も書かない。** 書くのは etoki の記録だけで、取り消しの口は無い。
 * 押す前に何が起きるかを見せるのは `UnconfirmedItems` の仕事。
 */
export function useUnconfirmedResolution(
  boardId: string,
  refreshAnnotations: () => Promise<unknown>,
  /**
   * 引いてある実行の履歴を捨てる（`useRunHistories`）。記録を解くと
   * 「何件が確定したか」が変わるので、引いたままの履歴は古くなる。
   */
  discardRuns: (annotationId: string) => void,
): UnconfirmedResolutions {
  const [states, setStates] = useState<Record<number, ResolutionState>>({});
  // 同じ行の二重押しを弾く。2 回目はサーバーが 404 で断るが、押した人には
  // 1 回目が通ったのに失敗と出る（`.claude/rules/async-ui.md`）。
  const guard = useReentryGuard();

  const resolve = useCallback(
    async (
      annotationId: string,
      recordId: number,
      resolution: UnconfirmedResolution,
      itemUrl?: string,
    ) => {
      const key = String(recordId);
      if (!guard.enter(key)) return;

      setStates((prev) => ({ ...prev, [recordId]: { status: "pending" } }));
      try {
        await boardsApi.resolveUnconfirmed(boardId, annotationId, recordId, {
          resolution,
          ...(itemUrl === undefined ? {} : { itemUrl }),
        });
      } catch (e) {
        // 注釈の詳細に残す。どの行で断られたかが情報の一部なので、画面全体の
        // 通知には流さない（作成の失敗と同じ扱い、ADR 0058）。
        setStates((prev) => ({
          ...prev,
          [recordId]: {
            status: "error",
            failure: describeFailure("記録できませんでした", e),
          },
        }));
        // **応答を失ったか 404 なら、一覧を取り直す。** 記録は届いていたかも
        // しれず、404 は行がもう解けていることを言う。どちらも手元の一覧のまま
        // では押し直しても 404 が続く。取り直して行が残っていれば、押し直せる。
        // 入力の拒否（422 など）は記録を変えていないので取り直さない。
        if (!(e instanceof ApiError) || e.status === 404) {
          discardRuns(annotationId);
          // 取り直しの失敗は `useAnnotationStates` が通知する。
          await refreshAnnotations().catch(() => undefined);
        }
        guard.leave(key);
        return;
      }
      // **記録できたら、取り直しが失敗しても手元からは外す。** 外さないと一覧は
      // 前の値のまま残り、押すと 404 になる行が並ぶ（`.claude/rules/async-ui.md`）。
      // 外すのは取り直しが終わってから。先に外すと、取り直すあいだ在ったものが
      // 「GitHub にある」にも出ない隙間ができる。
      // 取り直しの失敗は `useAnnotationStates` が通知する。
      discardRuns(annotationId);
      try {
        await refreshAnnotations();
      } finally {
        setStates((prev) => ({ ...prev, [recordId]: { status: "done" } }));
        guard.leave(key);
      }
    },
    [boardId, guard, refreshAnnotations, discardRuns],
  );

  return useMemo(() => ({ states, resolve }), [states, resolve]);
}
