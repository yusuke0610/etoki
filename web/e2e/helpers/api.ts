import type { Page, Route } from "@playwright/test";

import type {
  AnnotationStatus,
  BoardAccess,
  BoardDeletion,
  BoardDetail,
  BoardSummary,
  Capabilities,
  CreatedRun,
  DetachedAnnotation,
  DiagramDraft,
  ErrorResponse,
  GenerateDiagramRequest,
  Interpretation,
  InterpretationResult,
  InterpretRequest,
  LoginResponse,
  OAuthAuthorization,
  OAuthDecision,
  OAuthDecisionRequest,
  OAuthGrant,
  Project,
  ProjectFieldsCheck,
  RepositoryList,
  SaveSceneRequest,
  SessionStatus,
  SetPremiseRequest,
  SyncRun,
  UnconfirmedResolutionRequest,
} from "../../src/api/types";

import { installAnnotationRoutes } from "./routes/annotations";
import { installBoardRoutes } from "./routes/boards";
import { installDiagramRoutes } from "./routes/diagram";
import { installGitHubRoutes } from "./routes/github";
import { installOAuthRoutes } from "./routes/oauth";
import { json } from "./routes/respond";
import { installSessionRoutes } from "./routes/session";

/**
 * 応答を 1 つ表す。ステータスと本文を組で持つ。
 *
 * 本文の型は契約の生成物（`src/api/types.ts`）から取る。モックだけが古い形の
 * まま緑になる、という E2E の典型的な嘘を型で塞ぐのが狙い（ADR 0011）。
 */
export type Reply<T> = { status: number; body: T | ErrorResponse };

/**
 * 差し替える応答一式。
 *
 * `installApi` は毎リクエストここを読み直す。テストの途中で書き換えれば、
 * 「作成したら状態が変わる」といった時間軸のある振る舞いを表現できる。
 */
