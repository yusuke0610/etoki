import type {
  AnnotationStatus,
  BoardDetail,
  CreatedRun,
  CreationConflict,
  DiagramKind,
  DiagramDraft,
  Granularity,
  InterpretationResult,
  OAuthGrant,
  Project,
  RepositoryList,
  SessionStatus,
  SyncRun,
  UnavailableReason,
} from "../../src/api/types";
import type { ApiMock } from "./api";
import { summarize } from "./boardData";

export const BOARD_ID = "board-1";

/** `board()` の名前。一覧からボードを開くときに引く。 */
export const BOARD_NAME = "認証まわりのブレスト";

/** 3 状態それぞれを 1 つずつ持たせてある。並びは画面の並びと同じ。 */
export const ANNOTATION_IDS = {
  uncreated: "frame-uncreated",
  created: "frame-created",
  changed: "frame-changed",
  /** 名前を付けていない frame。Excalidraw の既定はこちら（ADR 0022）。 */
  unnamed: "frame-unnamed",
} as const;

/** 作成先を選び終えたボード。ほとんどのテストはここから始まる。 */
export function board(): BoardDetail {
  return {
    id: BOARD_ID,
    name: BOARD_NAME,
    createdAt: "2026-08-01T09:00:00Z",
    updatedAt: "2026-08-05T09:30:00Z",
    scene: statesScene(),
    repositoryOwner: "acme",
    repositoryName: "web",
    projectId: "PVT_1",
    // 表示用の値は作成先を選んだ時点のスナップショット（ADR 0019 / 0025）。
    projectNumber: 1,
    projectTitle: "ロードマップ",
    projectUrl: "https://github.com/orgs/acme/projects/1",
    targetLocked: false,
    sceneOverLimit: false,
    // ボードの背景（ADR 0093）。既定は空（書いていない）。
    premise: "",
  };
}

/** Excalidraw の要素が必ず持つフィールド。中身はテストでは読まない。 */
const ELEMENT_BASE = {
  angle: 0,
  strokeColor: "#1e1e1e",
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 1,
  strokeStyle: "solid",
  roughness: 1,
  opacity: 100,
  groupIds: [],
  roundness: null,
  seed: 1,
  version: 1,
  versionNonce: 1,
  isDeleted: false,
  boundElements: null,
  updated: 1,
  link: null,
  locked: false,
  index: null,
};

/**
 * 注釈の frame。
 *
 * `name` に null を渡せるのは、Excalidraw が作る frame の既定がそれだから
 * （ADR 0022）。名前なしの見え方は既定の再現でしか確かめられない。
 */
function annotationFrame(
  id: string,
  name: string | null,
  x: number,
  { granularity = "", kind }: { granularity?: Granularity; kind?: DiagramKind } = {},
) {
  return {
    ...ELEMENT_BASE,
    id,
    type: "frame",
    name,
    x,
    y: 0,
    width: 400,
    height: 300,
    frameId: null,
    // これがあって初めて注釈になる。frame 単体を条件にすると、ブレスト中に
    // 使った frame まで注釈と誤認する。
    //
    // `kind` はひな形から始めた囲みだけが持つ。**キーごと省く。** 空文字を
    // 置くと `DiagramKind` に無い値がシーンに載り、実物と違う形になる。
    customData: { etoki: { granularity, ...(kind ? { kind } : {}) } },
  };
}

function sceneOf(elements: unknown[]): string {
  return JSON.stringify({
    type: "excalidraw",
    version: 2,
    source: "etoki-e2e",
    elements,
    appState: {},
    files: {},
  });
}

/**
 * 注釈の frame と、その中のテキストを持つシーン。
 *
 * 既定の `statesScene` と違って中身がある。画像の書き出しは frame の実体を
 * 要り、写るものが無いと書き出せたのかが分からない。
 */
export function annotatedScene(): string {
  return sceneOf([
    annotationFrame(ANNOTATION_IDS.uncreated, "ログイン", 0),
    {
      ...ELEMENT_BASE,
      id: "text-in-frame",
      type: "text",
      x: 40,
      y: 40,
      width: 200,
      height: 24,
      text: "ログインの入口",
      originalText: "ログインの入口",
      fontSize: 20,
      fontFamily: 1,
      textAlign: "left",
      verticalAlign: "top",
      lineHeight: 1.25,
      containerId: null,
      frameId: ANNOTATION_IDS.uncreated,
    },
  ]);
}

