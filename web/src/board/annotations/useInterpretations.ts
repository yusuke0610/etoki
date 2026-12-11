import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError, boardsApi } from "../../api/boards";
import { describeFailure } from "../../api/errorMessage";
import type { AnnotationStatus, CreatedRun, Granularity } from "../../api/types";
import { exportAnnotationImage, imageDigest } from "../../excalidraw/image";
import { createGenerations } from "../generation";
import { JOB_POLL_INTERVAL_MS } from "../jobPolling";
import {
  addInterpretation,
  cancelFailed,
  cancelInterpretation,
  failInterpretation,
  keepUnchanged as keepUnchangedIn,
  recordCreated as recordCreatedIn,
  sameBasis,
  selectInterpretation,
  startCancel,
  startInterpretation,
  trackJob,
  type InterpretationBasis,
  type InterpretationState,
} from "./interpretationHistory";
import { awaitJob } from "./interpretationJobs";

type Options = {
  api: ExcalidrawImperativeAPI | null;
  boardId: string;
  /** 保存済みシーンの注釈。解釈したときの粒度を控えるのに使う。 */
  annotations: AnnotationStatus[];
  /**
   * 解釈を使えるか。使えるときだけ、開いたときに走っているジョブを引く。
   *
   * 未設定のサーバーに引くと 503 が返るだけで、利用者に見せるものが無い。
   */
  enabled: boolean;
  /** ジョブを見に行く間隔。テストが待たずに済むよう差し替えられる。 */
  pollIntervalMs?: number;
};

export type InterpretOptions = {
  /**
   * 控える粒度。**保存の直後に呼ぶ側だけが渡す。** `annotations`（保存済みシーンの
   * 注釈）は保存で取り直されるが、呼び出しの時点の関数はまだ古い一覧を握っている。
   * 省くと保存前の粒度が履歴に残る（「絵解き」、#247）。
   */
  granularity?: Granularity;
};

export type Interpretations = {
  /** 注釈 ID をキーにした、引いた解釈。フロントのメモリだけに持つ。 */
  states: Record<string, InterpretationState>;
  interpret: (annotationId: string, options?: InterpretOptions) => Promise<void>;
  /** 見る解釈を選び直す。 */
  select: (annotationId: string, runId: number) => void;
  /**
   * 走っている解釈を取り消す（#330）。サーバーのジョブを止め、見に行くのも
   * やめる。失敗にはしない。
   *
   * **ジョブが分かる前は何もしない**（`InterpretationState.jobId`）。画面は
   * `jobId` があるときだけ取り消しの口を出す。
   *
   * **サーバーが受けたと分かってから止める。** 取り消せなかったら走っている
   * 扱いのまま理由を出す（`cancelFailed`）。失敗の状態はここで更新するので、
   * 呼ぶ側は待たなくてよい（`void cancel(...)`）。
   */
  cancel: (annotationId: string) => Promise<void>;
  /** 作ったものを、それを作った解釈に結びつける（ADR 0052）。 */
  recordCreated: (
    annotationId: string,
    interpretationId: number,
    created: CreatedRun,
  ) => void;
  /**
   * 保存のあとに比べる画像を、いまのキャンバスから書き出す（ADR 0123）。引いた
   * 解釈か走っている解釈のある注釈だけ。書き出せなかった注釈は「知らない」
   * （undefined）にする。
   *
   * **キャンバスの要素は呼んだその場で読む。** 保存したものと同じキャンバスの
   * うちに呼ぶ（`BoardPage` の `discardAfterSave`）。待ってから読むと、待つあいだの
   * 描き足しを写し、保存したものと違う画像で比べる。
   */
  captureImages: () => Promise<ReadonlyMap<string, string | null | undefined>>;
  /**
   * 保存が済んだ時点に印を付ける。保存が済んだその場で、`keepUnchanged` より先に
   * 呼ぶ。印のあとに始めた解釈は保存のあとのシーンを読むので、`keepUnchanged` が
   * 捨てない（#545）。
   */
  noteSaved: () => void;
  /**
   * 保存のあと、入力が変わっていない注釈の解釈だけを残す（ADR 0123）。走って
   * いるジョブも同じ条件で残し、残さないものはサーバーでも止める。
   *
   * `listed`（取り直した注釈の状態）か `images` が無ければ、入力を確かめられない
   * ので全部捨てる。返すのは何も捨てなかった注釈。作成の状態はそこだけ残す。
   *
   * 呼ぶのは保存だけ。**何を捨てるかの一覧は `BoardPage` の 1 箇所にある**（#146）。
   */
  keepUnchanged: (
    listed: readonly AnnotationStatus[] | null,
    images: ReadonlyMap<string, string | null | undefined> | null,
  ) => ReadonlySet<string>;
};