export type ApiMock = {
  boards: BoardSummary[];
  /** ボード ID をキーにした詳細。 */
  details: Record<string, BoardDetail>;
  /**
   * ボード ID をキーにした、サーバーが持っている貼った画像（ADR 0074）。
   * 画像の ID → 画像データの JSON。
   *
   * **`details` のシーンに入れない。** 実物は画像をシーンとは別に持ち、開く口
   * だけが返す。シーンに入れたモックは、画像を受け取れないフロントでも緑になる。
   */
  files: Record<string, Record<string, string>>;
  /**
   * 保存で受け取ったリクエストボディ。届いた順に積む。
   *
   * 何の画像を送ったかはここにしか現れない。2 回目以降の保存で画像を送り直して
   * いないかは、送ったボディを見ないと確かめられない（ADR 0074）。
   */
  saveRequests: SaveSceneRequest[];
  /**
   * ボードの背景の書き換えで受け取ったリクエストボディ（ADR 0093）。届いた順に積む。
   *
   * 照合の基準（`basePremise`）に何を送ったかは、ここにしか現れない。断られた
   * ものも積む。
   */
  premiseRequests: SetPremiseRequest[];
  /** ボード ID をキーにした注釈の状態。 */
  annotations: Record<string, AnnotationStatus[]>;
  /**
   * ボード ID をキーにした「シーンから消えた注釈」（#111）。
   *
   * **`annotations` と分けて持つ。** 契約でも別のリストなので（3 状態も名前も
   * 無い）、混ぜて持つとモックだけが混ざった形を返せてしまう。
   */
  detached: Record<string, DetachedAnnotation[]>;
  interpret: Reply<InterpretationResult>;
  /**
   * 解釈で受け取ったリクエストボディ。届いた順に積む。
   *
   * 画像を添えているかを確かめるために持つ。画像はフロントが画面から書き出す
   * ので、送れたかどうかは実ブラウザでしか分からない（ADR 0018）。
   */
  interpretRequests: InterpretRequest[];
  /**
   * 解釈のジョブを「走っている」ままにする（ADR 0085）。
   *
   * 実物の解釈は始めたリクエストとは別に走り、結果は取りに行くまで届かない。
   * 立てている間は、取りに行っても `running` を返す。下ろすと、同じジョブが
   * `interpret` の応答で終わる。画面を離れて戻る spec が、走っている最中を作るために使う。
   */
  interpretJobRunning: boolean;
  /**
   * 解釈のジョブを失敗で終わらせる理由（ADR 0085）。`null` なら `interpret` の応答で終わる。
   *
   * LLM の呼び出しの失敗（時間切れなど）は、始めるリクエストの応答ではなく、
   * 202 で始めたジョブの `failed` で届く（`internal/httpapi/interpret.go`）。
   * `interpret` に 4xx/5xx を入れると始める時点で弾く形になり、失敗したジョブの
   * `error` を画面へ渡す経路を通らない（#556）。
   */
  interpretJobError: ErrorResponse | null;
  /**
   * 捨てさせたジョブの ID。届いた順に積む。
   *
   * 受け取り終えたジョブを捨てているか、保存で止めているかは、ここにしか現れない。
   */
  jobDiscards: string[];
  createItems: Reply<CreatedRun>;
  /**
   * 作成で受け取ったリクエストボディ。届いた順に積む。
   *
   * 何を作らせたのかはここにしか現れない。画面で外した項目や手直しした本文が
   * GitHub に届く形になっているかは、送ったボディを見ないと確かめられない
   * （ADR 0024）。
   */
  createRequests: Interpretation[];
  /**
   * 図のドラフト生成の応答（ADR 0041）。生成はジョブとして走り（ADR 0091）、
   * 2xx の本文はジョブの結果、502 はジョブの失敗になる。それ以外は始める時点で
   * 返る。
   *
   * **注釈で引かない。** この口はボードの直下にあり、囲みとは無関係。
   */
  diagramDraft: Reply<DiagramDraft>;
  /**
   * 図のドラフト生成のジョブを「走っている」ままにする（ADR 0091）。
   *
   * 立てている間は、取りに行っても `running` を返す。下ろすと、同じジョブが
   * `diagramDraft` の応答で終わる。画面を離れて戻る spec が、走っている最中を
   * 作るために使う。
   */
  diagramJobRunning: boolean;
  /**
   * 捨てさせた図のドラフト生成のジョブの ID。届いた順に積む。
   *
   * 受け取り終えたジョブを捨てているか、種類を変えて止めているかは、ここにしか
   * 現れない。
   */
  diagramJobDiscards: string[];
  /**
   * 生成で受け取ったリクエストボディ。届いた順に積む。
   *
   * **サーバーは会話を持たない。** 続きを頼むときに会話をまるごと送れて
   * いるかは、送ったボディを見ないと確かめられない。
   */
  diagramRequests: GenerateDiagramRequest[];
  /** 作成先の候補と、取り切ったかどうか（ADR 0054）。 */
  repositories: Reply<RepositoryList>;
  /** `owner/name` をキーにした Projects v2。 */
  projects: Record<string, Reply<Project[]>>;
  /**
   * Project の ID をキーにした、作成に要るフィールドを確かめた結果（ADR 0088）。
   *
   * 無い Project は揃っている（`ok`）として返す。全 spec に書かせないため。
   */
  projectFields?: Record<string, Reply<ProjectFieldsCheck>>;
  /** 確かめに来た Project の ID。届いた順に積む。選んだときだけ引くことを見る。 */
  projectFieldsRequests?: string[];
  /**
   * いま使える機能。既定は全部そろった構成。
   *
   * 落とすと、押す前に理由が出る側の見せ方になる（ADR 0030）。**エンドポイント
   * 側も 503 に揃えること。** 片方だけ落とすと、画面が案内しないのに 503 が
   * 返る（またはその逆）という、実物では起きない組み合わせを緑にしてしまう。
   */
  capabilities: Reply<Capabilities>;
  /**
   * ログイン状態。既定は「認証を設定していない」。
   *
   * これを足さないと、認証が入った時点で全 spec がキャッチオールの 500 に
   * 落ちる。アプリは起動時に必ずここを引く。
   */
  session: Reply<SessionStatus>;
  /** ログイン開始が返す URL。 */
  login: Reply<LoginResponse>;
  /** 一覧取得を失敗させたいときに指定する。 */
  boardsError?: Reply<never>;
  /**
   * 一覧で件数を読めなかったことにするボードの ID（#200）。サーバーはシーンを
   * 読めなかったボードの件数を null で返す（#207）。
   */
  unreadableCounts?: string[];
  /** 作成先の設定を失敗させたいときに指定する。409 の見せ方を確かめる用。 */
  setTargetError?: Reply<never>;
  /** 表示名の取り直しを失敗させたいときに指定する（ADR 0037）。 */
  refreshTargetDisplayError?: Reply<never>;
  /**
   * 保存を失敗させたいときに指定する。413 の見せ方を確かめる用（ADR 0038）。
   *
   * 版の照合より先に返す。大きさで断られる場面は基準が合っていても起きる。
   */
  saveSceneError?: Reply<never>;
  /**
   * 保存できたら、保存したシーンから注釈の一覧を作り直す（`annotationsOfScene`）。
   *
   * **実物のサーバーは保存済みシーンから一覧を作るが、モックは既定で spec が
   * 決めた一覧を持ち回る。** 3 状態を spec ごとに決めるため。保存で注釈が増える・
   * 消えることを確かめる spec だけが立てる。作り直した一覧の 3 状態は
   * `uncreated` になる。
   */
  annotationsFollowSave?: boolean;
  /**
   * そのボードで何ができるか。ボード ID をキーにする。
   *
   * 無いボードは projectAccess を unknown として返す。全 spec に権限を書かせない
   * ため。
   */
  access?: Record<string, Reply<BoardAccess>>;
  /** 改名を失敗させたいときに指定する。 */
  renameError?: Reply<never>;
  /**
   * 背景の書き換えを失敗させたいときに指定する。照合と長さの判定より先に返す。
   *
   * 409 と 413 はモックが実物と同じ判定で返すので、ここで作らない。
   */
  premiseError?: Reply<never>;
  /**
   * 削除で失われるもの。ボード ID をキーにする（ADR 0042）。
   *
   * 指定が無ければ 0 件を返す。**件数は画面が出す文言そのものなので、
   * 「作成済みのボードを消す」場面のテストはここを埋める。**
   */
  deletion?: Record<string, Reply<BoardDeletion>>;
  /** 削除を失敗させたいときに指定する。 */
  deleteError?: Reply<never>;
  /**
   * 注釈 ID をキーにした実行履歴（ADR 0007）。
   *
   * **ボードではなく注釈で引く。** 履歴を出す画面は注釈のカードの中にあり、
   * spec が見たいのも「その注釈で何回作ったか」なので、キーを揃えておく。
   * 指定が無ければ空配列を返す。
   */
  runs?: Record<string, Reply<SyncRun[]>>;
  /**
   * 届いたか分からない書き込みを確かめた結果の記録（ADR 0126）を断らせたいときに
   * 指定する。無ければ 204 で受け、注釈の状態をサーバーと同じ形で書き換える。
   */
  resolveUnconfirmedError?: Reply<never>;
  /**
   * 確かめた結果の記録で受け取ったもの。届いた順に積む。断ったものも積む。
   *
   * どの行に何を送ったか（URL を添えたか）は、ここにしか現れない。
   */
  resolutionRequests?: {
    annotationId: string;
    recordId: number;
    body: UnconfirmedResolutionRequest;
  }[];
  /**
   * MCP のクライアントへの許可（ADR 0076）。**無ければ扱えない構成**で、口は
   * 503 を返す。有効にするときは capabilities の `mcpConnections` も立てる
   * （`withConnections`）。
   */
  connections?: {
    /** 同意の画面が読む、認可の要求。 */
    authorization: Reply<OAuthAuthorization>;
    /** 同意の画面が送ってきた要求（クエリ文字列）。届いた順に積む。 */
    authorizationQueries: string[];
    /** 返事への応答。 */
    decision: Reply<OAuthDecision>;
    /** 返事の本文。届いた順に積む。何を送ったかはここにしか現れない。 */
    decisions: OAuthDecisionRequest[];
    /** 自分の接続。取り消すと減る。 */
    grants: OAuthGrant[];
    /** 取り消した接続の ID。届いた順に積む。 */
    revoked: string[];
  };
};

