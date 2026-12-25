import type {
  AnnotationImage,
  BoardAnnotations,
  BoardDeletion,
  Capabilities,
  InterpretRequest,
  AuthSessionList,
  LoginRequest,
  LoginResponse,
  SessionStatus,
  BoardAccess,
  BoardDetail,
  BoardWithFiles,
  BoardListEntry,
  BoardTarget,
  BoardTargetDisplay,
  CreateBoardRequest,
  CreatedRun,
  CreationProgress,
  CreationConflict,
  EditedDraftIssue,
  UnavailableDraftIssue,
  UnavailableReason,
  ErrorCode,
  Interpretation,
  InterpretationJob,
  Project,
  ProjectFieldsCheck,
  RenameBoardRequest,
  RepositoryList,
  SaveSceneRequest,
  SaveSceneResponse,
  SetPremiseRequest,
  SyncRun,
  UnconfirmedResolutionRequest,
} from "./types";

/**
 * API が返したエラー。呼び出し側で分岐するために持つ。
 *
 * **分岐は `code` で行う。** ステータスだけでは打ち手が決まらない（409 には
 * 6 つの原因が同居し、打ち手は全部違う）。文言の照合で分けると、Go のエラー
 * 文言が事実上の API 契約になる。表示用の日本語は `errorMessage.ts` が引く。
 */
export class ApiError extends Error {
  readonly status: number;
  /**
   * 契約の `ErrorCode`。
   *
   * **`ErrorCode` ではなく `string` で持つ。** サーバーが画面より新しいと、
   * まだ知らない code が来る。型で締めると、知らない値を「知っている」ものとして
   * 扱うことになり、対応表から漏れたことに気づけない。
   */
  readonly code: string;
  /**
   * GitHub で直されていた項目のいまの内容（ADR 0125）。`edited_on_github` の
   * 409 でだけ入る。読めない形なら空。
   */
  readonly editedItems: EditedDraftIssue[];
  /**
   * 作成の 409（`draft_unavailable`）が返した、draft issue でなくなっていた
   * 書き換え先（#434）。ほかの失敗では空。
   */
  readonly unavailableItems: UnavailableDraftIssue[];
  /**
   * 上流が名乗った、あと何秒待てば通る見込みか（契約の `retryAfterSeconds`、
   * ADR 0130）。名乗らなければ無い。
   *
   * ここでは数かどうかだけを見る。**言える値か（1 以上の整数か）は、文にする
   * `retryWait`（`errorMessage.ts`）が見る。** 作成の部分失敗（`CreatedRun`）は
   * 201 で返り、この型を通らない。3 つの口が全部通るのはそこだけ。
   */
  readonly retryAfterSeconds?: number;

  constructor(
    status: number,
    code: string,
    message: string,
    retryAfterSeconds?: unknown,
    editedItems: EditedDraftIssue[] = [],
    unavailableItems: UnavailableDraftIssue[] = [],
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    if (typeof retryAfterSeconds === "number") this.retryAfterSeconds = retryAfterSeconds;
    this.editedItems = editedItems;
    this.unavailableItems = unavailableItems;
  }
}

/**
 * 409 の本文から、GitHub で直されていた項目を読む（ADR 0125）。
 *
 * **形を確かめてから読む。** 本文は契約の外から来ることもある（プロキシなど）。
 * 1 件でも形が違えば全部捨てる。一部だけ拾うと、差分を見せる項目と止まった
 * 項目が食い違い、選び直しても同じ 409 が返る。
 */
function editedItemsOf(raw: unknown): EditedDraftIssue[] {
  if (!Array.isArray(raw)) return [];
  const keys = ["itemId", "title", "body", "version"] as const;
  const isEdited = (it: unknown): it is EditedDraftIssue =>
    typeof it === "object" &&
    it !== null &&
    keys.every((k) => typeof (it as Record<string, unknown>)[k] === "string");
  return raw.every(isEdited) ? raw : [];
}

const UNAVAILABLE_REASONS: readonly string[] = [
  "converted",
  "deleted",
] satisfies UnavailableReason[];

/**
 * 409 の本文から、draft issue でなくなっていた書き換え先を読む（#434）。
 *
 * 形の確かめ方は `editedItemsOf` と同じ。**知らない理由が 1 件でもあれば全部
 * 捨てる。** 理由ごとに出口の案内を変えるので、知らない理由を推測で埋めない。
 */