/**
 * `annotations()` の 3 つに対応する frame を持つシーン。
 *
 * 既定のボードはこれで開く。注釈だけあって frame が無いシーンは実際には
 * 起こらない状態で、そのままだと全部のカードが「キャンバスにありません」に
 * なる（ADR 0022）。
 */
function statesScene(): string {
  return sceneOf([
    // 粒度と種別は `annotations()` と揃える。注釈の詳細の選択欄はキャンバスの
    // 値を出すので、食い違うと実際には起きない画面になる（#214）。
    annotationFrame(ANNOTATION_IDS.uncreated, "ログイン", 0),
    annotationFrame(ANNOTATION_IDS.created, "パスワード再設定", 600, {
      granularity: "epic",
    }),
    // 1 つだけひな形から始めた囲みにしてある。種別を出す約束は、種別のある
    // 囲みと無い囲みが並んだ状態でしか確かめられない。
    annotationFrame(ANNOTATION_IDS.changed, "セッション管理", 1200, {
      granularity: "issue",
      kind: "sequence",
    }),
  ]);
}

/**
 * 注釈の frame を 2 つ持ち、2 つ目に名前が無いシーン。
 *
 * 名前だけでは項目を見分けられない状態そのもの。`annotations()` の 3 つとは
 * 対応しないので、`multiFrameAnnotations` と組で使う。
 */
function multiFrameScene(): string {
  return sceneOf([
    annotationFrame(ANNOTATION_IDS.uncreated, "ログイン", 0),
    annotationFrame(ANNOTATION_IDS.unnamed, null, 600),
  ]);
}

/** `multiFrameScene` に対応する注釈の状態。2 つ目は名前が空。 */
function multiFrameAnnotations(): AnnotationStatus[] {
  return [
    {
      id: ANNOTATION_IDS.uncreated,
      name: "ログイン",
      granularity: "",
      interpretationInput: `input-${ANNOTATION_IDS.uncreated}`,
      state: "uncreated",
    },
    {
      id: ANNOTATION_IDS.unnamed,
      name: "",
      granularity: "",
      interpretationInput: `input-${ANNOTATION_IDS.unnamed}`,
      state: "uncreated",
    },
  ];
}

/**
 * ふつうの frame。注釈にしていないので `customData.etoki` を持たない。
 *
 * ブレスト中にユーザーが自分の用途で使った frame そのもの。注釈の frame と
 * 混在するのが前提なので（ルートの CLAUDE.md）、見分けが付くかどうかは
 * 混ぜた状態でしか確かめられない。
 */
function plainFrame(id: string, name: string, x: number) {
  return { ...ELEMENT_BASE, id, type: "frame", name, x, y: 0, width: 400, height: 300 };
}

/**
 * 注釈の frame（粒度つきを含む）と、ただの frame が混ざったシーン。
 *
 * 3 つが同時に画面へ収まる大きさにしてある。並べて写らないと、見分けが
 * 付くかどうかをスクリーンショットで確かめられない。ツールバーに重ならない
 * よう下げてある。
 */
function mixedFramesScene(): string {
  const box = { y: 260, width: 260, height: 220 };
  return sceneOf([
    { ...annotationFrame(ANNOTATION_IDS.uncreated, "ログイン", 20), ...box },
    {
      ...annotationFrame(ANNOTATION_IDS.created, "パスワード再設定", 310),
      ...box,
      customData: { etoki: { granularity: "epic" } },
    },
    { ...plainFrame("frame-plain", "メモ", 600), ...box },
  ]);
}

/** 注釈の frame とただの frame が混ざったボード。 */
export function mixedFramesMock(): ApiMock {
  const mock = baseMock();
  mock.details[BOARD_ID] = { ...board(), scene: mixedFramesScene() };
  mock.annotations[BOARD_ID] = annotations().slice(0, 2);
  return mock;
}

/** シーンと注釈の両方を差し替えた、名前なしの注釈を含むボード。 */
export function multiFrameMock(): ApiMock {
  const mock = baseMock();
  mock.details[BOARD_ID] = { ...board(), scene: multiFrameScene() };
  mock.annotations[BOARD_ID] = multiFrameAnnotations();
  return mock;
}