/**
 * API をモックに差し替える。返り値を書き換えると次のリクエストから反映される。
 *
 * マッチングはパス名の述語で行う。パスの途中に api を含むグロブにすると、Vite が
 * 配信する `/src/api/types.ts` まで巻き込んで傍受してしまい、アプリが読み込め
 * なくなる。
 */
export async function installApi(page: Page, mock: ApiMock): Promise<ApiMock> {
  // 登録は必ず待つ。`page.goto` より前に済んでいないと、最初の一覧取得だけが
  // モックをすり抜ける。
  //
  // Playwright のルートは後勝ち。取りこぼしを気づけるよう、最初に全部を
  // 500 で受けるものを置いてから個別のルートを重ねる。素通しにすると Vite の
  // プロキシ越しに存在しないバックエンドへ飛び、失敗の原因が読めなくなる。
  await page.route(
    (url) => url.pathname.startsWith("/api/") || url.pathname === "/healthz",
    (route) =>
      json(route, 500, {
        code: "internal",
        error: `モックされていないリクエスト: ${route.request().method()} ${new URL(route.request().url()).pathname}`,
      } satisfies ErrorResponse),
  );

  // 口のまとまりごとに重ねる。述語はどれも完全一致で互いに重ならないので、
  // まとまりの順番は結果を変えない。要るのはキャッチオールより後であることだけ。
  await installBoardRoutes(page, mock);
  await installAnnotationRoutes(page, mock);
  await installDiagramRoutes(page, mock);
  await installSessionRoutes(page, mock);
  await installGitHubRoutes(page, mock);
  await installOAuthRoutes(page, mock);

  return mock;
}