function unavailableItemsOf(raw: unknown): UnavailableDraftIssue[] {
  if (!Array.isArray(raw)) return [];
  const isUnavailable = (it: unknown): it is UnavailableDraftIssue => {
    if (typeof it !== "object" || it === null) return false;
    const { itemId, reason } = it as Record<string, unknown>;
    return (
      typeof itemId === "string" &&
      typeof reason === "string" &&
      UNAVAILABLE_REASONS.includes(reason)
    );
  };
  return raw.every(isUnavailable) ? raw : [];
}

/**
 * 契約の外から来た失敗（JSON でないか、`code` を持たない応答）の code。
 *
 * そういう応答を返すのは etoki の手前（載せた先の基盤やプロキシ）。**ステータスで
 * 読むのは 413 だけ**（ADR 0120）。413 は「本文が大きすぎる」の 1 つの意味しか
 * 持たないので、打ち手まで言える。ほかは internal に寄せる。409 や 403 には原因が
 * 同居し（ADR 0034）、ステータスだけでは打ち手が決まらない。
 */
function codeOutsideContract(status: number): ErrorCode {
  return status === 413 ? "request_too_large" : "internal";
}

/** 応答を待つ時間のうち、送り受けする量によらないぶん（ms）。 */
const BASE_WAIT_MS = 30_000;

/**
 * 応答を待つ時間に足す、量のぶん。1 ms あたりのバイト数（およそ 0.5 Mbps）。
 *
 * サーバーは本文を 2 分で読み終えられなければ切る（`etoki.go` の `readTimeout`。
 * 最大のシーンで 0.6 Mbps ほど）。**それより遅い回線を基準にする。** 速い側に置くと、
 * サーバーは受け取れる保存を画面が先に諦める。
 */
const BYTES_PER_MS = 64;

/**
 * 応答を待つ上限（ADR 0146）。`bytes` は送る本文か、返ってくる見込みの本文の大きさ。
 *
 * 一律にしない。貼った画像を載せた保存は 1 回で 20 MiB を超えうる（ADR 0120）ので、
 * 短いと遅い回線で何度押しても通らず、長いと小さな保存が止まったことに気づけない。
 */
export function waitLimitMs(bytes: number): number {
  return BASE_WAIT_MS + bytes / BYTES_PER_MS;
}

/**
 * 本文を送るときの大きさ（UTF-8）。**文字列の長さで数えない。** 日本語は 1 文字が
 * 3 バイトになり、文字の多いシーンで待つ時間が 3 分の 1 になる。
 */
function byteLength(body: string): number {
  return new Blob([body]).size;
}

/**
 * 応答を読み終えるまでの上限をつけて `request` を呼ぶ。過ぎたら `TimeoutError` を
 * 投げる。**サーバーが処理をやめたとは限らない。** 投げたあとに書き終えることがある。
 */
async function requestWithin<T>(
  bytes: number,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException("no response in time", "TimeoutError")),
    waitLimitMs(bytes),
  );
  try {
    return await request<T>(path, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });

  if (!res.ok) {
    // エラーボディが JSON とは限らないので、読めなければ本文をそのまま使う。
    const body = await res.text();
    let message = body;
    // 契約では必須だが、プロキシが返した応答など契約の外から来ることもある。
    // その場合はステータスから既定を決める。画面は本文を畳んだ側に出す。
    let code: string = codeOutsideContract(res.status);
    let retryAfterSeconds: unknown;
    let editedItems: EditedDraftIssue[] = [];
    let unavailableItems: UnavailableDraftIssue[] = [];
    try {
      // JSON でも契約の形とは限らない（`error` がオブジェクトの応答もある）。
      // 文字列のときだけ使う。キーの名前は契約から引く。
      const parsed = JSON.parse(body) as
        | {
            [K in keyof CreationConflict]?: unknown;
          }
        | null;
      if (typeof parsed?.error === "string") message = parsed.error;
      if (typeof parsed?.code === "string") code = parsed.code;
      retryAfterSeconds = parsed?.retryAfterSeconds;
      editedItems = editedItemsOf(parsed?.editedItems);
      unavailableItems = unavailableItemsOf(parsed?.unavailableItems);
    } catch {
      // JSON でなければ本文をそのまま使う
    }
    throw new ApiError(
      res.status,
      code,
      message || res.statusText,
      retryAfterSeconds,
      editedItems,
      unavailableItems,
    );
  }

  if (res.status === 204) {
    return undefined as T;
  }
  return (await res.json()) as T;
}

