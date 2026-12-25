import type { Failure } from "../../api/errorMessage";
import type { CreatedRun, Granularity, InterpretationResult } from "../../api/types";

/**
 * 1 つの注釈に残す解釈の件数。
 *
 * **無制限にはしない。** 解釈結果は epic / issue の一覧を丸ごと抱えるので、
 * 引き直すほどメモリに積み上がる。一方で、見比べるのは直近の数回なので、
 * 古いものを持ち続ける理由も無い。
 *
 * サーバーが残すジョブの数（`usecase.MaxFinishedJobs`）と揃えてある。ずれると、
 * 開き直す前後で選べる結果の数が変わる（ADR 0148）。
 */
export const MAX_INTERPRETATIONS = 5;

/**
 * 解釈が読んだ入力（ADR 0123）。保存のあと、いまの入力と比べて解釈を残すかを
 * 決める。
 *
 * **文字側はサーバーが、画像は画面が持つ。** 文字・名前・粒度・種別・矢印の
 * つながりは保存済みシーンから読むので、サーバーが要約を返す
 * （`InterpretationJob.interpretationInput`）。画像はキャンバスから書き出す
 * （ADR 0018）ので、いまの画像の要約は画面が作る。読んだ画像の要約はジョブが
 * 名乗る（`InterpretationJob.imageDigest`、ADR 0148）。
 */
export type InterpretationBasis = {
  /** サーバーが返した文字側の入力の要約。値に意味は無く、等しいかだけを見る。 */
  input: string;
  /**
   * 画像の要約（`imageDigest`）。画像なしなら null。
   *
   * **省略は「知らない」。** いまのキャンバスから書き出せなかったとき。知らない
   * ものを同じと読まず、保存のあとは捨てる。
   */
  image?: string | null;
};

/** 1 回ぶんの解釈。 */
export type InterpretationRun = {
  /**
   * この注釈の中での通し番号。世代（`Generations`）と同じ値を使う。
   *
   * **時刻をキーにしない。** 時刻は同じ値が並びうるうえ、選択の同一性に
   * 使うと、表示のために持っている値が識別子を兼ねることになる。
   */
  id: number;
  /**
   * この結果のジョブ。**受け取ったあとも、サーバーに残っている**（ADR 0148）。
   * 結果を捨てるときと、作成したときに、ジョブも捨てるために持つ。
   */
  jobId: string;
  /**
   * 始めた時刻（ISO 8601）。どれがいつのものかを並べて見せるために持つ。
   *
   * **サーバーの時刻を使う。** 受け取った時刻にすると、開き直して戻した結果が
   * 全部「いま」になる。
   */
  at: string;
  /**
   * 実行したときの粒度。
   *
   * **いまの粒度ではなく、その解釈を出したときの粒度。** 粒度を変えて引き
   * 直すのは想定した使い方なので、後から見て「どの指定で出たものか」が
   * 読めないと見比べる意味が薄れる。
   */
  granularity: Granularity;
  /**
   * 解釈の結果と、そのとき囲みの外から添えたもの（`context`、ADR 0093）。
   * 添えたものは「この結果がなぜこうなったか」の材料なので、結果と一緒に持つ。
   */
  result: InterpretationResult;
  /** この解釈が読んだ入力。保存のあとに残すかを決める（ADR 0123）。 */
  basis: InterpretationBasis;
  /**
   * 開き直して戻したとき、いまのキャンバスの画像が読んだ画像と一致しなかった
   * （ADR 0148）。**「違う」とは言い切れない。** 画面の倍率が違う端末では、変えて
   * いない絵でも一致しない。捨てずに出して、そのことを言う。
   */
  mayDiffer?: boolean;
  /**
   * この解釈から作ったもの。作成の 1 回ごとに 1 要素で、古い順。
   *
   * **下書きではなく解釈の側に持つ**（ADR 0052）。下書きは解釈を選び直すと
   * 作り直されるので、そちらだけに持つと、戻ってきたときに作成済みの項目が
   * 全部選ばれた状態に戻る。解釈と同じく、保存で入力が変わったら捨てる。
   *
   * **回ごとに分けて持つ。** 下書きが外すのは 1 回の作成で増えたぶんだけ
   * （`markCreated`）なので、平らにすると「どこまで反映したか」を数えられない。
   *
   * **応答をそのまま持つ。** 下書きは最後の回の `runId` を次の作成の前提にする
   * （ADR 0122）。項目だけを持つと、この解釈から作ったあとに同じ下書きから
   * 押した作成が、解釈が読んだ古い run を前提にして 409 で止まる。
   */
  created?: CreatedRun[];
};