/**
 * 応答を壊して、描画中に落ちる状況を作る。
 *
 * **ここだけ本文を生成型で書かない**（`web/e2e/CLAUDE.md`）。壊れていること自体が
 * 入力なので、型に合わせると再現しない。フロントは応答を検証せずに型として
 * 扱うので、契約から外れた本文はそのまま render まで届く。
 *
 * `installApi` の**後**に呼ぶ。Playwright のルートは後勝ち。
 */
async function breakList(
  page: Page,
  match: (url: URL) => boolean,
  body: unknown,
  hold?: Promise<void>,
): Promise<void> {
  await page.route(match, async (route) => {
    // 壊すのは一覧の取得だけ。同じパスの POST（ボードの作成）まで奪うと、
    // installApi が組み立てた振る舞いが静かに消える。
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }

    // 落ちる時刻をテストに決めさせる。マウント直後にしか落とせないと、
    // 「落ちる前の描き込みが残るか」を確かめられない。
    await hold;

    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  });
}

/**
 * 注釈の一覧を壊す。落ちるのは注釈パネルの中だけ。
 *
 * `hold` を渡すと、それが解決するまで応答を返さない。ボードを開いて描いた
 * あとで落とす、という順番を作るために使う。
 *
 * **応答はトップレベル配列ではなくオブジェクト。** `GET .../annotations` は
 * `BoardAnnotations`（`annotations` / `detached`）を返すので、壊すのは
 * `annotations` の要素であって応答そのものの形ではない。
 */
export function breakAnnotations(page: Page, hold?: Promise<void>): Promise<void> {
  return breakList(
    page,
    (url) => /^\/api\/boards\/[^/]+\/annotations$/.test(url.pathname),
    { annotations: [null], detached: [] },
    hold,
  );
}

/**
 * 注釈の一覧の取得を、ここから失敗させる（500）。壊すのではなく取れない形で、
 * 落ちる画面は無く、通知が出る。
 *
 * **開いたときの取得が届いてから呼ぶ。** 手元に前の一覧が残ったまま、取り直しだけが
 * 失敗する状況を作るため（#259）。`installApi` の**後**に呼ぶ。返す関数で取得を
 * 戻せる。「しなかった」を、直して押し直した結果から数えるのに使う。
 */
export async function failAnnotations(page: Page): Promise<() => Promise<void>> {
  const match = (url: URL) => /^\/api\/boards\/[^/]+\/annotations$/.test(url.pathname);
  const fail = async (route: Route) => {
    if (route.request().method() !== "GET") {
      await route.fallback();
      return;
    }
    await json(route, 500, {
      code: "internal",
      error: "internal error",
    } satisfies ErrorResponse);
  };
  await page.route(match, fail);
  return () => page.unroute(match, fail);
}

/** ボードの一覧を壊す。キャンバスへ入る前の画面ごと落ちる。 */
export function breakBoards(page: Page): Promise<void> {
  return breakList(page, (url) => url.pathname === "/api/boards", [null]);
}