/**
 * いま使える機能。
 *
 * **押した後にしか分からない 503 を、押す前に見せるために引く**（ADR 0008 で
 * 「LLM を設定しなくても起動する」と決めた帰結）。プロセスの設定なので
 * ボードには紐づかない。ボード単位の可否は `boardsApi.access`（ADR 0017）で、
 * **混ぜない。**
 */
export const capabilitiesApi = {
  get: () => request<Capabilities>("/api/capabilities"),
};

export const boardsApi = {
  list: () => request<BoardListEntry[]>("/api/boards"),

  /**
   * ボードを作る。
   *
   * **作成先は必須。** 候補は書ける Project だけに絞ってあるので、書ける先を
   * 1 つも持たない人はここまで来られない（ADR 0017）。**null を渡せるのは
   * GitHub が未設定の構成だけ**（ADR 0090）。作成先を送らず、未選択のボードを
   * 作る。GitHub のある構成で送らなければ 400 になる。
   *
   * `scene` はテンプレートから始めるときだけ渡す。**空白のときは送らない。**
   * 省略すると空のシーンで作るのはサーバーの既定で、手元で組み立てると同じ
   * ものが 2 箇所になる（`excalidraw/template.ts`）。
   */
  create: (name: string, target: BoardTarget | null, scene?: string) =>
    request<BoardDetail>("/api/boards", {
      method: "POST",
      body: JSON.stringify({
        name,
        ...target,
        ...(scene === undefined ? {} : { scene }),
      } satisfies CreateBoardRequest),
    }),

  /**
   * ボードを開く。シーンに加えて、貼った画像をすべて返す（ADR 0074）。
   *
   * **画像を運ぶのはこの口だけ。** 改名や作成先の設定の応答は画像を持たない。
   *
   * `expected`（返ってくる見込みのシーンと画像）を渡すと、その大きさから待つ
   * 時間に上限を置く。応答を失った保存を確かめるときに使う（ADR 0146）。
   */
  get: (id: string, expected?: Pick<BoardWithFiles, "scene" | "files">) =>
    expected === undefined
      ? request<BoardWithFiles>(`/api/boards/${id}`)
      : requestWithin<BoardWithFiles>(
          byteLength(JSON.stringify(expected)),
          `/api/boards/${id}`,
        ),

  /**
   * ボードの名前を変える。
   *
   * **版（`updatedAt`）は動かない。** あれはシーンの版で、保存の照合基準
   * （ADR 0020）。名前を直しただけで進むと、別のタブで開いているぶんの次の
   * 保存が理由なく 409 になる。応答のボードで手元を差し替えてよい。
   */
  rename: (id: string, name: string) =>
    request<BoardDetail>(`/api/boards/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ name } satisfies RenameBoardRequest),
    }),

  /**
   * ボードの背景を書き換える（ADR 0093）。
   *
   * `basePremise` は編集を始めた時点の背景。いまの背景と食い違えば何も書かずに
   * 409（`premise_conflict`）が返る。先に保存した人の背景を黙って上書きしない
   * ため。**版（`updatedAt`）は動かない**（改名と同じ、ADR 0092）。
   */
  setPremise: (id: string, premise: string, basePremise: string) =>
    request<BoardDetail>(`/api/boards/${id}/premise`, {
      method: "PUT",
      body: JSON.stringify({ premise, basePremise } satisfies SetPremiseRequest),
    }),

  /**
   * 削除で何が失われるかを引く。
   *
   * **押されたときだけ引く。** ボードを開くたびに数えると、削除するまで
   * 要らない畳み込みを毎回引くことになる（ADR 0037 の取り直しと同じ形）。
   */
  deletion: (id: string) => request<BoardDeletion>(`/api/boards/${id}/deletion`),

  /**
   * ボードを削除する。
   *
   * **GitHub 側の draft issue は消えない**ので、押す前に `deletion` で何が残るかを
   * 見せて確認させる（ADR 0042）。
   */
  delete: (id: string) => request<void>(`/api/boards/${id}`, { method: "DELETE" }),

  /**
   * シーンを保存する。
   *
   * `baseUpdatedAt` は編集の基準にした版。ボードは共有できるので、照合せずに
   * 書くと後勝ちで相手の作業がまるごと消える（ADR 0020）。食い違えば 409 が
   * 返り、サーバー側のシーンは書き換わらない。
   *
   * 返る `updatedAt` が次の保存の基準になる。捨てると、2 回目の保存が必ず
   * 409 になる。
   *
   * `files` はサーバーがまだ持っていない画像だけ（ADR 0074）。返る `fileIds`
   * が、次の保存で送らなくてよい画像になる。
   *
   * **待つ時間に上限がある**（`waitLimitMs`、ADR 0146）。過ぎたら投げるが、
   * 書けていないとは限らない。
   */
  saveScene: (
    id: string,
    scene: string,
    files: Record<string, string>,
    baseUpdatedAt: string,
  ) => {
    const body = JSON.stringify({
      scene,
      files,
      baseUpdatedAt,
    } satisfies SaveSceneRequest);
    return requestWithin<SaveSceneResponse>(byteLength(body), `/api/boards/${id}/scene`, {
      method: "PUT",
      body,
    });
  },

  /**
   * draft issue の作成先をボードに設定する。
   *
   * 最初の draft issue を作った後は 409 が返る（ADR 0014）。
   */
  setTarget: (id: string, target: BoardTarget) =>
    request<BoardDetail>(`/api/boards/${id}/target`, {
      method: "PUT",
      body: JSON.stringify(target),
    }),

  /**
   * 作成先の表示用スナップショットだけを取り直す。
   *
   * 固定済みでも通る。固定するのは作成先そのものであって、表示用の値では
   * ない（ADR 0037）。projectId が保存済みのものと違えば 409。
   */
  refreshTargetDisplay: (id: string, display: BoardTargetDisplay) =>
    request<BoardDetail>(`/api/boards/${id}/target/display`, {
      method: "PUT",
      body: JSON.stringify(display),
    }),

  /**
   * 注釈の 3 状態と、シーンから消えた注釈をまとめて引く。
   *
   * **`detached` のために問い合わせを増やさない。** サーバーは畳み込みを
   * ボード全体で引いており、シーンに残っていないぶんは今まで捨てていただけ
   * （#111）。別の口にすると、同じ問いを 2 回投げることになる。
   *
   * **待つ時間に上限がある**（ADR 0146）。保存と作成は、排他を握ったままこれを
   * 待つ。返らないと、保存の応答を諦めても画面が止まったままになる。
   */
  annotations: (id: string) =>
    requestWithin<BoardAnnotations>(0, `/api/boards/${id}/annotations`),

  /**
   * その注釈の実行履歴を新しい順で引く。
   *
   * **`AnnotationStatus.items` とは別物。** あちらは run 履歴を畳んだ「いま
   * GitHub に在るもの」で、こちらは 1 回ずつの記録（ADR 0007 / 0026）。
   *
   * **押されたときだけ引く。** 開いただけで全注釈ぶん引くと、注釈の数だけ
   * 問い合わせが増える（中核思想 3）。
   */
  runs: (boardId: string, annotationId: string) =>
    request<SyncRun[]>(`/api/boards/${boardId}/annotations/${annotationId}/runs`),

  /**
   * 届いたか分からない書き込み 1 件に、GitHub を見て確かめた結果を書く
   * （ADR 0126）。`recordId` は `SyncItem.recordId`。
   *
   * **GitHub には何も書かない。** 在った作成のときだけ、貼った URL の item を
   * サーバーが作成先の Project で引いて確かめる。取り消しの口は無い。
   */
  resolveUnconfirmed: (
    boardId: string,
    annotationId: string,
    recordId: number,
    body: UnconfirmedResolutionRequest,
  ) =>
    request<void>(
      `/api/boards/${boardId}/annotations/${annotationId}/unconfirmed/${recordId}/resolution`,
      {
        method: "POST",
        body: JSON.stringify(body satisfies UnconfirmedResolutionRequest),
      },
    ),

  /**
   * そのボードで何ができるかを返す。
   *
   * ボード取得とは別に叩く。GitHub が未設定・不通でもボードは開ける必要が
   * あるため。`projectAccess` は状態であって判定ではない。これを見て作成を
   * 止めるのではなく、できない理由を先に見せるのに使う（ADR 0017）。
   */
  access: (id: string) => request<BoardAccess>(`/api/boards/${id}/access`),

  /**
   * 注釈の解釈を始める。LLM の応答は待たず、ジョブを返す（ADR 0085）。
   *
   * テキストを読むのは保存済みシーン。GitHub には何も作らない。結果は
   * `interpretationJob` で取る。**同じ注釈がまだ解釈中なら、走っているジョブが
   * 返る。**
   *
   * `image` は注釈範囲を写した画像で、矢印やグルーピングのようにテキストに
   * 現れない構造を渡す（ADR 0018）。画像は画面から書き出すので、保存済みシーン
   * と揃っているあいだしか呼んではならない。
   */
  interpret: (boardId: string, annotationId: string, image?: AnnotationImage) =>
    request<InterpretationJob>(
      `/api/boards/${boardId}/annotations/${annotationId}/interpret`,
      { method: "POST", body: JSON.stringify({ image } satisfies InterpretRequest) },
    ),

  /**
   * 自分の解釈のジョブ。結果は載らない。
   *
   * ボードを開いたときに 1 回だけ引く。走っている解釈と、終わったが受け取って
   * いない解釈を、画面に戻すため。
   */
  interpretationJobs: (boardId: string) =>
    request<InterpretationJob[]>(`/api/boards/${boardId}/interpretation-jobs`),

  /** 解釈のジョブ 1 件。読んでも消えない。 */
  interpretationJob: (boardId: string, jobId: string) =>
    request<InterpretationJob>(`/api/boards/${boardId}/interpretation-jobs/${jobId}`),

  /** 解釈のジョブを要らないものとして捨てる。走っていれば止まる。 */
  discardInterpretationJob: (boardId: string, jobId: string) =>
    request<void>(`/api/boards/${boardId}/interpretation-jobs/${jobId}`, {
      method: "DELETE",
    }),

  /**
   * 解釈結果から draft issue を作る。
   *
   * 解釈とは別の呼び出しに保つ。結果を見た開発者が明示的に叩く。
   */
  createItems: (boardId: string, annotationId: string, interpretation: Interpretation) =>
    request<CreatedRun>(`/api/boards/${boardId}/annotations/${annotationId}/items`, {
      method: "POST",
      body: JSON.stringify(interpretation),
    }),

  /**
   * 走っている作成が、いま何件めまで書いたか（ADR 0150）。結果は `createItems` の
   * 応答が持つ。
   */
  creationProgress: (boardId: string, annotationId: string) =>
    request<CreationProgress>(
      `/api/boards/${boardId}/annotations/${annotationId}/items/progress`,
    ),
};

/**
 * ログインとセッション。
 *
 * 認証を設定していない構成でも session は 200 を返す。authRequired が false
 * なら画面はログインを求めない（ADR 0015）。
 */
export const authApi = {
  session: () => request<SessionStatus>("/api/auth/session"),

  /**
   * 認可画面の URL を受け取る。遷移は呼び出し側が行う。
   *
   * POST なのは state の発行が書き込みだから。GET にすると外部ページから
   * 叩けてしまう。
   *
   * `returnTo` はログイン後に戻る先。**サーバーが state と一緒に持つので、
   * 認可の往復の URL には載らない**（ADR 0059）。自オリジンの相対パス以外は
   * サーバーが 400 で弾く。
   */
  start: (returnTo?: string) =>
    request<LoginResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({
        ...(returnTo === undefined ? {} : { returnTo }),
      } satisfies LoginRequest),
    }),

  logout: () => request<void>("/api/auth/logout", { method: "POST" }),

  /** ログイン中のセッションの一覧（#570）。いまのものが先頭に来る。 */
  sessions: () => request<AuthSessionList>("/api/auth/sessions"),

  /**
   * いまのセッションのほかをすべて切る（#570）。**いまのものは残る**ので、
   * 押した画面はそのまま使える。
   */
  logoutOthers: () => request<void>("/api/auth/sessions/others", { method: "DELETE" }),
};

/** 作成先を選ぶための一覧。ボードには紐づかない。 */
export const githubApi = {
  // **配列ではなく包んだ形で返る**（ADR 0054）。打ち切りを載せる場所が要る。
  repositories: () => request<RepositoryList>("/api/github/repositories"),

  projects: (owner: string, repo: string) =>
    request<Project[]>(
      `/api/github/repositories/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/projects`,
    ),

  // 作成に要るフィールドが揃っているか（ADR 0088）。**表示のための材料で、判定に
  // 使わない。** 問い合わせに失敗したときはサーバーが 200 の unknown で返す。
  projectFields: (projectId: string) =>
    request<ProjectFieldsCheck>(
      `/api/github/projects/${encodeURIComponent(projectId)}/fields`,
    ),
};