/** 1 つの注釈ぶんの解釈の状態。 */
export type InterpretationState = {
  /** 解釈の往復が走っているか。 */
  running: boolean;
  /**
   * 直近の失敗。成功したら消える。
   *
   * **失敗しても過去の結果は捨てない。** 引き直しに失敗しただけで前の結果まで
   * 消えると、失敗の代償が「やり直せばよい」で済まなくなる。
   */
  failure?: Failure;
  /** 新しい順。最大 MAX_INTERPRETATIONS 件。 */
  runs: InterpretationRun[];
  /** いま見ている解釈の id。1 件も無ければ null。 */
  selectedId: number | null;
  /**
   * 走っているサーバーのジョブ（ADR 0085）。始めて、ジョブが分かってから入る。
   *
   * **取り消しはこれがあるときだけ出す**（#330）。始める途中（画像の書き出しと
   * 始める要求の往復）で取り消せると、同じ絵を押し直したときに同じジョブが返る
   * 仕組みと競合し、押し直した側のジョブまで捨てうる。
   */
  jobId?: string;
  /**
   * 走っているジョブが読んだ入力（ADR 0123）。`jobId` と一緒に入る。保存の
   * あと、いまの入力と同じならジョブを止めずに待ち続ける。
   */
  jobBasis?: InterpretationBasis;
  /**
   * 取り消しを送って、返事を待っているあいだ。**取り消せたと分かるまでは走って
   * いる扱いのまま**（`running` は true）。サーバーが受けていないのに画面だけ
   * 止めると、ジョブは走り続けて枠を握り、開き直すと戻ってくる。
   */
  cancelling?: boolean;
};

/** まだ一度も解釈していない状態。 */
export const emptyInterpretation: InterpretationState = {
  running: false,
  runs: [],
  selectedId: null,
};

/**
 * 解釈を始めた。
 *
 * **過去の結果と選択はそのまま残す。** 走っているあいだも前の結果を読める
 * ようにしておかないと、引き直しは「消えるかもしれない」操作になる。
 */
export function startInterpretation(
  prev: InterpretationState = emptyInterpretation,
): InterpretationState {
  return {
    ...prev,
    running: true,
    failure: undefined,
    jobId: undefined,
    jobBasis: undefined,
    cancelling: undefined,
  };
}

/** 走っているジョブと、それが読んだ入力が分かった。 */
export function trackJob(
  prev: InterpretationState,
  jobId: string,
  basis: InterpretationBasis,
): InterpretationState {
  return { ...prev, jobId, jobBasis: basis };
}

/**
 * 解釈を取り消した（#330）。
 *
 * **失敗にはしない。** 押した人が止めたので、失敗の帯で知らせることが無い。
 * 過去の結果と選択は残す（引き直しを始める前と同じ）。
 */
export function cancelInterpretation(prev: InterpretationState): InterpretationState {
  return {
    ...prev,
    running: false,
    jobId: undefined,
    jobBasis: undefined,
    cancelling: false,
  };
}

/** 取り消しを送った。返事が来るまでは走っている扱いのまま。 */
export function startCancel(prev: InterpretationState): InterpretationState {
  return { ...prev, cancelling: true, failure: undefined };
}

/**
 * 取り消せなかった。**走っている扱いのまま、理由を出す。** 見に行くのも続ける
 * ので、終われば結果が積まれる。押し直せば、もう一度取り消せる。
 */
export function cancelFailed(
  prev: InterpretationState,
  failure: Failure,
): InterpretationState {
  return { ...prev, cancelling: false, failure };
}

/**
 * 解釈が返ってきた。
 *
 * 新しいものを先頭に積み、上限を超えたぶんは古いほうから落とす。積んだものを
 * そのまま選択する。引き直した直後に出ているのが前の結果では、押した操作と
 * 画面が食い違う。
 *
 * **開き直しで先に戻していたら、積まずにそれを選ぶ**（ADR 0148）。手直しと作成の
 * 結果は、先に在るほうの id に結び付いている。
 */
export function addInterpretation(
  prev: InterpretationState = emptyInterpretation,
  run: InterpretationRun,
): InterpretationState {
  const known = prev.runs.find((r) => r.jobId === run.jobId);
  return {
    running: false,
    failure: undefined,
    runs: known ? prev.runs : [run, ...prev.runs].slice(0, MAX_INTERPRETATIONS),
    selectedId: (known ?? run).id,
  };
}

/**
 * 開き直して、サーバーに残っていた結果を戻す（ADR 0148）。`restored` は新しい順。
 *
 * **開いてから絵解いた結果の後ろに置き、選択も動かさない。** 引くのを待つあいだに
 * 絵解いた結果のほうが新しい。走っているものと失敗の知らせにも触らない。
 */
export function restoreInterpretations(
  prev: InterpretationState = emptyInterpretation,
  restored: readonly InterpretationRun[],
): InterpretationState {
  const known = new Set(prev.runs.map((r) => r.jobId));
  const runs = [...prev.runs, ...restored.filter((r) => !known.has(r.jobId))].slice(
    0,
    MAX_INTERPRETATIONS,
  );
  return { ...prev, runs, selectedId: prev.selectedId ?? runs[0]?.id ?? null };
}

/** 解釈に失敗した。過去の結果と選択は残す。 */
export function failInterpretation(
  prev: InterpretationState = emptyInterpretation,
  failure: Failure,
): InterpretationState {
  return {
    ...prev,
    running: false,
    failure,
    jobId: undefined,
    jobBasis: undefined,
    cancelling: false,
  };
}

