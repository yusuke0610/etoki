import { boardsApi } from "../../api/boards";
import type { InterpretationJob, InterpretationResult } from "../../api/types";
import { JOB_POLL_INTERVAL_MS, pollJob, type JobOutcome } from "../jobPolling";

/**
 * 走り終わった解釈。終わっていれば、結果を返した時点のジョブも添える（いまの絵の
 * 結果として使えるか、`outdated`）。
 */
export type InterpretationOutcome =
  | (Extract<JobOutcome<InterpretationResult>, { kind: "done" }> & {
      job: InterpretationJob;
    })
  | Extract<JobOutcome<InterpretationResult>, { kind: "failed" }>;

/**
 * 解釈のジョブが走り終わるまで見に行く（ADR 0085）。見に行き方は `pollJob` に
 * ある。
 */
export async function awaitJob(
  boardId: string,
  jobId: string,
  isCurrent: () => boolean,
  intervalMs: number = JOB_POLL_INTERVAL_MS,
): Promise<InterpretationOutcome | undefined> {
  let job: InterpretationJob | undefined;
  const outcome = await pollJob(
    async () => (job = await boardsApi.interpretationJob(boardId, jobId)),
    isCurrent,
    intervalMs,
  );
  if (outcome?.kind !== "done") return outcome;
  // 終わったと答えたのは最後の取得なので、ここでは必ず入っている。
  return job && { ...outcome, job };
}
