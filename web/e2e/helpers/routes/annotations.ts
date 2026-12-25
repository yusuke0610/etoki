import { createHash } from "node:crypto";

import type { Page } from "@playwright/test";

import type {
  BoardAnnotations,
  CreationProgress,
  Interpretation,
  InterpretationResult,
  InterpretationJob,
  InterpretRequest,
  UnconfirmedResolutionRequest,
} from "../../../src/api/types";

import type { ApiMock } from "../api";
import { boardIdOf, json } from "./respond";

/** 注釈の状態と、注釈ごとの解釈・作成・実行の履歴。 */
export async function installAnnotationRoutes(page: Page, mock: ApiMock): Promise<void> {
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/annotations$/.test(url.pathname),
    async (route) => {
      const id = boardIdOf(route);
      // **応答は 1 つ。** サーバーは畳み込みをボード全体で引いており、シーンに
      // 残っていないぶんも同じ問い合わせで返る（#111）。
      const body: BoardAnnotations = {
        annotations: mock.annotations[id] ?? [],
        detached: mock.detached[id] ?? [],
      };
      await json(route, 200, body);
    },
  );

  // 実行の履歴（ADR 0007）。畳み込み（注釈の items）とは別の口。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/runs$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }

      const annotationId = new URL(route.request().url()).pathname.split("/")[5] ?? "";
      const reply = mock.runs?.[annotationId] ?? { status: 200, body: [] };
      await json(route, reply.status, reply.body);
    },
  );

  // 届いたか分からない書き込みを確かめた結果（ADR 0126）。**GitHub は引かない**
  // ので、在った作成の item はモックが名乗る。行が無い・もう解けた行は 404
  // （実物と同じ）。
  await page.route(
    (url) =>
      /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/unconfirmed\/[^/]+\/resolution$/.test(
        url.pathname,
      ),
    async (route) => {
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }
      const segments = new URL(route.request().url()).pathname.split("/");
      const boardId = segments[3] ?? "";
      const annotationId = segments[5] ?? "";
      const recordId = Number(segments[7]);
      const body = (route.request().postDataJSON() ?? {}) as UnconfirmedResolutionRequest;
      (mock.resolutionRequests ??= []).push({ annotationId, recordId, body });

      if (mock.resolveUnconfirmedError) {
        await json(
          route,
          mock.resolveUnconfirmedError.status,
          mock.resolveUnconfirmedError.body,
        );
        return;
      }
      const outcome = resolveIn(mock, boardId, annotationId, recordId, body);
      if (outcome !== "ok") {
        await json(
          route,
          outcome === "missing" ? 404 : 400,
          outcome === "missing"
            ? { code: "not_found", error: "not found" }
            : { code: "invalid_input", error: "invalid resolution" },
        );
        return;
      }
      await route.fulfill({ status: 204 });
    },
  );

  // 解釈は始めるのと受け取るのが別のリクエスト（ADR 0085）。始めたジョブは
  // ここで覚え、取りに来たら `mock.interpret` の応答で終わらせる。
  // サーバーと同じく、ジョブはボードで絞る。始めたときのボードを控える。
  //
  // ジョブが読んだ入力の要約（ADR 0123）は、始めた時点の注釈の状態の値を控える。
  // 実物も同じ保存済みシーンから両方を作る。入力が変わった保存を表すには、spec が
  // `mock.annotations` の `interpretationInput` を書き換える。
  //
  // **終わったジョブは、終わったときの答えを持ち続ける**（ADR 0148）。毎回
  // `mock.interpretJobRunning` から組むと、あとで立てたときに、前に終わったジョブまで
  // 走っていることになる。
  type MockJob = {
    boardId: string;
    annotationId: string;
    interpretationInput: string;
    imageDigest?: string;
    /** 始めた時点で、この注釈から作った回数。増えていれば結果はもう使えない。 */
    created: number;
    startedAt: string;
    finished?: Pick<InterpretationJob, "status" | "result" | "error">;
  };
  const jobs = new Map<string, MockJob>();
  let seq = 0;
  const createdCount = new Map<string, number>();
  const createdOf = (boardId: string, annotationId: string) =>
    createdCount.get(`${boardId}/${annotationId}`) ?? 0;
  const inputOf = (boardId: string, annotationId: string) =>
    mock.annotations[boardId]?.find((a) => a.id === annotationId)?.interpretationInput;
  const jobOf = (id: string, job: MockJob, withResult: boolean): InterpretationJob => {
    if (!job.finished && !mock.interpretJobRunning) {
      job.finished =
        mock.interpretJobError !== null
          ? { status: "failed", error: mock.interpretJobError }
          : // 2xx のときだけジョブが作られるので、本文は解釈の結果。
            { status: "succeeded", result: mock.interpret.body as InterpretationResult };
    }
    const { result, ...rest } = job.finished ?? { status: "running" as const };
    return {
      id,
      annotationId: job.annotationId,
      interpretationInput: job.interpretationInput,
      imageDigest: job.imageDigest,
      startedAt: job.startedAt,
      // 実物と同じ 2 つの条件（`InterpretationJobs.markOutdated`）。
      outdated:
        rest.status === "succeeded" &&
        (inputOf(job.boardId, job.annotationId) !== job.interpretationInput ||
          createdOf(job.boardId, job.annotationId) !== job.created),
      ...rest,
      ...(withResult && result ? { result } : {}),
    };
  };

  // 末尾一致にしない。パスを間違えても一致してしまい、契約から外れた呼び出しが
  // 緑のまま通る。取りこぼしはキャッチオールが 500 で拾う。
  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/interpret$/.test(url.pathname),
    async (route) => {
      // POST 以外は捕まえず、キャッチオールの 500 に落とす。何でも受けると、
      // フロントが契約と違うメソッドで叩いていても緑になる。
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }

      mock.interpretRequests.push(
        (route.request().postDataJSON() ?? {}) as InterpretRequest,
      );
      // 始める時点で弾かれる失敗（429 など）は、そのまま返す。
      if (mock.interpret.status < 200 || mock.interpret.status >= 300) {
        await json(route, mock.interpret.status, mock.interpret.body);
        return;
      }

      const segments = new URL(route.request().url()).pathname.split("/");
      const boardId = segments[3] ?? "";
      const annotationId = segments[5] ?? "";
      // 実行中の同じ注釈には、新しく始めず走っているジョブを返す（実物と同じ）。
      let id = mock.interpretJobRunning
        ? [...jobs].find(
            ([, job]) =>
              !job.finished &&
              job.boardId === boardId &&
              job.annotationId === annotationId,
          )?.[0]
        : undefined;
      if (id === undefined) {
        const image = mock.interpretRequests.at(-1)?.image;
        seq += 1;
        id = `job-${seq}`;
        jobs.set(id, {
          boardId,
          annotationId,
          interpretationInput: inputOf(boardId, annotationId) ?? "",
          // 実物（`usecase.imageDigest`）と同じ計算。画面はいまのキャンバスの画像と
          // 比べるので、値まで揃える。
          imageDigest:
            image &&
            createHash("sha256")
              .update(`${image.mediaType}\n${image.data}`)
              .digest("hex"),
          created: createdOf(boardId, annotationId),
          startedAt: new Date(Date.UTC(2026, 9, 19, 9, seq - 1)).toISOString(),
        });
      }
      const job = jobs.get(id);
      if (!job) throw new Error(`ジョブ ${id} が無い`);
      await json(route, 202, {
        id,
        annotationId,
        interpretationInput: job.interpretationInput,
        imageDigest: job.imageDigest,
        status: "running",
        startedAt: job.startedAt,
        outdated: false,
      } satisfies InterpretationJob);
    },
  );

  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/interpretation-jobs$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const boardId = new URL(route.request().url()).pathname.split("/")[3] ?? "";
      await json(
        route,
        200,
        [...jobs]
          .filter(([, job]) => job.boardId === boardId)
          .map(([id, job]) => jobOf(id, job, false)),
      );
    },
  );

  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/interpretation-jobs\/[^/]+$/.test(url.pathname),
    async (route) => {
      const segments = new URL(route.request().url()).pathname.split("/");
      const id = segments[5] ?? "";
      const job = jobs.get(id);
      const method = route.request().method();

      if (method !== "GET" && method !== "DELETE") {
        await route.fallback();
        return;
      }
      // 知らない ID も別のボードのジョブも 404（実物の find と同じ）。
      if (job === undefined || job.boardId !== segments[3]) {
        await json(route, 404, { code: "not_found", error: "not found" });
        return;
      }
      if (method === "DELETE") {
        mock.jobDiscards.push(id);
        jobs.delete(id);
        await route.fulfill({ status: 204 });
        return;
      }
      await json(route, 200, jobOf(id, job, true));
    },
  );

  await page.route(
    (url) => /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/items$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "POST") {
        await route.fallback();
        return;
      }

      mock.createRequests.push((route.request().postDataJSON() ?? {}) as Interpretation);

      // **201 を返したら、そのボードの作成先を固定する**（ADR 0014）。実物は
      // run を記録したときにだけ 201 を返し、固定は run の有無で決まる。立てない
      // モックにすると、作ったあとに開き直したボードが実 API と違って選び直せる。
      const id = boardIdOf(route);
      const detail = mock.details[id];
      if (mock.createItems.status === 201 && detail) {
        mock.details[id] = { ...detail, targetLocked: true };
      }
      if (mock.createItems.status === 201) {
        const annotationId = new URL(route.request().url()).pathname.split("/")[5] ?? "";
        createdCount.set(`${id}/${annotationId}`, createdOf(id, annotationId) + 1);
      }
      await json(route, mock.createItems.status, mock.createItems.body);
    },
  );

  // 作成を待つあいだの件数（ADR 0150）。走っていなくても 200 を返す（実物と同じ）。
  await page.route(
    (url) =>
      /^\/api\/boards\/[^/]+\/annotations\/[^/]+\/items\/progress$/.test(url.pathname),
    async (route) => {
      if (route.request().method() !== "GET") {
        await route.fallback();
        return;
      }
      const reply = mock.creationProgress ?? {
        status: 200,
        body: { running: false, done: 0, total: 0 } satisfies CreationProgress,
      };
      await json(route, reply.status, reply.body);
    },
  );
}