/** まだ作成先を選んでいないボード。開くとリポジトリ選択に入る。 */
export function unselectedBoard(): BoardDetail {
  return {
    ...board(),
    id: "board-unselected",
    name: "作成先未選択のブレスト",
    repositoryOwner: "",
    repositoryName: "",
    projectId: "",
    projectNumber: 0,
    projectTitle: "",
  };
}

/**
 * 認可画面の URL。
 *
 * 実際の github.com には行かせない。外部連携そのものは E2E の担当ではない
 * （ADR 0012）。遷移したことだけを確かめる。
 */
export const AUTHORIZE_URL = "https://github.test/login/oauth/authorize?state=e2e";

/** ログイン済みの状態。 */
export function signedIn(): SessionStatus {
  return {
    authRequired: true,
    authenticated: true,
    user: { provider: "github", login: "octocat", displayName: "Octo Cat" },
  };
}

/**
 * 認証を設定した構成で、ログインしていない状態。途中で失効させる spec も
 * これを使う。
 */
export function signedOut(): SessionStatus {
  return { authRequired: true, authenticated: false };
}

export function repositories(): RepositoryList {
  return {
    repositories: [
      { owner: "acme", name: "web", description: "フロントエンド" },
      { owner: "acme", name: "api" },
    ],
    // 既定は取り切っている。打ち切りを見るテストだけが true を置く（ADR 0054）。
    truncated: false,
  };
}

export function projects(): Project[] {
  return [
    // URL は GitHub が返すもので、番号から組み立てたものではない。owner が
    // user か org かで形が変わる（ADR 0025）。両方の形を混ぜてある。
    {
      id: "PVT_1",
      number: 1,
      title: "ロードマップ",
      url: "https://github.com/orgs/acme/projects/1",
    },
    {
      id: "PVT_2",
      number: 4,
      title: "技術的負債",
      url: "https://github.com/users/acme/projects/4",
    },
  ];
}

export function annotations(): AnnotationStatus[] {
  return [
    {
      id: ANNOTATION_IDS.uncreated,
      name: "ログイン",
      granularity: "",
      interpretationInput: `input-${ANNOTATION_IDS.uncreated}`,
      state: "uncreated",
    },
    {
      id: ANNOTATION_IDS.created,
      name: "パスワード再設定",
      granularity: "epic",
      interpretationInput: `input-${ANNOTATION_IDS.created}`,
      state: "created",
      lastSyncedAt: "2026-08-04T12:00:00Z",
      // 識別子を控えた item と、控えていなかった頃の item を混ぜておく
      // （ADR 0057）。移行前の run が混ざるのは実際に起きる形。
      items: [
        {
          itemId: "PVTI_epic",
          itemDatabaseId: 101,
          kind: "epic",
          title: "パスワード再設定",
          body: "忘れたときの導線をまとめる",
          localId: "e1",
          action: "created",
          confirmed: true,
        },
        {
          itemId: "PVTI_issue",
          kind: "issue",
          title: "再設定メールを送る",
          body: "有効期限つきのリンクを送る",
          localId: "i1",
          parentLocalId: "e1",
          action: "created",
          confirmed: true,
        },
      ],
    },
    {
      id: ANNOTATION_IDS.changed,
      name: "セッション管理",
      granularity: "issue",
      // シーン側の customData と揃える。片方だけ持たせると、画面が読む値と
      // 保存されている値が食い違ったモックになる。
      kind: "sequence",
      interpretationInput: `input-${ANNOTATION_IDS.changed}`,
      state: "changed",
      lastSyncedAt: "2026-08-03T12:00:00Z",
      items: [
        {
          itemId: "PVTI_old",
          kind: "issue",
          title: "セッションの有効期限",
          // 本文を記録していなかった頃に作られた item。空文字で返る。
          body: "",
          localId: "i9",
          action: "created",
          confirmed: true,
        },
      ],
    },
  ];
}

/**
 * `ANNOTATION_IDS.created` を 2 回に分けて作った実行の履歴。新しい順で返る。
 *
 * 実行の履歴を見る spec と、それを撮るスクリーンショットが同じ中身を使う（#156）。
 */
export function historyRuns(): SyncRun[] {
  return [
    {
      id: 2,
      createdAt: "2026-08-04T12:00:00Z",
      items: [
        {
          itemId: "PVTI_issue",
          kind: "issue",
          title: "再設定メールを送る",
          body: "有効期限つきのリンクを送る",
          localId: "i1",
          action: "created",
          confirmed: true,
        },
      ],
    },
    {
      id: 1,
      createdAt: "2026-08-03T12:00:00Z",
      items: [
        {
          itemId: "PVTI_epic",
          kind: "epic",
          title: "パスワード再設定",
          body: "忘れたときの導線をまとめる",
          localId: "e1",
          action: "created",
          confirmed: true,
        },
      ],
    },
  ];
}

