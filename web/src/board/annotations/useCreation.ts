import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, boardsApi } from "../../api/boards";
import {
  describeCreationFailure,
  isCreationOutcomeUnknown,
} from "../../api/errorMessage";
import type { AnnotationStatus, CreatedRun, Interpretation } from "../../api/types";
import type { Exclusion } from "../exclusion";
import { createGenerations } from "../generation";
import { watchCreationProgress } from "./creationProgress";
import type { CreationState } from "./panelShared";

type Options = {
  boardId: string;
  /** 保存・取り込みとの排他（`exclusion.ts`）。**BoardPage に 1 つ。** */
  exclusive: Exclusion;
  /** 作ったものを解釈に結びつける（`useInterpretations`、ADR 0052）。 */
  recordCreated: (
    annotationId: string,
    interpretationId: number,
    created: CreatedRun,
  ) => void;
  /** 引いてある実行の履歴を捨てる（`useRunHistories`）。 */
  discardRuns: (annotationId: string) => void;
  /**
   * 注釈の状態を取り直す。失敗は自分で出し、`null` を返す。
   *
   * 返す一覧を読むのは、作られたか分からない失敗のあとだけ。取り直した一覧で
   * この注釈に run があれば、作成先の固定を伝える。
   */
  refreshAnnotations: () => Promise<AnnotationStatus[] | null>;
  /**
   * 作成の応答が届いた、つまりサーバーがこのボードに run を記録したことを伝える
   * （#514）。作成先の固定は run の有無で決まる（ADR 0014）ので、受け取った側は
   * 開き直さずに固定を立てられる。
   *
   * **ボードの ID を渡す。** 応答を待つあいだにボードを移れるので、受け取った側が
   * 開いているボードと照合する（`.claude/rules/async-ui.md`）。
   */
  onRunRecorded: (boardId: string) => void;
};

export type Creation = {
  /** 注釈 ID をキーにした、作成の結果。 */
  states: Record<string, CreationState>;
  create: (
    annotationId: string,
    interpretationId: number,
    interpretation: Interpretation,
  ) => Promise<void>;
  /**
   * `kept` に無い注釈の作成の結果と、走っている作成の応答を捨てる。
   *
   * 呼ぶのは保存だけで、`kept` は解釈を何も捨てなかった注釈（ADR 0123）。作成の
   * 結果はそれを作った解釈と一緒に読むので、解釈を捨てた注釈では残さない。
   * **何を捨てるかの一覧は `BoardPage` の 1 箇所にある**（#146）。
   * 捨てるのは画面の結果だけで、GitHub への作成は止まらない（止められない）。
   */
  keepOnly: (kept: ReadonlySet<string>) => void;
};

