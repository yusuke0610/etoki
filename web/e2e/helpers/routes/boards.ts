import type { Page } from "@playwright/test";

import type {
  BoardAccess,
  BoardDeletion,
  BoardDetail,
  BoardListEntry,
  BoardTarget,
  BoardTargetDisplay,
  BoardWithFiles,
  ErrorResponse,
  SaveSceneRequest,
  SaveSceneResponse,
  SetPremiseRequest,
} from "../../../src/api/types";

import type { ApiMock } from "../api";
import { annotationsOfScene, emptyScene, listEntry, summarize } from "../boardData";
import { githubUnset } from "./github";
import { boardIdOf, json } from "./respond";

/**
 * ボードの背景の長さの上限（`usecase.MaxPremiseRunes`、ADR 0093）。
 *
 * **画面は上限を持たない**（サーバーだけが持つ、ADR 0038）。ここに置くのは、
 * モックがサーバーと同じ判定で 413 を返すため。
 */
const PREMISE_LIMIT = 4000;

/**
 * ボードそのもの（一覧・作成・取得・改名・背景・削除）と、シーンの保存・作成先・
 * 権限。
 */
export async function installBoardRoutes(page: Page, mock: ApiMock): Promise<void> {
  let issued = 0;

  // 新しいボードは作成先を持って生まれる。作成先を選ばないと作れない
  // （ADR 0017）。GitHub が未設定の構成だけは、選ばずに作れる（ADR 0090）。
  /**
   * 作成のリクエストからボードを組み立てる。
   *
   * **送られてきたシーンをそのまま返す。** ひな形から作ったボードは、開いた
   * ときにその絵が出ていなければ「作れた」と言えない。空のシーンに固定すると、
   * シーンを送り忘れていても緑になる。
   */
  const newBoard = (name: string, target: BoardTarget, scene?: string): BoardDetail => {
    issued += 1;
    return {
      id: `board-new-${issued}`,
      name,
      createdAt: "2026-08-05T10:00:00Z",
      updatedAt: "2026-08-05T10:00:00Z",
      scene: scene ?? emptyScene(),
      repositoryOwner: target.repositoryOwner,
      repositoryName: target.repositoryName,
      projectId: target.projectId,
      // 表示用の値は任意（ADR 0019 / 0025）。送ってこなければ「知らない」で
      // 残り、リンクはリポジトリの Projects へ落ちる。
      projectNumber: target.projectNumber ?? 0,
      projectTitle: target.projectTitle ?? "",
      projectUrl: target.projectUrl ?? "",
      // 作った時点の背景は空（ADR 0093）。作成の口は背景を受け取らない。
      premise: "",
      targetLocked: false,
      sceneOverLimit: false,
    };
  };

  await page.route(
    (url) => url.pathname === "/api/boards",
    async (route) => {
      if (route.request().method() === "POST") {
        const req = route.request().postDataJSON() as {
          name: string;
          scene?: string;
        } & Partial<BoardTarget>;
        // **作成先の判定はサーバーと同じにする**（ADR 0017 / 0090）。省けるのは
        // GitHub が未設定の構成で、3 つとも省いたときだけ。モックだけが緩いと、
        // GitHub のある構成で作成先を送り忘れても緑になる。
        const target = {
          repositoryOwner: req.repositoryOwner ?? "",
          repositoryName: req.repositoryName ?? "",
          projectId: req.projectId ?? "",
          projectNumber: req.projectNumber,
          projectTitle: req.projectTitle,
          projectUrl: req.projectUrl,
        };
        const selected =
          target.repositoryOwner !== "" &&
          target.repositoryName !== "" &&
          target.projectId !== "";
        // 表示用の 3 つは、送らなかったのとゼロ値を送ったのを区別しない。サーバーは
        // 生成型の値で受けるので、どちらもゼロ値の作成先になる。
        const omitted =
          target.repositoryOwner === "" &&
          target.repositoryName === "" &&
          target.projectId === "" &&
          (target.projectNumber ?? 0) === 0 &&
          (target.projectTitle ?? "") === "" &&
          (target.projectUrl ?? "") === "";
        if (!selected && !(githubUnset(mock) && omitted)) {
          await json(route, 400, {
            code: "invalid_input",
            error: "repository and project are required",
          } satisfies ErrorResponse);
          return;
        }
        const board = newBoard(req.name, target, req.scene);
        mock.boards = [summarize(board), ...mock.boards];
        mock.details[board.id] = board;
        // **保存されたシーンから注釈を立てる。** サーバーは保存済みシーンを
        // 読んで状態を返す（`internal/CLAUDE.md` の 3 状態のデータフロー）ので、
        // ひな形つきで作ったボードは開いた時点で注釈を 1 つ持つ。空に固定すると、
        // ひな形が注釈になっていなくても緑になる。
        mock.annotations[board.id] ??= annotationsOfScene(board.scene);
        mock.detached[board.id] ??= [];
        await json(route, 201, board);
        return;
      }

      if (mock.boardsError) {
        await json(route, mock.boardsError.status, mock.boardsError.body);
        return;
      }
      // **型を通す。** `json` の本文は `unknown` なので、ここで締めないと契約に
      // 足したフィールドを読めないボードの枝だけが書き忘れたまま通る。
      const entries: BoardListEntry[] = mock.boards.map((b) => {
        const entry = listEntry(
          b,
          mock.annotations[b.id] ?? [],
          mock.detached[b.id] ?? [],
        );
        // シーンを読めないボードでも、届いたか分からない書き込みは数える
        // （#442）。出どころがシーンではないので、件数と一緒に諦めない。
        return mock.unreadableCounts?.includes(b.id)
          ? { ...entry, annotationCounts: null }
          : entry;
      });
      await json(route, 200, entries);
    },
  );

  await page.route(
    (url) => /^\/api\/boards\/[^/]+$/.test(url.pathname),
    async (route) => {
      const method = route.request().method();
      // 取得と改名と削除だけを受ける。何でも受けると、フロントが契約と違う
      // メソッドで叩いていても緑になる。
      if (method !== "GET" && method !== "PATCH" && method !== "DELETE") {
        await route.fallback();
        return;
      }

      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (!detail) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      if (method === "GET") {
        // 画像を返すのは開く口だけ（ADR 0074）。改名の応答には載せない。
        await json(route, 200, {
          ...detail,
          files: mock.files[id] ?? {},
        } satisfies BoardWithFiles);
        return;
      }

      if (method === "DELETE") {
        if (mock.deleteError) {
          await json(route, mock.deleteError.status, mock.deleteError.body);
          return;
        }

        // **本当に消す。** 204 を返すだけのモックにすると、一覧を引き直して
        // いないフロントでも緑になる（ADR 0042）。
        delete mock.details[id];
        delete mock.annotations[id];
        delete mock.detached[id];
        delete mock.deletion?.[id];
        mock.boards = mock.boards.filter((b) => b.id !== id);
        await route.fulfill({ status: 204, body: "" });
        return;
      }

      if (mock.renameError) {
        await json(route, mock.renameError.status, mock.renameError.body);
        return;
      }

      const req = route.request().postDataJSON() as { name?: string };
      const name = (req.name ?? "").trim();
      if (name === "") {
        await json(route, 400, {
          code: "invalid_input",
          error: "name is required",
        } satisfies ErrorResponse);
        return;
      }

      // **版は動かさない**（ADR 0020）。動かすモックにすると、改名のあとに
      // 保存が 409 になる実装でも E2E が緑のままになる。
      const next: BoardDetail = { ...detail, name };
      mock.details[id] = next;
      mock.boards = mock.boards.map((b) => (b.id === id ? summarize(next) : b));
      await json(route, 200, next);
    },
  );

  // ボードの背景（ADR 0093）。**判定はサーバーと同じ順にする。** 長さ（入力だけで
  // 決まる）→ 照合。照合を素通しにすると、フロントが基準を送っていなくても、
  // 古い基準を送り続けていても緑になる。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/premise$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "PUT") {
        await route.fallback();
        return;
      }

      // 断るものも積む。基準に何を送ったかは、断られた保存と次の保存で比べる。
      const req = route.request().postDataJSON() as Partial<SetPremiseRequest>;
      mock.premiseRequests.push(req as SetPremiseRequest);

      if (mock.premiseError) {
        await json(route, mock.premiseError.status, mock.premiseError.body);
        return;
      }

      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (!detail) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      if (typeof req.premise !== "string" || typeof req.basePremise !== "string") {
        await json(route, 400, {
          code: "invalid_input",
          error: "premise and basePremise are required",
        } satisfies ErrorResponse);
        return;
      }

      // 改行を揃え、前後の空白を落としてから長さを見る（`normalizePremise`）。
      // 数えるのは文字（コードポイント）で、UTF-16 の単位ではない。
      const premise = req.premise.replace(/\r\n?/g, "\n").trim();
      if ([...premise].length > PREMISE_LIMIT) {
        await json(route, 413, {
          code: "premise_too_large",
          error: `premise has ${[...premise].length} characters, limit is ${PREMISE_LIMIT}`,
        } satisfies ErrorResponse);
        return;
      }
      if (req.basePremise !== detail.premise) {
        await json(route, 409, {
          code: "premise_conflict",
          error: "premise changed since editing began",
        } satisfies ErrorResponse);
        return;
      }

      // **版は動かさない**（ADR 0092）。改名と同じで、動かすモックにすると、
      // 背景の書き換えのあとに保存が 409 になる実装でも E2E が緑のままになる。
      const next: BoardDetail = { ...detail, premise };
      mock.details[id] = next;
      await json(route, 200, next);
    },
  );

  // 権限はボードの取得とは別に訊かれる。GitHub が未設定・不通でもボードは
  // 開ける必要があるため（ADR 0017）。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/access$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }

      const id = boardIdOf(route);
      const configured = mock.access?.[id];
      if (configured) {
        await json(route, configured.status, configured.body);
        return;
      }

      // サーバーは、無いボードに 404 を返す（ErrBoardNotFound）。ここで 200 を補うと、違う ID で権限を引く画面の
      // 誤りを E2E が見逃す。
      if (!mock.details[id]) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      await json(route, 200, { projectAccess: "unknown" } satisfies BoardAccess);
    },
  );

  // 削除で失われるものは、削除とは別の口で引く。押す前に見せるためのもの
  // なので、削除の応答に混ぜられない（ADR 0042）。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/deletion$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }

      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (!detail) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      const reply = mock.deletion?.[id];
      if (reply) {
        await json(route, reply.status, reply.body);
        return;
      }
      await json(route, 200, {
        recordedItemCount: 0,
        unconfirmedWriteCount: 0,
      } satisfies BoardDeletion);
    },
  );

  // 保存は版を照合する。素通しにすると、フロントが基準を送っていなくても、
  // 古い基準を送り続けていても E2E は緑のまま通り、2 回目の保存が実物で初めて
  // 落ちる（ADR 0020）。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/scene$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "PUT") {
        await route.fallback();
        return;
      }

      // 断るものも積む。失敗した保存で何を送ったかも、次の保存と比べる材料になる。
      const req = route.request().postDataJSON() as Partial<SaveSceneRequest>;
      mock.saveRequests.push(req as SaveSceneRequest);

      if (mock.saveSceneError) {
        await json(route, mock.saveSceneError.status, mock.saveSceneError.body);
        return;
      }

      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (!detail) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      // 基準が無いのは「古い」ではなく「契約から外れている」。サーバーは 400 を
      // 返すので、モックも同じにする。409 に混ぜると、フロントが必須項目を
      // 落としても衝突のテストが通ってしまう。
      if (typeof req.baseUpdatedAt !== "string" || req.baseUpdatedAt === "") {
        await json(route, 400, {
          code: "invalid_input",
          error: "baseUpdatedAt is required",
        } satisfies ErrorResponse);
        return;
      }
      if (typeof req.scene !== "string") {
        await json(route, 400, {
          code: "invalid_input",
          error: "scene is required",
        } satisfies ErrorResponse);
        return;
      }

      // 画像はシーンとは別に送る（ADR 0074）。シーンに入れて送ってきたら
      // 実物と同じく 400。受け付けると、画像を抜き忘れたフロントでも緑になる。
      const scene = JSON.parse(req.scene) as {
        elements?: { isDeleted?: boolean; fileId?: string | null }[];
        files?: Record<string, unknown> | null;
      };
      if (Object.keys(scene.files ?? {}).length > 0) {
        await json(route, 400, {
          code: "invalid_input",
          error: "scene must not carry pasted images; send them as files",
        } satisfies ErrorResponse);
        return;
      }

      // 参照の規則は実物と同じ（`testdata/file-reference-rule.json`）。
      const referenced = new Set(
        (scene.elements ?? [])
          .filter(
            (el) => !el.isDeleted && typeof el.fileId === "string" && el.fileId !== "",
          )
          .map((el) => el.fileId as string),
      );
      // 送った画像は、シーンが参照していて、自分の ID を名乗っていなければ
      // ならない。実物はどちらも 400 で弾くので、モックも弾く。通すと、参照して
      // いない画像まで送るフロントでも緑になる。
      for (const [fileId, data] of Object.entries(req.files ?? {})) {
        const named = (JSON.parse(data) as { id?: unknown }).id;
        if (!referenced.has(fileId) || named !== fileId) {
          await json(route, 400, {
            code: "invalid_input",
            error: `file ${fileId} is not referenced by the scene or misnamed`,
          } satisfies ErrorResponse);
          return;
        }
      }

      if (req.baseUpdatedAt !== detail.updatedAt) {
        await json(route, 409, {
          code: "scene_conflict",
          error: "別のタブか端末で先に保存されています",
        } satisfies ErrorResponse);
        return;
      }

      // 送られた画像を足し、シーンから外れた画像を消す。**送らなかった画像を
      // 消さない。** 消すモックにすると、毎回送り直すフロントでしか緑にならない。
      const held = { ...(mock.files[id] ?? {}), ...(req.files ?? {}) };
      for (const fileId of Object.keys(held)) {
        if (!referenced.has(fileId)) delete held[fileId];
      }
      mock.files[id] = held;

      // 版を進める。据え置くと、基準を更新し損ねたフロントでも保存し続けられて
      // しまい、照合が効いているように見えるだけになる。
      const next: BoardDetail = {
        ...detail,
        scene: req.scene,
        // 実 API は上限を超えるシーンの保存を拒むので、保存に通ったシーンは
        // 上限内。据え置くと、開き直しても警告が消えない食い違いが残る。
        sceneOverLimit: false,
        updatedAt: new Date(Date.parse(detail.updatedAt) + 1000).toISOString(),
      };
      mock.details[id] = next;
      mock.boards = mock.boards.map((b) => (b.id === id ? summarize(next) : b));
      if (mock.annotationsFollowSave)
        mock.annotations[id] = annotationsOfScene(req.scene);
      if (mock.dropSaveResponse) {
        await route.abort("connectionreset");
        return;
      }
      await json(route, 200, {
        updatedAt: next.updatedAt,
        fileIds: Object.keys(held).sort(),
      } satisfies SaveSceneResponse);
    },
  );

  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/target$/.test(url.pathname),
    async (route) => {
      // メソッドが違うものは捕まえず、キャッチオールの 500 に落とす。何でも
      // 受けると、フロントが契約と違うメソッドで叩いていても緑になる。
      if (route.request().method() !== "PUT") {
        await route.fallback();
        return;
      }

      if (mock.setTargetError) {
        await json(route, mock.setTargetError.status, mock.setTargetError.body);
        return;
      }

      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (!detail) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      const target = route.request().postDataJSON() as BoardTarget;
      // **版は動かさない**（ADR 0092）。改名と同じで、動かすモックにすると、
      // 作成先の設定のあとに保存が 409 になる実装でも E2E が緑のままになる。
      const next: BoardDetail = {
        ...detail,
        ...target,
        // 表示用の値は任意なので、送られてこなければ「知らない」に落とす。
        // **spread に任せない。** 送られてこないキーは上書きされないので、
        // 前の作成先の値が残る。サーバーは空文字で保存するので、モックだけが
        // 前の Project を指し続けることになる（ADR 0012）。
        projectNumber: target.projectNumber ?? 0,
        projectTitle: target.projectTitle ?? "",
        projectUrl: target.projectUrl ?? "",
      };
      mock.details[id] = next;
      mock.boards = mock.boards.map((b) => (b.id === id ? summarize(next) : b));
      await json(route, 200, next);
    },
  );

  // 表示名だけを取り直す口（ADR 0037）。**作成先そのものは動かさない。**
  // ここで動かせるようにすると、サーバーが固定している値をモックだけが
  // 書き換えられることになり、固定の意味が E2E から消える。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/target\/display$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "PUT") {
        await route.fallback();
        return;
      }

      if (mock.refreshTargetDisplayError) {
        const reply = mock.refreshTargetDisplayError;
        await json(route, reply.status, reply.body);
        return;
      }

      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (!detail) {
        await json(route, 404, {
          code: "not_found",
          error: "not found",
        } satisfies ErrorResponse);
        return;
      }

      const display = route.request().postDataJSON() as BoardTargetDisplay;
      if (display.projectId !== detail.projectId) {
        await json(route, 409, {
          code: "target_mismatch",
          error: "etoki: board target does not match",
        } satisfies ErrorResponse);
        return;
      }

      // **版は動かさない**（ADR 0092）。上の作成先の設定と同じ理由。
      const next: BoardDetail = {
        ...detail,
        projectNumber: display.projectNumber ?? 0,
        projectTitle: display.projectTitle ?? "",
        projectUrl: display.projectUrl ?? "",
      };
      mock.details[id] = next;
      mock.boards = mock.boards.map((b) => (b.id === id ? summarize(next) : b));
      await json(route, 200, next);
    },
  );
}
