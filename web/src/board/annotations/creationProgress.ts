import { boardsApi } from "../../api/boards";
import type { CreationProgress } from "../../api/types";

/**
 * 作成の件数を見に行く間隔（ミリ秒）。
 *
 * 1 件の書き込みに 1 秒前後掛かるので、これより短くしても数は動かない。1 件めは
 * 間隔を置いてから見に行く。すぐ終わる作成では 1 度も問い合わせない。
 */
export const PROGRESS_INTERVAL_MS = 1000;

/**
 * 走っている作成の件数を見に行き、書いている最中なら `onProgress` に渡す
 * （ADR 0150）。返した関数を呼ぶまで続ける。
 *
 * **失敗しても黙って続ける。** 見せるだけの数で、作成の結果は別の応答が持つ。
 * ここの失敗を出すと、進んでいる作成が失敗したように読める。
 */
export function watchCreationProgress(
  boardId: string,
  annotationId: string,
  onProgress: (progress: CreationProgress) => void,
): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;

  const schedule = () => {
    timer = setTimeout(() => void look(), PROGRESS_INTERVAL_MS);
  };
  const look = async () => {
    try {
      const progress = await boardsApi.creationProgress(boardId, annotationId);
      // 書く前の確かめと、書き終えて記録しているあいだは running が false で、
      // 件数は 0。出すと、進んだ数が 0 に戻って見える。
      if (!stopped && progress.running) onProgress(progress);
    } catch {
      // 上の doc のとおり、出さない。
    }
    // **応答を待ってから次を予約する。** 遅い回線で問い合わせを重ねない。
    if (!stopped) schedule();
  };

  schedule();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