/** 解釈結果から draft issue を作る（#146 で `BoardPage` から切り出し）。 */
export function useCreation({
  boardId,
  exclusive,
  recordCreated,
  discardRuns,
  refreshAnnotations,
  onRunRecorded,
}: Options): Creation {
  const [states, setStates] = useState<Record<string, CreationState>>({});
  // 作成は解釈とは別の世代で管理する。共有すると、片方の実行がもう片方の
  // 応答まで無効にしてしまう。
  const [generations] = useState(createGenerations);
  // 件数を見に行くのをやめる関数。走っている作成が無ければ null。**1 つで足りる**
  // （作成は並走しない、`exclusion.ts`）。
  const stopWatching = useRef<(() => void) | null>(null);

  // 画面を離れたら見に行くのをやめる。見せる相手がいない。**作成は取り消さない。**
  // 応答は離れたあとも受け取る（`onRunRecorded`）。
  useEffect(() => () => stopWatching.current?.(), []);

  /**
   * 解釈結果から draft issue を作る。
   *
   * 作成後は状態が created に変わるので、注釈の状態を取り直す。
   */
  const create = useCallback(
    async (
      annotationId: string,
      interpretationId: number,
      interpretation: Interpretation,
    ) => {
      // disabled は表示の約束。保存や取り込みの最中、または別の注釈を作成中に
      // 直接呼ばれても、取り消せない GitHub への作成を並走させない
      // （表は `exclusion.ts`）。
      await exclusive.run("creating", async () => {
        const generation = generations.start(annotationId);
        setStates((prev) => ({ ...prev, [annotationId]: { status: "running" } }));
        // 待っているあいだだけ件数を見に行く（ADR 0150）。**見るのをやめても作成は
        // 止まらない。** 結果は下の応答が持つ。
        const stop = watchCreationProgress(boardId, annotationId, (progress) => {
          setStates((prev) =>
            prev[annotationId]?.status === "running"
              ? { ...prev, [annotationId]: { status: "running", progress } }
              : prev,
          );
        });
        stopWatching.current = stop;

        try {
          const run = await boardsApi
            .createItems(boardId, annotationId, interpretation)
            .finally(stop);
          // **応答が届いたら run は記録されている。** 作成の口が 201 で返すのは
          // run を記録したときだけで、途中で失敗しても作れたぶんは記録してから
          // 返す（ADR 0009）。失敗の応答（catch に落ちるもの）は記録していない。
          // 応答そのものが届かなかったときは記録したか分からないので、立てずに
          // おく。選び直しを押せば、サーバーが固定済みかどうかを 409 で答える。
          //
          // **世代を見る前に伝える。** 世代が答えるのは「どの解釈に対する結果か」
          // で、run が残ったことはボードについての事実。保存を挟んで結果を捨てても、
          // GitHub に作ったものと記録は残っている。
          onRunRecorded(boardId);
          // 保存が挟まっていたら、この結果は保存前の解釈に対するもの。表示すると
          // いまの内容に対して作られたと誤読される。
          if (!generations.isCurrent(annotationId, generation)) return;
          // 作ったものを解釈に結びつける。下書きはこれを見て、作れた項目を
          // 同じ下書きから新規に作らせない（ADR 0052）。応答を受けた時点で
          // 入れる。実行中は下書きが止まっているので、ここで外れても押せない。
          recordCreated(annotationId, interpretationId, run);
          // 履歴は 1 件増えたので、引いてあるものは捨てる（`useRunHistories`）。
          discardRuns(annotationId);
          await refreshAnnotations();
          // **状態を取り直してから done にする。** 先に done にすると、作ったばかりの
          // item が畳み込みに入る前の隙間で、保存や押し直しと競合する
          // （.claude/rules/async-ui.md）。取り直しの失敗は refreshAnnotations が
          // 自分で出すので、ここでは待つだけ。
          if (!generations.isCurrent(annotationId, generation)) return;
          setStates((prev) => ({
            ...prev,
            [annotationId]: { status: "done", run },
          }));
        } catch (e) {
          // **作られているかもしれない失敗では、状態を取り直す**（ADR 0122）。
          // 応答が届かなかった作成（プロキシの時間切れを含む。分類は
          // `isCreationOutcomeUnknown`）は、サーバーが記録しているかもしれない。
          // 解釈のあとに作成が記録されていた（`creation_conflict`）なら、記録は
          // 確かにある。どちらも取り直せば、作られていたらカードが作成済みになり、
          // 「GitHub にある」から確かめられる。取り直しの失敗は自分で出す。
          //
          // **取り直してから失敗にする。** 成功のときと同じで、先に失敗にすると、
          // 作成済みが畳み込みに入る前の隙間で押し直しと競合する。
          const conflict = e instanceof ApiError && e.code === "creation_conflict";
          // 409 はこの注釈に run があるという答えなので、作成先も固定されている
          // （ADR 0014）。成功と同じく世代を見る前に伝える。
          if (conflict) onRunRecorded(boardId);
          if (conflict || isCreationOutcomeUnknown(e)) {
            discardRuns(annotationId);
            const listed = await refreshAnnotations();
            // 取り直した一覧でこの注釈に run があれば、記録は確かにある。固定を
            // 伝えないと、カードは作成済みなのに「作成先を変更」が押せたまま残り、
            // 押した先で 409 になる。取り直しに失敗した（null）か run が無いなら、
            // 記録したかは分からないままなので立てない。
            if (
              !conflict &&
              listed?.some((a) => a.id === annotationId && a.lastSyncedAt !== undefined)
            ) {
              onRunRecorded(boardId);
            }
          }
          if (!generations.isCurrent(annotationId, generation)) return;
          // GitHub で直されていたか、draft issue でなくなっていた（ADR 0125、
          // #434）。何も書いていないので、下書きに載せて選び直させる。**2 つの
          // リストはどちらの code でも読む。** 1 回の 409 に両方が載りうるので、
          // code で片方だけ読むと、もう片方の項目は押し直すまで出てこない。
          const changed =
            e instanceof ApiError &&
            (e.code === "edited_on_github" || e.code === "draft_unavailable")
              ? e
              : undefined;
          setStates((prev) => ({
            ...prev,
            [annotationId]: {
              status: "error",
              failure: describeCreationFailure(e),
              editedOnGitHub: changed?.editedItems,
              unavailable: changed?.unavailableItems,
            },
          }));
        }
      });
    },
    [
      boardId,
      discardRuns,
      exclusive,
      generations,
      onRunRecorded,
      recordCreated,
      refreshAnnotations,
    ],
  );

  const keepOnly = useCallback(
    (kept: ReadonlySet<string>) => {
      setStates((prev) => {
        const next: Record<string, CreationState> = {};
        for (const [id, state] of Object.entries(prev)) {
          // **失敗の知らせは残さない**（`CLAUDE.md`）。保存の前の作成の失敗で、
          // いまの絵についての知らせかどうかが分からない（解釈の失敗と同じ扱い）。
          if (kept.has(id) && state.status !== "error") next[id] = state;
        }
        return next;
      });
      // 走っている作成の応答も、残さない注釈のぶんは受け取らない。**作成と保存は
      // 排他**なので、ふつうはここで走っているものは無い。
      generations.invalidateExcept(kept);
    },
    [generations],
  );

  return useMemo(() => ({ states, create, keepOnly }), [states, create, keepOnly]);
}