/**
 * 保存を、etoki に届く前に断らせる（ADR 0120）。載せた先の基盤が、1 回の要求の
 * 大きさの上限に当たったときに返す形（JSON でない 413）にする。
 *
 * **ここも本文を生成型で書かない**（`breakList` と同じ）。基盤の応答は契約の外に
 * あり、`code` を持たないこと自体が入力。断るのは保存（PUT）だけで、モックの保存
 * には届かないので `saveRequests` にも積まれない。
 *
 * `installApi` の**後**に呼ぶ。Playwright のルートは後勝ち。
 */
export async function rejectSaveBeforeEtoki(page: Page): Promise<void> {
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/scene$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "PUT") {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: 413,
        contentType: "text/html; charset=UTF-8",
        body: "<html><head><title>413 Request Entity Too Large</title></head><body>Your client issued a request that was too large.</body></html>",
      });
    },
  );
}

/**
 * 応答を、渡した Promise が解決するまで返さない。
 *
 * 「保存中」「作成中」は普通は一瞬で終わるので、その隙に画面を確かめられない。
 * **遅らせるのは応答だけで、返す中身は `installApi` のものをそのまま使う**
 * （`route.fallback()`）。ここで本文まで書くと、版の照合を通らない保存の
 * モックが 1 つ増える（ADR 0012）。
 *
 * `installApi` の**後**に呼ぶ。Playwright のルートは後勝ち。
 */
async function holdRoute(
  page: Page,
  match: (url: URL) => boolean,
  method: string,
  hold: Promise<void>,
): Promise<void> {
  await page.route(match, async (route) => {
    // 止めるのは 1 つのメソッドだけ。同じパスの他のメソッドまで抱えると、
    // installApi が組み立てた振る舞いが静かに消える。
    if (route.request().method() !== method) {
      await route.fallback();
      return;
    }

    await hold;
    await route.fallback();
  });
}

/** 保存を「保存中」のまま止める。解決するまで応答を返さない。 */
export function holdSave(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(
    page,
    (url) => /^\/api\/boards\/[^/]+\/scene$/.test(url.pathname),
    "PUT",
    hold,
  );
}

/**
 * 注釈の一覧の取得を止める。解決するまで応答を返さない。開いたときの取得が
 * 届いてから呼ぶ（取り直しを待つあいだを作るため、#259）。
 */
export function holdAnnotations(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(
    page,
    (url) => /^\/api\/boards\/[^/]+\/annotations$/.test(url.pathname),
    "GET",
    hold,
  );
}

/**
 * 指定したボードの取得だけを止める。解決するまで応答を返さない。
 *
 * **1 枚だけ止める。** 全部止めると、追い越す側の取得まで待つことになり、
 * 確かめたい「古い応答があとから着く」並びを作れない。
 */
export function holdBoardDetail(
  page: Page,
  boardId: string,
  hold: Promise<void>,
): Promise<void> {
  return holdRoute(page, (url) => url.pathname === `/api/boards/${boardId}`, "GET", hold);
}

/**
 * ボードの一覧の取得を止める。解決するまで応答を返さない。止めるのは読み直し
 * だけにしたいので、一覧が出てから呼ぶ。
 */
export function holdBoardList(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(page, (url) => url.pathname === "/api/boards", "GET", hold);
}

/** 作成先の設定を止める。解決するまで応答を返さない。 */
export function holdSetTarget(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(
    page,
    (url) => /^\/api\/boards\/[^/]+\/target$/.test(url.pathname),
    "PUT",
    hold,
  );
}

/** ボードの背景の書き換えを「保存中」のまま止める。解決するまで応答を返さない。 */
export function holdPremise(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(
    page,
    (url) => /^\/api\/boards\/[^/]+\/premise$/.test(url.pathname),
    "PUT",
    hold,
  );
}

/** 作成を「作成中」のまま止める。解決するまで応答を返さない。 */
export function holdCreate(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(
    page,
    (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/items$/.test(url.pathname),
    "POST",
    hold,
  );
}

/** 解釈を「解釈中」のまま止める。解決するまで応答を返さない。 */
export function holdInterpret(page: Page, hold: Promise<void>): Promise<void> {
  return holdRoute(
    page,
    (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/interpret$/.test(url.pathname),
    "POST",
    hold,
  );
}