export function interpretation(): InterpretationResult {
  return {
    summary: "ログインの入口まわりを 1 つの epic として読みました。",
    contentHash: "sha256:e2e",
    // 囲みの外から添えたもの（ADR 0093）。既定は何も添えていない。
    context: { premise: "", otherItems: [], omittedOtherItems: 0 },
    items: [
      { localId: "e1", kind: "epic", title: "ログイン基盤", body: "入口をまとめる" },
      {
        localId: "i1",
        kind: "issue",
        title: "メールとパスワードでログインする",
        body: "フォームと検証",
        parentLocalId: "e1",
      },
      {
        localId: "i2",
        kind: "issue",
        title: "ログイン失敗を数える",
        body: "連続失敗の記録",
        parentLocalId: "e1",
      },
    ],
  };
}

export function createdRun(): CreatedRun {
  return {
    runId: 7,
    createdAt: "2026-08-05T10:00:00Z",
    items: [
      // 解釈結果と同じ本文で作られる。作成後もそのまま読める（ADR 0022）。
      {
        itemId: "PVTI_1",
        itemDatabaseId: 201,
        kind: "epic",
        title: "ログイン基盤",
        body: "入口をまとめる",
        localId: "e1",
        action: "created",
        confirmed: true,
      },
      {
        itemId: "PVTI_2",
        itemDatabaseId: 202,
        kind: "issue",
        title: "メールとパスワードでログインする",
        body: "フォームと検証",
        localId: "i1",
        parentLocalId: "e1",
        action: "created",
        confirmed: true,
      },
      {
        itemId: "PVTI_3",
        itemDatabaseId: 203,
        kind: "issue",
        title: "ログイン失敗を数える",
        body: "連続失敗の記録",
        localId: "i2",
        parentLocalId: "e1",
        action: "created",
        confirmed: true,
      },
    ],
  };
}

/**
 * 生成された図のドラフト（ADR 0041）。
 *
 * **変換できる mermaid にしてある。** 置ける形かどうかを決めるのは変換器なので、
 * ここに置けないものを書くと、置く流れの spec が別の理由で落ちる。
 */
export function diagramDraft(): DiagramDraft {
  return {
    kind: "todo",
    mermaid: "flowchart TD\n  A[受注] --> B[出荷]",
    turnsRemaining: 9,
  };
}

/** 素直に全部成功する状態。個別のテストが必要なところだけ書き換える。 */
export function baseMock(): ApiMock {
  const detail = board();
  return {
    boards: [summarize(detail)],
    details: { [detail.id]: detail },
    // 既定のボードに貼った画像は無い。画像を見る spec だけが足す。
    files: {},
    saveRequests: [],
    premiseRequests: [],
    annotations: { [detail.id]: annotations() },
    // 既定では消えた注釈は無い。ふつうはこちらなので、出す spec だけが足す。
    detached: {},
    interpret: { status: 200, body: interpretation() },
    interpretRequests: [],
    interpretJobRunning: false,
    interpretJobError: null,
    jobDiscards: [],
    createRequests: [],
    diagramDraft: { status: 200, body: diagramDraft() },
    diagramRequests: [],
    diagramJobRunning: false,
    diagramJobDiscards: [],
    createItems: { status: 201, body: createdRun() },
    // 既定は認証を設定していない構成。ログインの導線を見る spec だけが
    // 書き換える。
    // 既定は全部そろった構成。未設定の見せ方を確かめる spec だけが落とす。
    // **MCP の接続だけは既定で扱えない**（`connections` を持たないので口も
    // 503）。認証を設定した構成でしか出ないもので、扱う spec が
    // `withConnections` で両方を立てる。
    capabilities: {
      status: 200,
      body: {
        interpretation: true,
        diagramDraft: true,
        creation: true,
        mcpConnections: false,
      },
    },
    session: { status: 200, body: { authRequired: false, authenticated: false } },
    login: { status: 200, body: { authorizeUrl: AUTHORIZE_URL } },
    repositories: { status: 200, body: repositories() },
    projects: {
      "acme/web": { status: 200, body: projects() },
      "acme/api": { status: 200, body: [] },
    },
  };
}