/**
 * 見る解釈を選び直す。
 *
 * 上限を超えて落ちた id を選ぼうとしたら何もしない。無いものを選んだことに
 * すると、画面には何も出ていないのに「選ばれている」状態になる。
 */
export function selectInterpretation(
  prev: InterpretationState,
  id: number,
): InterpretationState {
  if (!prev.runs.some((r) => r.id === id)) return prev;
  return { ...prev, selectedId: id };
}

/**
 * 解釈から作った 1 回ぶんを積む。
 *
 * 上限を超えて落ちた id を指したら何もしない。
 */
export function recordCreated(
  prev: InterpretationState,
  id: number,
  created: CreatedRun,
): InterpretationState {
  if (!prev.runs.some((r) => r.id === id)) return prev;
  return {
    ...prev,
    runs: prev.runs.map((r) =>
      r.id === id ? { ...r, created: [...(r.created ?? []), created] } : r,
    ),
  };
}

/**
 * 2 つの入力が同じか。**どちらかを知らなければ同じと読まない。** 知らないものを
 * 同じと読むと、変わった絵の古い解釈をいまの解釈として読ませる（#39）。
 */
export function sameBasis(
  read: InterpretationBasis | undefined,
  now: InterpretationBasis | undefined,
): boolean {
  if (!read || !now) return false;
  if (read.image === undefined || now.image === undefined) return false;
  return read.input === now.input && read.image === now.image;
}

/**
 * いまの入力で読んだのと同じ解釈だけを残す。残すものは、いまの画像と一致したので
 * 「違うかもしれない」の印も外す。
 */
export function sameRuns(
  runs: readonly InterpretationRun[],
  now: InterpretationBasis | undefined,
): InterpretationRun[] {
  return runs
    .filter((r) => sameBasis(r.basis, now))
    .map((r) => (r.mayDiffer ? { ...r, mayDiffer: undefined } : r));
}

/** `keepUnchanged` の答え。 */
export type KeptInterpretation = {
  /** 残した状態。残すものが無ければ undefined。 */
  state?: InterpretationState;
  /** 走っているジョブを残したか。残さなかったら、呼ぶ側が止める。 */
  keepsJob: boolean;
  /** 何も捨てなかったか。作成の状態を残すかをこれで決める。 */
  intact: boolean;
};

/**
 * 保存のあと、いまの入力で読んだのと同じ解釈だけを残す（ADR 0123）。
 *
 * **捨てるのは入力が変わった解釈だけ。** 変えていない絵の解釈まで捨てると、
 * 絵解き直して払い直すことになる（#510）。`now` が無い（保存で注釈が消えた、
 * 入力を確かめられなかった）なら全部捨てる。
 *
 * 走っているジョブも同じ条件で残す。ジョブが分かる前（始めている途中）のものは
 * 何を読んだか分からないので残さない。**失敗は残さない。** 失敗した回が何を
 * 読んだかは持っていないので、いまの絵についての知らせかどうかが分からない
 * （保存が全部捨てていたころと同じ扱い）。
 */
export function keepUnchanged(
  prev: InterpretationState,
  now: InterpretationBasis | undefined,
): KeptInterpretation {
  const runs = sameRuns(prev.runs, now);
  const keepsJob = prev.running && sameBasis(prev.jobBasis, now);
  const intact = runs.length === prev.runs.length && (!prev.running || keepsJob);

  if (runs.length === 0 && !keepsJob) {
    return { state: undefined, keepsJob, intact };
  }

  const selectedId = runs.some((r) => r.id === prev.selectedId)
    ? prev.selectedId
    : (runs[0]?.id ?? null);
  const state: InterpretationState = keepsJob
    ? { ...prev, runs, selectedId, failure: undefined }
    : { running: false, runs, selectedId };
  return { state, keepsJob, intact };
}

/** いま見ている解釈。1 件も無ければ undefined。 */
export function selectedInterpretation(
  state: InterpretationState | undefined,
): InterpretationRun | undefined {
  if (!state) return undefined;
  return state.runs.find((r) => r.id === state.selectedId);
}

/**
 * まだ作っていない解釈の結果が手元にあるか。一覧のカードに出す（ADR 0148）。
 *
 * **作成したあとは、それより前に読んだ結果を数えない。** 同じ絵の run が増えたので、
 * 作成しても 409 で止まる（ADR 0122）。数えると、作り終えた絵に「まだ見ていない
 * 結果がある」と読める印が残る。
 */
export function hasUsableResult(state: InterpretationState | undefined): boolean {
  if (!state) return false;
  const created = state.runs.flatMap((r) => (r.created ?? []).map((c) => c.runId));
  if (created.length === 0) return state.runs.length > 0;
  const last = Math.max(...created);
  return state.runs.some((r) => !r.created && r.result.baseRunId === last);
}

/**
 * 一覧に出す並び順のラベル。
 *
 * 時刻だけだと、どれが最後に引いたものかを読み取るのに時刻を比べることに
 * なる。並びは新しい順なので、位置がそのまま新しさになる。
 */
export function interpretationOrderLabel(index: number): string {
  return index === 0 ? "最新" : `${index} つ前`;
}