/**
 * 確かめた結果を注釈の状態に写す（ADR 0126）。
 *
 * 在った作成は `items` に入り、在った更新は同じ `itemId` の中身を書いた内容に
 * 置き換える（実物は最新の確定した行で畳み込む）。無かったものは
 * `unconfirmedItems` から外れるだけ。在った作成の item ID はモックが名乗る
 * （実物は貼った URL から GitHub で引く）。
 *
 * **キャンバスに無い注釈は、どちらの一覧も空になったら返さない。** 実物は
 * 何も持たない注釈を一覧に載せない。
 *
 * **入力の弾き方はサーバーと同じにする**（`CreationService.ResolveUnconfirmed`）。
 * URL を添えてよいのは在った作成だけで、在った作成には URL が要る。緩くすると、
 * 画面が更新の行に URL を送っても緑になる。
 */
function resolveIn(
  mock: ApiMock,
  boardId: string,
  annotationId: string,
  recordId: number,
  body: UnconfirmedResolutionRequest,
): "ok" | "missing" | "invalid" {
  if (body.resolution !== "present" && body.resolution !== "absent") return "invalid";
  const lists = [mock.annotations[boardId] ?? [], mock.detached[boardId] ?? []];
  for (const list of lists) {
    const a = list.find((x) => x.id === annotationId);
    const row = a?.unconfirmedItems?.find((it) => it.recordId === recordId);
    if (!a || !row) continue;

    const takesUrl = body.resolution === "present" && row.itemId === "";
    if (takesUrl !== (body.itemUrl !== undefined && body.itemUrl !== ""))
      return "invalid";

    a.unconfirmedItems = a.unconfirmedItems?.filter((it) => it !== row);
    if (body.resolution === "present" && row.itemId === "") {
      a.items = [
        ...(a.items ?? []),
        {
          ...row,
          itemId: `PVTI_resolved_${recordId}`,
          itemDatabaseId: 4200 + recordId,
          confirmed: true,
        },
      ];
    } else if (body.resolution === "present") {
      // 更新が届いていた。同じ item の中身を書いた内容にする。
      const written = { ...row, confirmed: true };
      const items = a.items ?? [];
      a.items = items.some((it) => it.itemId === row.itemId)
        ? items.map((it) =>
            it.itemId === row.itemId
              ? { ...written, itemDatabaseId: it.itemDatabaseId }
              : it,
          )
        : [...items, written];
    }
    const detached = mock.detached[boardId] ?? [];
    if (
      detached.some((x) => x === a) &&
      (a.items ?? []).length === 0 &&
      (a.unconfirmedItems ?? []).length === 0
    ) {
      mock.detached[boardId] = detached.filter((x) => x !== a);
    }
    return "ok";
  }
  return "missing";
}