/**
 * 認証を設定した構成のモック。既定は未ログインなので、ログイン画面が出る。
 *
 * **spec ごとに組まない。** 未ログインを作るのは `session` を 1 つ差し替える
 * だけだが、何箇所にも書くと `SessionStatus` が変わった日に一部だけ古くなる。
 */
/**
 * 保存のあとに、その注釈の解釈の入力（文字側）が変わったことにする（ADR 0123）。
 *
 * 実物は保存したシーンから入力の要約を作り直す。モックは spec が決めた一覧を
 * 持ち回る（`annotationsFollowSave` の説明）ので、描き変えたことを表すには
 * 保存の前にここで書き換える。書き換えなければ、保存しても入力は変わらない。
 */
export function changeInterpretationInput(mock: ApiMock, annotationId: string): void {
  const list = mock.annotations[BOARD_ID] ?? [];
  const target = list.find((a) => a.id === annotationId);
  if (!target) throw new Error(`注釈 ${annotationId} がモックの一覧に無い`);
  mock.annotations[BOARD_ID] = list.map((a) =>
    a.id === annotationId
      ? { ...a, interpretationInput: `${a.interpretationInput}-changed` }
      : a,
  );
}

export function authRequiredMock(): ApiMock {
  const mock = baseMock();
  mock.session = { status: 200, body: signedOut() };
  return mock;
}

/**
 * `changed` の注釈で、LLM が前回ぶんとの対応づけを返した解釈（ADR 0026）。
 *
 * `i1` は前回の `PVTI_old` を書き換え、`i2` は新しく作る。前回ぶんの
 * `PVTI_kept` はどこからも指されないので取り残しになる。
 *
 * **spec ごとに書かない。** 同じ筋書きを 2 箇所で組むと、片方だけ直したときに
 * 食い違う。
 */
export function matchedInterpretationMock(): ApiMock {
  const mock = baseMock();

  mock.annotations[BOARD_ID] = (mock.annotations[BOARD_ID] ?? []).map((a) =>
    a.id !== ANNOTATION_IDS.changed
      ? a
      : {
          ...a,
          items: [
            {
              itemId: "PVTI_old",
              kind: "issue",
              title: "セッションの有効期限",
              body: "",
              localId: "i9",
              action: "created",
              confirmed: true,
            },
            {
              itemId: "PVTI_kept",
              itemDatabaseId: 88,
              kind: "issue",
              title: "触らないほう",
              body: "",
              localId: "i8",
              action: "created",
              confirmed: true,
            },
          ],
        },
  );

  mock.interpret = {
    status: 200,
    body: {
      summary: "前回の続きとして読みました。",
      contentHash: "sha256:e2e",
      context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      items: [
        {
          localId: "i1",
          kind: "issue",
          title: "セッションの有効期限を延ばす",
          body: "書き直した本文",
          previousItemId: "PVTI_old",
        },
        { localId: "i2", kind: "issue", title: "新しく足す issue", body: "" },
      ],
    },
  };

  return mock;
}

/**
 * `matchedInterpretationMock` の更新先（`PVTI_old`）が、etoki が書いたあとに
 * GitHub で直されていたときの 409（ADR 0125）。サーバーは何も書かずに止め、
 * 直された項目の GitHub のいまの内容と版を返す。
 */
export function editedOnGitHubConflict(version = "v-github-1"): CreationConflict {
  return {
    error: "etoki: draft issue was edited on GitHub: PVTI_old",
    code: "edited_on_github",
    editedItems: [
      {
        itemId: "PVTI_old",
        title: "セッションの有効期限",
        body: "GitHub で足した受け入れ条件",
        version,
      },
    ],
  };
}

/**
 * `matchedInterpretationMock` の更新先（`PVTI_old`）が、GitHub で issue に
 * 変換されたか消されていたときの 409（#434）。サーバーは何も書かずに止め、
 * どの更新先がどうなっていたかを返す。
 */
export function unavailableConflict(
  reason: UnavailableReason = "converted",
): CreationConflict {
  return {
    error: "etoki: draft issue to update was converted or deleted on GitHub: PVTI_old",
    code: "draft_unavailable",
    unavailableItems: [{ itemId: "PVTI_old", reason }],
  };
}