/**
 * 注釈を解釈させ、引いた解釈を注釈ごとに積む（#146 で `BoardPage` から切り出し）。
 *
 * **解釈はサーバーのジョブとして走る**（ADR 0085）。ここは始めて、終わるまで
 * 見に行き、結果を積む。画面を離れても解釈は止まらず、開き直したときに走って
 * いるぶんを引いて続きを見に行く。
 */
export function useInterpretations({
  api,
  boardId,
  annotations,
  enabled,
  pollIntervalMs = JOB_POLL_INTERVAL_MS,
}: Options): Interpretations {
  const [states, setStates] = useState<Record<string, InterpretationState>>({});
  // 同じものを ref でも持つ。保存のあとに残すかを決めるとき（`keepUnchanged`）、
  // 応答の届いた結果まで含めてその場で読む。state は描画のあとでしか新しく
  // ならない。**書くのは必ず `apply` を通す。**
  const statesRef = useRef<Record<string, InterpretationState>>({});
  const apply = useCallback(
    (
      update: (
        prev: Record<string, InterpretationState>,
      ) => Record<string, InterpretationState>,
    ) => {
      statesRef.current = update(statesRef.current);
      setStates(statesRef.current);
    },
    [],
  );
  // 実行中の解釈を無効にするための世代。useState の初期化関数で 1 度だけ作る。
  const [generations] = useState(createGenerations);

  // 見に行くのをやめる印。**ジョブは止めない。** 立てるのは effect で、StrictMode が
  // effect を 2 回走らせても、2 回目で立て直す。
  const alive = useRef(false);
  // 保存で捨てた回数。始めたあと、応答が返る前に保存が挟まったかを見る。世代は
  // 「同じ注釈の新しい要求」でも進むので、そちらでは区別できない。
  const epoch = useRef(0);
  // 保存が済んだ時点の印（`noteSaved`）。比べ終える（`keepUnchanged`）まで持つ。
  // `startedAfter` は、印のあとに解釈を始めた注釈と、その最初の世代。印のあとに
  // 始めた解釈は保存のあとのシーンを読むので、比べる対象から外す。
  //
  // **境界は始めた世代で引く。** 結果の ID は始めたときの世代なので、それより前の
  // ID の結果は印の前に始めたもの。印のあとに届いても比べる。受け取った時点で
  // 分けると、印の前に始めて印のあとに届いた結果を比べずに残す。
  const savedMark = useRef<{ startedAfter: Map<string, number> } | null>(null);
  // いま手元で追っているジョブ。保存で捨てるときに、サーバーのジョブも止める。
  const jobIds = useRef(new Set<string>());
  // 注釈ごとに、いま見に行っているジョブ。取り消すときに引く。state の `jobId` と
  // 同じものを持つが、押した時点の値を読むためにこちらも持つ（state は描画の
  // あとでしか新しくならない）。
  const tracked = useRef(new Map<string, string>());
  // 取り消しの返事を待っている注釈と、その取り消しが片づくまでの約束。同じ tick に
  // 届いた 2 回目の取り消しを弾き（state は描画のあとでしか新しくならない）、
  // 待つあいだに見に行った結果を、取り消しの成否が出るまで留める（`settle`）。
  const cancelling = useRef(new Map<string, Promise<void>>());
  // 復元のとき、実行した粒度を控えるのに最新の一覧を読む。依存に入れると、一覧が
  // 変わるたびにジョブを引き直す。
  const latestAnnotations = useRef(annotations);
  useEffect(() => {
    latestAnnotations.current = annotations;
  }, [annotations]);

  /** ジョブを要らないものとして捨てる。失敗しても何もしない。 */
  const discardJob = useCallback(
    (jobId: string) => {
      jobIds.current.delete(jobId);
      // 捨て損ねても、保持の期限（1 時間）で消える。画面に出すものが無い。
      boardsApi.discardInterpretationJob(boardId, jobId).catch(() => undefined);
    },
    [boardId],
  );

  /**
   * ジョブが走り終わるまで見に行き、結果か失敗を積む。
   *
   * **捨てるべき応答を捨てる責任は世代側にあり、履歴は返ってきたものを積むだけ。**
   * 世代が古くなったときはジョブを捨てない。同じ注釈を押し直すと、サーバーは
   * 走っているジョブを返すので、新しい要求も同じジョブを見ている。
   */
  const settle = useCallback(
    async (
      annotationId: string,
      generation: number,
      jobId: string,
      granularity: Granularity,
      basis: InterpretationBasis,
    ) => {
      const isCurrent = () =>
        alive.current && generations.isCurrent(annotationId, generation);

      // 受け取り終えたら手放す。**古い世代は手放さない。** 押し直した新しい要求が
      // 同じジョブを見ていることがあるので、それの取り消しの口まで消える。
      const untrack = () => {
        if (tracked.current.get(annotationId) === jobId)
          tracked.current.delete(annotationId);
      };

      // 取り消しの返事を待っているなら、その成否が出てから受け取る。サーバーは
      // 取り消しを受けた時点でジョブを消すので、返事より先に 404 が届きうる。取り
      // 消せていれば世代が進んでいるので手を引き、取り消せなかったなら届いたものを
      // そのまま扱う（ジョブは止まっていない）。
      const currentAfterCancel = async () => {
        await cancelling.current.get(annotationId);
        return isCurrent();
      };

      let outcome;
      try {
        outcome = await awaitJob(boardId, jobId, isCurrent, pollIntervalMs);
      } catch (e) {
        if (!(await currentAfterCancel())) return;
        untrack();
        apply((prev) => ({
          ...prev,
          [annotationId]: failInterpretation(
            prev[annotationId],
            describeFailure("絵解きできませんでした", e),
          ),
        }));
        return;
      }
      if (!outcome || !(await currentAfterCancel())) return;
      untrack();

      if (outcome.kind === "done") {
        const { result } = outcome;
        apply((prev) => ({
          ...prev,
          [annotationId]: addInterpretation(prev[annotationId], {
            id: generation,
            at: new Date().toISOString(),
            granularity,
            result,
            basis,
          }),
        }));
      } else {
        apply((prev) => ({
          ...prev,
          [annotationId]: failInterpretation(
            prev[annotationId],
            describeFailure("絵解きできませんでした", outcome.error),
          ),
        }));
      }
      // 受け取り終えた。残すとサーバーのメモリに溜まり、開き直したときに同じ結果が
      // もう一度出る。
      discardJob(jobId);
    },
    [apply, boardId, discardJob, generations, pollIntervalMs],
  );

  /**
   * 見に行くジョブと、それが読んだ入力を控える。保存と取り消しで、サーバーの
   * ジョブを止めるのに使う。
   */
  const track = useCallback(
    (annotationId: string, jobId: string, basis: InterpretationBasis) => {
      jobIds.current.add(jobId);
      tracked.current.set(annotationId, jobId);
      apply((prev) => {
        const state = prev[annotationId];
        return state ? { ...prev, [annotationId]: trackJob(state, jobId, basis) } : prev;
      });
    },
    [apply],
  );

  /**
   * 注釈を解釈させる。
   *
   * エラーはパネル内に残す。どの注釈で何が起きたか分からなくなるので、
   * 画面全体のエラー表示には流さない。
   */
  const interpret = useCallback(
    async (annotationId: string, options?: InterpretOptions) => {
      // 応答を受け取ったとき、これがまだ最新の要求かを判断できるようにする。
      // 履歴に積むかどうかもこれで決める。
      const generation = generations.start(annotationId);
      const startedEpoch = epoch.current;
      // 保存が済んでから比べ終えるまでのあいだに始めた（`noteSaved`）。最初の
      // 世代だけを控える。それ以降の世代も印のあとに始めたもの。
      const mark = savedMark.current;
      if (mark && !mark.startedAfter.has(annotationId)) {
        mark.startedAfter.set(annotationId, generation);
      }
      // 実行したときの粒度を控える。並べて見比べるとき、同じ指定で引き直した
      // のか指定を変えたのかが読めないと選ぶ理由が無い。判定に使う粒度は
      // これまでどおり保存済みシーン側（AnnotationStatus）のもの。
      const granularity =
        options?.granularity ??
        annotations.find((a) => a.id === annotationId)?.granularity ??
        "";

      apply((prev) => ({
        ...prev,
        [annotationId]: startInterpretation(prev[annotationId]),
      }));

      let job: { id: string; interpretationInput: string };
      let image: string | null;
      try {
        // 画像は画面から書き出す。テキストは保存済みシーンから取るので、
        // 未保存なら保存してから呼ぶ（ADR 0018 / 0077、`BoardPage` の
        // `interpretAfterSave`）。ここに来た時点で両者は揃っている。
        const exported = api ? await exportAnnotationImage(api, annotationId) : undefined;
        // 送った画像の要約を控える。保存のあと、いまのキャンバスの画像と比べる
        // （ADR 0123）。
        image = await imageDigest(exported);
        if (!generations.isCurrent(annotationId, generation)) return;

        job = await boardsApi.interpret(boardId, annotationId, exported);
      } catch (e) {
        if (!generations.isCurrent(annotationId, generation)) return;
        apply((prev) => ({
          ...prev,
          [annotationId]: failInterpretation(
            prev[annotationId],
            describeFailure("絵解きできませんでした", e),
          ),
        }));
        return;
      }

      // 始めている間に保存が挟まった。保存前のシーンの解釈なので、受け取らずに
      // サーバーでも止める。
      if (epoch.current !== startedEpoch) {
        discardJob(job.id);
        return;
      }
      if (!generations.isCurrent(annotationId, generation)) return;

      const basis = { input: job.interpretationInput, image };
      track(annotationId, job.id, basis);
      await settle(annotationId, generation, job.id, granularity, basis);
    },
    [annotations, api, apply, boardId, discardJob, generations, settle, track],
  );

  // 開いたとき、走っている解釈と、終わったが受け取っていない解釈を画面に戻す。
  // **ボードごとに 1 回だけ引く。** 注釈ごとには引かない（`web/src/board/annotations/CLAUDE.md`）。
  useEffect(() => {
    alive.current = true;
    if (!enabled) {
      return () => {
        alive.current = false;
      };
    }

    let cancelled = false;
    const startedEpoch = epoch.current;
    void (async () => {
      let jobs;
      try {
        jobs = await boardsApi.interpretationJobs(boardId);
      } catch {
        // 復元は付け足し。引けなくても、押せば始められる。
        return;
      }
      if (cancelled) return;

      for (const job of jobs) {
        // 引いているあいだに保存が挟まった。保存前のシーンの解釈は受け取らない。
        if (epoch.current !== startedEpoch) {
          discardJob(job.id);
          continue;
        }
        const annotationId = job.annotationId;
        const generation = generations.start(annotationId);
        const granularity =
          latestAnnotations.current.find((a) => a.id === annotationId)?.granularity ?? "";
        apply((prev) => ({
          ...prev,
          [annotationId]: startInterpretation(prev[annotationId]),
        }));
        // **送った画像は知らない**（`InterpretationBasis.image` を省く）。保存の
        // あとは、入力が変わっていなくても捨てる。
        const basis = { input: job.interpretationInput };
        track(annotationId, job.id, basis);
        void settle(annotationId, generation, job.id, granularity, basis);
      }
    })();

    return () => {
      cancelled = true;
      alive.current = false;
    };
  }, [apply, boardId, discardJob, enabled, generations, settle, track]);

  /** サーバーのジョブを取り消し、取り消せたら画面も止める。失敗は state に出す。 */
  const discardTracked = useCallback(
    async (annotationId: string, jobId: string) => {
      try {
        await boardsApi.discardInterpretationJob(boardId, jobId);
      } catch (e) {
        // 404 はもうサーバーに無い（受け取り済みや期限切れ）。取り消せている。
        if (!(e instanceof ApiError && e.status === 404)) {
          apply((prev) => {
            const state = prev[annotationId];
            if (!state) return prev;
            return {
              ...prev,
              [annotationId]: cancelFailed(
                state,
                describeFailure("絵解きを取り消せませんでした", e),
              ),
            };
          });
          return;
        }
      }

      // 返事を待つあいだに保存で捨てられた。止めるものが無い。
      if (tracked.current.get(annotationId) !== jobId) return;
      tracked.current.delete(annotationId);
      jobIds.current.delete(jobId);
      // 世代を進めて、見に行っているぶんを止める。止めたジョブを見に行き続けると、
      // 消えたジョブの 404 を失敗として出す。
      generations.start(annotationId);
      apply((prev) => {
        const state = prev[annotationId];
        return state ? { ...prev, [annotationId]: cancelInterpretation(state) } : prev;
      });
    },
    [apply, boardId, generations],
  );

  const cancel = useCallback(
    async (annotationId: string) => {
      const jobId = tracked.current.get(annotationId);
      if (jobId === undefined || cancelling.current.has(annotationId)) return;
      apply((prev) => {
        const state = prev[annotationId];
        return state ? { ...prev, [annotationId]: startCancel(state) } : prev;
      });

      const settled = discardTracked(annotationId, jobId);
      cancelling.current.set(annotationId, settled);
      try {
        await settled;
      } finally {
        cancelling.current.delete(annotationId);
      }
    },
    [apply, discardTracked],
  );

  /**
   * 見る解釈を選び直す。
   *
   * 画面の中だけの操作なので、サーバーにも世代にも触らない。実行中の解釈が
   * 返ってきたら、そちらが選ばれ直す（`addInterpretation`）。引き直した直後に
   * 前の結果が出ていると、押した操作と画面が食い違うため。
   */
  const select = useCallback(
    (annotationId: string, runId: number) => {
      apply((prev) => {
        const state = prev[annotationId];
        if (!state) return prev;
        return { ...prev, [annotationId]: selectInterpretation(state, runId) };
      });
    },
    [apply],
  );

  // 下書きはこれを見て、作れた項目を同じ下書きから新規に作らせない（ADR 0052）。
  const recordCreated = useCallback(
    (annotationId: string, interpretationId: number, created: CreatedRun) => {
      apply((prev) => {
        const state = prev[annotationId];
        if (!state) return prev;
        return {
          ...prev,
          [annotationId]: recordCreatedIn(state, interpretationId, created),
        };
      });
    },
    [apply],
  );

  /**
   * 保存が済んだ時点に印を付ける（ADR 0123）。**保存が済んだその場で呼ぶ。**
   *
   * 保存のあと、比べる画像の書き出しと一覧の取り直しを待つあいだにも、解釈は
   * 始められる（保存の前に押した「絵解く」が、保存のあとの一覧を受け取って始める、
   * `useEkidoki`）。その解釈は保存のあとのシーンを読んでいるので、比べ終えたときに
   * 捨ててはいけない。印のあとに始めたものは `keepUnchanged` が触らない（#545）。
   *
   * 印の前に始め、ジョブがまだ分からないものは、何を読んだか分からないので捨てる
   * （応答が届いたときに保存が挟まったと気づく、`interpret`）。
   */
  const noteSaved = useCallback(() => {
    epoch.current += 1;
    savedMark.current = { startedAfter: new Map() };
  }, []);

  const captureImages = useCallback(() => {
    const ids = Object.keys(statesRef.current);
    // **ここで待たない。** 書き出しはどれも、呼んだその場でキャンバスの要素を
    // 読んでから待つ（`exportAnnotationImage`）。1 つ目を待ってから 2 つ目を
    // 呼ぶと、待つあいだの描き足しを 2 つ目が写す。
    const pending = ids.map(async (id) => {
      try {
        const exported = api ? await exportAnnotationImage(api, id) : undefined;
        return [id, await imageDigest(exported)] as const;
      } catch {
        // 書き出せなかった。同じと読まず、知らないものとして捨てる。
        return [id, undefined] as const;
      }
    });
    return Promise.all(pending).then((entries) => new Map(entries));
  }, [api]);

  const keepUnchanged = useCallback(
    (
      listed: readonly AnnotationStatus[] | null,
      images: ReadonlyMap<string, string | null | undefined> | null,
    ): ReadonlySet<string> => {
      const mark = savedMark.current;
      savedMark.current = null;
      // 印が無ければ（保存が済んだ時点を知らされていない）、いまを保存の時点にする。
      // 始めている途中のもの（ジョブがまだ分からない）は何を読んだか分からない。
      // 始め終えたときに、保存が挟まったことに気づいて捨てる（`interpret`）。
      if (!mark) epoch.current += 1;
      // 一覧か画像が無ければ比べられない。印の前からのものは全部捨てる。
      const comparable = listed !== null && images !== null;
      const inputs = new Map((listed ?? []).map((a) => [a.id, a.interpretationInput]));
      const intact = new Set<string>();
      const keptJobs = new Set<string>();
      const next: Record<string, InterpretationState> = {};

      for (const [id, state] of Object.entries(statesRef.current)) {
        const input = comparable ? inputs.get(id) : undefined;
        const now = input === undefined ? undefined : { input, image: images?.get(id) };
        const firstAfter = mark?.startedAfter.get(id);
        if (firstAfter !== undefined) {
          // 印のあとに始めた解釈は保存のあとのシーンを読んでいる。比べるのは印の
          // 前に始めた結果（ID が境界より前）だけで、走っているものと、印のあとに
          // 始めた結果には触らない。
          const runs = state.runs.filter(
            (r) => r.id >= firstAfter || sameBasis(r.basis, now),
          );
          const selectedId = runs.some((r) => r.id === state.selectedId)
            ? state.selectedId
            : (runs[0]?.id ?? null);
          next[id] = { ...state, runs, selectedId };
          if (runs.length === state.runs.length) intact.add(id);
          const jobId = tracked.current.get(id);
          if (jobId !== undefined) keptJobs.add(jobId);
          continue;
        }
        const kept = keepUnchangedIn(state, now);
        if (kept.state) next[id] = kept.state;
        if (kept.intact) intact.add(id);
        if (kept.keepsJob && state.jobId !== undefined) {
          keptJobs.add(state.jobId);
        } else if (state.running) {
          // 残さないものを見に行くのをやめる。返ってきても積まない。
          generations.start(id);
          tracked.current.delete(id);
        }
      }

      apply(() => next);
      // サーバーで走っているものも止める。残すと、変わる前の絵を解釈した結果が
      // 開き直したときに戻り、走っているあいだ枠を握り続ける。
      for (const jobId of [...jobIds.current]) {
        if (!keptJobs.has(jobId)) discardJob(jobId);
      }
      return comparable ? intact : new Set<string>();
    },
    [apply, discardJob, generations],
  );

  return useMemo(
    () => ({
      states,
      interpret,
      select,
      cancel,
      recordCreated,
      captureImages,
      noteSaved,
      keepUnchanged,
    }),
    [
      states,
      interpret,
      select,
      cancel,
      recordCreated,
      captureImages,
      noteSaved,
      keepUnchanged,
    ],
  );
}