/**
 * 前回作った epic のタイトルが、今回の絵解きで変わる筋書き（#298）。
 *
 * 前回は epic「ログイン基盤」（`PVTI_epic`）と、その子の issue（`PVTI_child`）を
 * 作った。今回の絵解きは epic を「認証基盤」に書き換え、子も更新の候補にする。
 * 子の選択を外すと、子は今回送られず、GitHub の Parent が「ログイン基盤」を
 * 指したまま残る。
 */
export function renamedEpicMock(): ApiMock {
  const mock = baseMock();

  mock.annotations[BOARD_ID] = (mock.annotations[BOARD_ID] ?? []).map((a) =>
    a.id !== ANNOTATION_IDS.changed
      ? a
      : {
          ...a,
          items: [
            {
              itemId: "PVTI_epic",
              kind: "epic",
              title: "ログイン基盤",
              body: "",
              localId: "e9",
              action: "created",
              confirmed: true,
            },
            {
              itemId: "PVTI_child",
              kind: "issue",
              title: "パスワード再設定",
              body: "",
              localId: "i9",
              parentLocalId: "e9",
              action: "created",
              confirmed: true,
            },
          ],
        },
  );

  mock.interpret = {
    status: 200,
    body: {
      summary: "前回の続きとして読みました。",
      contentHash: "sha256:e2e",
      context: { premise: "", otherItems: [], omittedOtherItems: 0 },
      items: [
        {
          localId: "e1",
          kind: "epic",
          title: "認証基盤",
          body: "",
          previousItemId: "PVTI_epic",
        },
        {
          localId: "i1",
          kind: "issue",
          title: "パスワード再設定",
          body: "",
          parentLocalId: "e1",
          previousItemId: "PVTI_child",
        },
      ],
    },
  };

  return mock;
}

/** MCP のクライアントの戻り先（同意したあとに遷移する先）。 */
export const CONSENT_REDIRECT_URI = "http://127.0.0.1:33418/callback";

/**
 * `/oauth/authorize` が運んでくる要求。**画面は中を読まない**ので、値は
 * 何でもよいが、実物と同じ形にしておく。
 */
export const CONSENT_REQUEST = new URLSearchParams({
  response_type: "code",
  client_id: "client-1",
  redirect_uri: CONSENT_REDIRECT_URI,
  code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  code_challenge_method: "S256",
  scope: "read",
  state: "st-1",
}).toString();

/** 同意の画面の URL。`/oauth/authorize` が転送してくる先と同じ形。 */
export const CONSENT_PATH = `/?${new URLSearchParams({ authorize: CONSENT_REQUEST }).toString()}`;

/** 自分の接続 2 件。動的登録と、URL で名乗ったクライアント。 */
export function oauthGrants(): OAuthGrant[] {
  return [
    {
      id: "grant-1",
      clientId: "client-1",
      clientName: "Claude Code",
      scope: "read",
      createdAt: "2026-10-01T09:00:00Z",
      lastUsedAt: "2026-10-09T08:00:00Z",
    },
    {
      id: "grant-2",
      clientId: "https://client.example/oauth/metadata.json",
      clientName: "Example Agent",
      scope: "read",
      createdAt: "2026-10-05T09:00:00Z",
      lastUsedAt: "2026-10-05T10:00:00Z",
    },
  ];
}

/**
 * ログインした構成で、MCP の接続を扱えるようにする（ADR 0076）。
 *
 * **capabilities と口を一緒に立てる。** 片方だけだと、実物では起きない
 * 組み合わせになる（`ApiMock.capabilities` の約束）。
 */
export function withConnections(mock: ApiMock): ApiMock {
  mock.session = { status: 200, body: signedIn() };
  if ("interpretation" in mock.capabilities.body) {
    mock.capabilities = {
      status: 200,
      body: { ...mock.capabilities.body, mcpConnections: true },
    };
  }
  mock.connections = {
    authorization: {
      status: 200,
      body: {
        clientId: "client-1",
        clientName: "Claude Code",
        clientIdIsUrl: false,
        redirectUri: CONSENT_REDIRECT_URI,
        scope: "read",
      },
    },
    authorizationQueries: [],
    decision: {
      status: 200,
      body: { redirectTo: `${CONSENT_REDIRECT_URI}?code=c1&state=st-1` },
    },
    decisions: [],
    grants: oauthGrants(),
    revoked: [],
  };
  return mock;
}
