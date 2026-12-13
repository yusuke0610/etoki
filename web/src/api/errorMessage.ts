/**
 * 失敗の `code` から、画面に出す日本語を引く層。
 *
 * **文言を持つのはここだけ。** 呼び出し側は「何をしようとしたか」だけを渡す。
 * 以前は各コンポーネントに日本語がべた書きで、同じ「取得できませんでした」が
 * 5 通りの書き方で存在していた。
 *
 * **サーバーの `error` は手掛かりであって利用者向けの文言ではない。** `etoki:
 * insufficient role` のような内部文言をそのまま出すと、利用者は次に何をすれば
 * よいか決められない。既定では畳んでおき、開けば見える形にする。
 *
 * **畳んで見せるのはサーバーが返した本文だけ。** 応答が返ってこなかったときの
 * 例外は console に固定する（`web/CLAUDE.md`）。
 */
import { MERMAID_MAX_TEXT_SIZE } from "../excalidraw/mermaid";
import { ACCEPTED_KINDS_LABEL, type PasteFailure } from "../excalidraw/mermaidPaste";
import { log } from "../app/logger";
import { ApiError } from "./boards";
import type { ErrorCode, ProjectFieldRequirement } from "./types";

/**
 * 作成に要るフィールドの、役割ごとの言い方（#292、ADR 0088）。
 *
 * **`project_field_missing` を言うための部品なので、失敗の文言を持つこの
 * モジュールに置く。** 押した後の文（全部を並べる）と、作成先を選んだときの
 * 文（足りないものだけを並べる）が同じ部品から組まれる。別々に書くと、同じ
 * 原因に 2 通りの言い方が残る（ADR 0030）。
 *
 * `Record` にすることが担保。役割は契約の enum なので、足して文言を書き忘れると
 * `tsc` が落ちる。種別の 2 つは選択肢の名前だけを持ち、フィールドの言い方は
 * `projectFieldsPhrase` が添える。**選択肢の epic / issue は書く。** 設定で
 * 変わらない etoki の語彙（ADR 0006）。フィールドの名前は書かない。
 */
const PROJECT_FIELD_PARTS: Record<ProjectFieldRequirement, string> = {
  kind_epic: "epic",
  kind_issue: "issue",
  parent: "親を表すテキストのフィールド",
};

/** 役割の全部。並びは `PROJECT_FIELD_PARTS` の並び（画面に出す順）。 */
const ALL_PROJECT_FIELDS = Object.keys(PROJECT_FIELD_PARTS) as ProjectFieldRequirement[];

/**
 * 役割の並びを 1 つの句にする。種別の選択肢は 1 つのフィールドにまとめて言う。
 *
 * 例: 「種別を表す単一選択のフィールド（選択肢 epic と issue）と、親を表す
 * テキストのフィールド」。
 */
function projectFieldsPhrase(fields: readonly ProjectFieldRequirement[]): string {
  const options = ALL_PROJECT_FIELDS.filter(
    (f) => f !== "parent" && fields.includes(f),
  ).map((f) => PROJECT_FIELD_PARTS[f]);

  const phrases: string[] = [];
  if (options.length > 0) {
    phrases.push(`種別を表す単一選択のフィールド（選択肢 ${options.join(" と ")}）`);
  }
  if (fields.includes("parent")) phrases.push(PROJECT_FIELD_PARTS.parent);

  return phrases.join("と、");
}

/**
 * 作成先を選んだときに、足りないフィールドを言う（ADR 0088）。
 *
 * **確かめた結果を判定に使わない。** 選ぶことは止めず、作成のときに止まることだけ
 * を言う。実際に止まるかは、作成のときに GitHub が返したもので決まる。
 */
export function missingProjectFieldsMessage(
  missing: readonly ProjectFieldRequirement[],
): string {
  return `この Project には、${projectFieldsPhrase(missing)}がありません。このまま選べますが、GitHub 側で作るまで draft issue の作成は止まります。`;
}

/**
 * code から利用者向けの文言を引く表。
 *
 * **`Record` にすることが担保。** `ErrorCode` は `api/openapi.yaml` からの
 * 生成物なので、契約に code を足して文言を書き忘れると `tsc` が落ちる
 * （`web/src/board/diagram/diagramLabels.ts` の `DIAGRAM_KIND_LABELS` と同じ形）。
 *
 * 書くのは**次に何をすればよいか**。同じステータスでも打ち手が違うから code を
 * 分けたのであって、原因の言い換えだけでは分けた意味が無い。
 */
export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  invalid_input: "送った内容に不備があります。",
  // `/api` の既定の上限を超える本文。**scene_too_large と言い分ける。**
  // あちらは貼った画像の話だが、こちらに当たるのは名前・作成先・作成の項目の
  // ような、本来その大きさに収まるもの。etoki の手前が JSON でない 413 で断った
  // ときもこれに読む（`boards.ts` の `request`、ADR 0120）。保存の場面では
  // `SAVE_MESSAGES` で言い換える。
  request_too_large: "送った内容が大きすぎます。量を減らして試してください。",
  login_required: "ログインが必要です。ログインし直してください。",
  // 403 は cross-site の拒否と直す場所が違う。畳まずに言い分ける。
  forbidden_project:
    "GitHub がこの Project への書き込みを拒みました。リポジトリの権限を確かめてください。",
  cross_site_rejected: "別のサイトからの操作として拒否されました。",
  not_found: "見つかりませんでした。消されたか、権限がありません。",
  // 409 はいくつもある。打ち手が全部違うので、ここが畳まれると画面は何も案内できない。
  scene_conflict:
    "別のタブか端末で先に保存されました。いまの内容を控えて、開き直してください。",
  target_locked: "作成先はもう変えられません。最初の draft issue を作ったためです。",
  target_mismatch: "作成先が変わっています。ボードを開き直してください。",
  content_hash_mismatch:
    "絵解きのあとにボードが変わりました。絵解きからやり直してください。",
  // 親に選んだ GitHub の epic（ADR 0134）も同じ code で返る。
  previous_item_unknown:
    "更新先か親の epic がこの絵のものではありません。絵解きからやり直してください。",
  // 確かめた結果で結ぼうとした item（ADR 0126）。**記録は何も変えていない**ことと、
  // 次にすることまで言う。
  item_already_recorded:
    "その item は、このボードの別の記録がすでに指しています。記録は変えていません。別の draft issue の URL を貼ってください。",
  // 解釈からやり直す話ではない（ADR 0125）。差分は項目ごとに出ているので、
  // 何をすればよいかだけを言う。
  edited_on_github:
    "GitHub で直された項目があります。項目ごとの差分を見て、上書きするか選択を外してから押し直してください。",
  // 変換後の issue は書き換えない（#434）。上書きでは通らない。出口は項目ごとに
  // 違う（送り終えた項目に「新しく作る」は無い）ので、ここでは選ばせ方を言わず、
  // 項目ごとの案内に任せる。
  draft_unavailable:
    "GitHub で issue に変換されたか消された項目があります。項目ごとの案内に従って選び直してから押し直してください。",
  // 選び直すのは親（ADR 0134）。書き換える相手が無くなった draft_unavailable とは
  // 打ち手が違う。
  parent_unavailable:
    "親に選んだ GitHub の epic が、issue に変換されたか消されています。親の epic を選び直してから押し直してください。",
  // 解釈のあとに作成が記録された（ADR 0122）。**ボードは変わっていない**ので
  // content_hash_mismatch の文に畳まない。何が作られたかを先に確かめさせる。
  creation_conflict:
    "この絵解きのあとに、別のタブか端末、または応答の届かなかった作成で、GitHub への作成が記録されました。GitHub にあるものを確かめてから、絵解きからやり直してください。",
  // 大きさで弾かれた。**上限に届くのはほぼ貼った画像なので、そこまで言い切る。**
  // 「ボードが大きすぎます」だけでは、描いたものを減らせと読めてしまう。
  scene_too_large:
    "貼った画像が大きすぎて保存できません。画像を減らすか、小さいものに貼り替えてください。",
  // ボードの背景（ADR 0093）。**シーンの衝突と言い分ける。** 読み直すのは
  // キャンバスではなく背景で、書きかけは捨てずに見比べてもらう。
  premise_conflict:
    "ほかの人が先にボードの背景を書き換えました。いまの背景と見比べてから、保存し直してください。",
  // 長さで弾かれた。上限の数値は書かない（サーバーだけが持つ、ADR 0038）。
  premise_too_large: "ボードの背景が長すぎて保存できません。短くしてください。",
  target_not_selected:
    "作成先が選ばれていません。リポジトリと Project を選んでください。",
  // 何を作ればよいかまで言う（#292）。足りないと分かるのは押したあとで、
  // 「フィールドがありません」だけでは GitHub 側で何を作るのかが読めない。
  // 何が要るかの言い方は `PROJECT_FIELD_PARTS` に置き、押す前の表示
  // （`missingProjectFieldsMessage`）と同じ部品から組む（ADR 0030 / 0088）。
  // **フィールドの名前は書かない。** 名前は設定で変わり、知っているのは起動の
  // 配線だけ（環境変数の名前を書かない ADR 0083 と同じ理由）。名前はサーバーの
  // 本文として「詳細」に出る。
  // 貼った URL の item を結べない（ADR 0126）。理由ごとに打ち手が違うので分ける。
  item_not_in_project:
    "作成先の Project にその item が見つかりません。作成先の Project で開いた draft issue の URL か確かめてください。記録は変えていません。",
  item_lookup_truncated:
    "作成先の Project の item が多く、途中までしか探せませんでした。その item が無いとは言えません。記録は変えていません。",
  item_not_draft_issue:
    "その item は draft issue ではありません。etoki が作るのは draft issue だけなので結べません。記録は変えていません。",
  project_field_missing: `作成先の Project に、${projectFieldsPhrase(ALL_PROJECT_FIELDS)}が要ります。GitHub 側で作ってから押し直せば、ボードはそのままで続けられます。フィールドの名前は詳細にあります。`,
  // LLM の呼び出しの失敗は打ち手で分ける（ADR 0087）。**どれも「絵解き」と
  // 言い切らない。** 図の生成でも同じ code が返る。
  // llm_unavailable は原因を名乗らなかった失敗の受け皿でもある（差し込んだ
  // 実装が名乗らない、認証、接続先の誤り）。鍵と接続に決めつけない。
  llm_unavailable:
    "LLM を呼び出せませんでした。API キー・接続先・モデルなどの設定を確かめてください。",
  // 向こうのコンテキスト長か出力の上限で切れた。頼み直しても同じところで切れる。
  // ローカル LLM の既定のコンテキスト長で起きやすい（README「ローカル LLM を使う」）。
  llm_truncated:
    "LLM の応答が途中で打ち切られました。ローカル LLM ならコンテキスト長か出力の上限を広げてください。そうでなければ、一度に頼む量を減らして試してください。",
  llm_refused:
    "LLM が応答を断りました。頼み方や、渡した内容（描いたもの・指示）を見直してください。",
  // 向こうが混んでいる。**rate_limited と言い分ける。** あちらは etoki 自身の
  // 上限で、こちらは LLM 側。5xx も含むので、続くなら向こうの状態を見る。
  // 途中で切れた接続もここに来る（既定のアダプタが混雑と名乗る、#444）。
  // 「一時的に応答できません」と「接続先の状態」がそれを含む。
  llm_overloaded:
    "LLM 側が混んでいるか、一時的に応答できません。時間をおいてから試してください。続くようなら接続先の状態を確かめてください。",
  // 1 回の呼び出しを待つ上限に当たった（#444、ADR 0104）。上限は etoki の設定で、
  // 何という名前で延ばすかはサーバーの本文（詳細）に出る（ADR 0083）。
  // 設定の誤りではないので、llm_unavailable のように設定を疑わせない。
  llm_timed_out:
    "LLM の応答を待ちきれませんでした。etoki を起動する側で待つ上限を延ばすか、速いモデルにするか、一度に頼む量を減らして試してください。",
  interpretation_failed:
    "LLM の出力が期待した形になりませんでした。もう一度試してください。",
  // 接続はできたが図が返らなかった。llm_unavailable と打ち手が違う。あちらは
  // 設定を見る話で、こちらは頼み方を変える話。
  diagram_failed:
    "図を生成できませんでした。指示を具体的にして、もう一度試してください。",
  // 送った内容は正しく、積み上がりすぎただけ（ADR 0041）。**古いやりとりは
  // こちらでは捨てない**ので、やり直すかどうかを選べるように言い切る。
  diagram_chat_too_long:
    "会話が長くなりすぎました。新しい会話として最初から指示し直してください。",
  // LLM を叩く実行の上限（ADR 0044）。**打ち手が違うので畳まない。**
  // 片方は待つ長さの話、もう片方は「もう 1 つ走っている」話。
  // **「絵解き」と言い切らない。** 枠は図のドラフト生成と共有なので、こちらは
  // 図の側にも出る。片方の名前で書くと、もう片方で見たときに食い違う。
  rate_limited:
    "実行できる回数の上限に達しました。しばらく時間をおいてから試してください。",
  concurrency_limited:
    "絵解きか図の生成がまだ実行中です。終わるのを待ってから試してください。",
  creation_incomplete:
    "draft issue を 1 件も作れませんでした。GitHub 側の状態を確かめてください。",
  github_unavailable:
    "GitHub に問い合わせられませんでした。権限とレート制限を確かめてください。",
  internal: "etoki の内部でエラーが起きました。",
  // 設定するものが違うので 1 つに畳まない。畳むと何を設定すればよいか言えない。
  // **環境変数の名前は書かない**（ADR 0083）。名前を知っているのは起動の配線
  // だけで、サーバーの本文として「詳細」に出る。ここに写すと、名前や「どれが
  // あれば使えるか」を変えた日に画面だけが古い案内を続ける。
  llm_not_configured: "LLM が未設定です。etoki を起動する側で設定してください。",
  github_not_configured: "GitHub が未設定です。etoki を起動する側で設定してください。",
  auth_not_configured: "認証が未設定です。etoki を起動する側で設定してください。",
  mcp_connections_not_configured:
    "MCP のクライアントへの接続には認証の設定が必要です。etoki を起動する側で設定してください。",
};

/** 場面ごとに `ERROR_MESSAGES` の文を差し替える表。 */
export type MessageOverrides = Partial<Record<ErrorCode, string>>;

/**
 * 作成先の選択で、リポジトリの Projects v2 を引いたときの上書き（#293）。
 *
 * **ADR 0034 の「場面ごとの上書きを対応表の外に置く」。** 同じ
 * `forbidden_project` でも、作成で拒まれたなら直すのは Project の権限だが、
 * ここで拒まれるのは fine-grained PAT で個人アカウントの Project を辿ったときにも
 * 起きる。そちらは権限を足しても直らず、classic PAT に替えるしかない
 * （README「GitHub Projects v2 を使う」、ADR 0106）。表の文を変えると作成の
 * 場面が嘘になるので、この場面でだけ差し替える。
 *
 * **どちらの原因かを決めつけない。** Project の URL（`/users/`）から言い当て
 * られそうに見えるが、etoki は owner が user か org かを知らない（ADR 0025）。
 * 可能性を並べ、選ぶのは読んだ人に任せる。
 */
export const PROJECT_LIST_MESSAGES: MessageOverrides = {
  forbidden_project:
    "GitHub がこのリポジトリの Project を見せませんでした。PAT に書く権限が無いか、fine-grained PAT で個人アカウントの Project を辿ったかのどちらかです（個人アカウントの Project には classic PAT の project スコープが要ります）。",
};

/**
 * シーンの保存での上書き（ADR 0120）。
 *
 * **保存の口は自分では `request_too_large` を返さない。** 本文の歯止めに当たっても
 * `scene_too_large` に写す（ADR 0038）。この場面で `request_too_large` を読むのは、
 * etoki の手前が JSON でない 413 で断ったとき（`boards.ts` の `request`）。表の文
 * 「量を減らして」では何を減らすのかが読めず、断ったのが etoki でないことも
 * 分からない。
 *
 * **打ち手は 2 つ並べる。** 1 回に送る量を超えるのは、ほぼ大きな画像を 1 枚
 * 貼ったとき（画像は何回かに分けて送るが、1 枚は分けられない）。基盤の上限が
 * 小さすぎることもあり、etoki はどちらかを知らない。
 */
export const SAVE_MESSAGES: MessageOverrides = {
  request_too_large:
    "etoki の手前（載せている基盤やプロキシ）が、1 回に送る量が大きすぎるとして断りました。大きな画像を小さいものに貼り替えるか、基盤の側で受けられる大きさを確かめてください。",
};

/**
 * 応答が返ってこなかったときの文言。
 *
 * `ErrorCode` を持たない唯一の失敗なので `ERROR_MESSAGES` の外にあるが、
 * **文言を持つのはこのモジュールだけ**という約束は同じ。
 */
const NETWORK_FAILURE = "etoki に接続できませんでした。起動しているか確かめてください。";

/** 画面に出す失敗 1 件。 */
export type Failure = {
  /** 見せる文。「何をしようとしたか」と「次にどうするか」。 */
  message: string;
  /** 開いたときだけ見える手掛かり。無ければ空文字。 */
  detail: string;
};

/**
 * 失敗を画面に出せる形にする。
 *
 * `action` は操作の名前（`保存できませんでした`）。原因の文言は code から引く。
 * `overrides` は場面ごとの差し替え（`PROJECT_LIST_MESSAGES` など）。載っている
 * code だけ表の文に優先する。
 */
export function describeFailure(
  action: string,
  e: unknown,
  overrides?: MessageOverrides,
): Failure {
  if (!(e instanceof ApiError)) {
    // 応答が返ってこなかった。**例外の中身は画面に出さず console に固定する**
    // （`web/CLAUDE.md`、ADR 0027）。`TypeError: Failed to fetch` を畳んで
    // 見せても打ち手は増えないうえ、ここに来る値は投げた側しだいで何でもありうる。
    log.error(action, e);
    return { message: `${action}: ${NETWORK_FAILURE}`, detail: "" };
  }

  // 対応表は ErrorCode で網羅しているが、受け取る値は契約より新しいことがある。
  // 知らない code をここで拾えるよう、引くときだけ緩い型で見る。
  const known: string | undefined =
    (overrides as Partial<Record<string, string>> | undefined)?.[e.code] ??
    (ERROR_MESSAGES as Partial<Record<string, string>>)[e.code];
  if (known === undefined) {
    // サーバーのほうが新しい。畳んで隠すと何も言えなくなるので本文を出す。
    // 待ち時間は code で絞らない（ADR 0130）ので、知らない code でも足す。
    // 本文はサーバーの文で句点で終わるとは限らないので、空白で区切る。
    const wait = retryWait(e.retryAfterSeconds);
    return {
      message: `${action}: ${e.message}${wait === "" ? "" : ` ${wait}`}`,
      detail: "",
    };
  }

  return {
    message: `${action}: ${known}${retryWait(e.retryAfterSeconds)}`,
    detail: e.message,
  };
}

/**
 * 上流が名乗った待ち時間を、主文に足す一文にする（#443、ADR 0130）。無ければ空。
 *
 * **1 以上の整数のときだけ言う。** 契約はそう決めているが、応答は契約より古いか
 * 新しいことがあり、ほかの値で「0 秒ほど」「1.5 秒ほど」と言わない。確かめるのは
 * ここ 1 か所。失敗の応答・ジョブの失敗・作成の部分失敗の 3 つの口が全部ここを通る。
 *
 * **60 秒からは分で言い、切り上げる。** 切り捨てると、言った長さで押し直しても
 * まだ早い。カウントダウンはせず、ボタンも止めない。待つか押し直すかは見た人が
 * 決める（中核思想 3）。
 */
function retryWait(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isInteger(seconds) || seconds < 1) return "";
  const length = seconds < 60 ? `${seconds} 秒` : `${Math.ceil(seconds / 60)} 分`;
  return `${length}ほど待ってから試してください。`;
}

/**
 * 作成の応答が返ってこなかったときの文言（ADR 0122）。
 *
 * **作られていないとは言わない。** サーバーは手を付けたぶんを記録している
 * （ADR 0051）ので、応答だけを失った作成は GitHub に残っている。注釈の状態は
 * 取り直してあるので、作成済みになっていればそれが答え。押し直しても、作られて
 * いれば `creation_conflict` で止まる。
 */
const CREATION_NO_RESPONSE =
  "作成の応答が届きませんでした。GitHub に作られているかもしれません。作成済みになっていたら、GitHub にあるものを確かめてから、絵解きからやり直してください。";

/** etoki の手前（プロキシなど）が、応答を待ちきれずに返すステータス。 */
const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * 作成が GitHub に届いたかどうか分からない失敗か（ADR 0122）。
 *
 * etoki の応答が届かなかったとき。fetch そのものが落ちた場合と、etoki の手前
 * （プロキシの時間切れなど）が 502〜504 を返した場合がある。後者はサーバーが
 * 作って記録したあとでも起きる。**etoki 自身が返す 502・503 は必ず契約の code を
 * 載せる**ので、`internal`（契約の外から来た応答の既定、`boards.ts`）のまま届いた
 * 502〜504 は手前から来たものと読める。
 *
 * 状態の取り直し（`useCreation`）と文言（`describeCreationFailure`）は、この
 * 1 つの分類で決める。別々に決めると、取り直したのに「作れなかった」と言う、
 * またはその逆が起きる。
 */
export function isCreationOutcomeUnknown(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true;
  return e.code === "internal" && GATEWAY_STATUSES.has(e.status);
}

/**
 * 作成の失敗を画面に出せる形にする。
 *
 * **応答が返ってこなかったときだけ言い方を変える。** ほかの場面の「etoki に
 * 接続できませんでした」は、取り消せない書き込みについては足りない。届かな
 * かったのは応答だけかもしれない。
 */
export function describeCreationFailure(e: unknown): Failure {
  const action = "作成できませんでした";
  if (!(e instanceof ApiError)) {
    log.error(action, e);
    return { message: `${action}: ${CREATION_NO_RESPONSE}`, detail: "" };
  }
  if (isCreationOutcomeUnknown(e)) {
    // 手前が返した本文（HTML のことが多い）は、何が返ったかの手掛かりとして畳む。
    return { message: `${action}: ${CREATION_NO_RESPONSE}`, detail: e.message };
  }
  return describeFailure(action, e);
}

/**
 * 保存されたシーンが読めなかった。
 *
 * `ErrorCode` を持たない。応答ではなく手元の JSON.parse が落ちた失敗で、
 * サーバーは 200 を返している。**それでも文言はここに置く**（`web/CLAUDE.md`）。
 * コンポーネントに書くと、同じ「読み込めませんでした」がまた散る。
 */
export function sceneUnreadableFailure(): Failure {
  return {
    message: "シーンを読み込めませんでした。空のボードとして開きます。",
    detail: "",
  };
}

/**
 * 取り込もうとしたファイルが Excalidraw のシーンとして読めなかった（ADR 0044）。
 *
 * `ErrorCode` を持たない。サーバーには何も送っていない失敗で、読めるかどうかを
 * 判断したのは手元のライブラリ。**それでも文言はここに置く**（`web/CLAUDE.md`）。
 * コンポーネントに書くと、同じ「読み込めませんでした」がまた散る。
 *
 * `detail` は空にする。ライブラリのメッセージは英語の内部文言で、利用者の
 * 打ち手は「別のファイルを選ぶ」だけ（`web/CLAUDE.md` の「例外の中身は画面に
 * 出さない」）。
 */
export function sceneFileUnreadableFailure(): Failure {
  return {
    message:
      "このファイルは Excalidraw のシーンとして読めませんでした。キャンバスはそのままです。別の .excalidraw ファイルを選んでください。",
    detail: "",
  };
}

/**
 * キャンバスに貼られた文字列を、Excalidraw が mermaid として描こうとしたので
 * 止めた（ADR 0067）。
 *
 * `ErrorCode` を持たない。止めたのは手元で、サーバーには何も送っていない。
 * **止めたことは黙らない。** 貼っても何も起きないと、貼り損ねたのか弾かれたのか
 * 区別が付かない。打ち手は、文字のまま置くこと。テキストを入力している最中の
 * 貼り付けは Excalidraw が変換に回さない。
 */
export function canvasMermaidPasteFailure(): Failure {
  return {
    message:
      "mermaid の図はキャンバスに直接貼れません。キャンバスはそのままです。文字のまま置くなら、テキストを入力している最中に貼り付けてください。",
    detail: "",
  };
}

/**
 * 作成先の Project が GitHub 側で見つからなかった（ADR 0037）。
 *
 * `ErrorCode` を持たない。GitHub も etoki も 200 を返していて、一覧に
 * 目当ての ID が無かっただけ。**それでも文言はここに置く**（`web/CLAUDE.md`）。
 * コンポーネントに書くと、同じ「見つかりません」がまた散る。
 */
export function targetProjectMissingFailure(): Failure {
  return {
    message:
      "作成先の Project が GitHub 側で見つかりませんでした。消されたか、権限が変わっています。",
    detail: "",
  };
}

/**
 * 生成した図がキャンバスに置ける形にならなかった（ADR 0040 / 0041）。
 *
 * `ErrorCode` を持たない。サーバーは 200 を返していて、手元の変換器が
 * 「置けない形」と判断しただけ。**それでも文言はここに置く**（`web/CLAUDE.md`）。
 * コンポーネントに書くと、同じ「置けません」がまた散る。
 *
 * `detail` は空にする。変換器のメッセージは英語の内部文言で、利用者の打ち手は
 * 「図の種類を変える」だけ（`web/CLAUDE.md` の「例外の中身は画面に出さない」）。
 */
export function diagramNotPlaceableFailure(): Failure {
  return {
    message:
      "この図はキャンバスに置ける形になりませんでした。図の種類を変えて試してください。",
    detail: "",
  };
}

/**
 * 貼った mermaid をキャンバスに置けなかった（ADR 0062）。
 *
 * `ErrorCode` を持たない。サーバーを通らず、手元の前検査と変換器が判断した
 * だけ。**それでも文言はここに置く**（`web/CLAUDE.md`）。
 *
 * 図のドラフト（`diagramNotPlaceableFailure`）と文を分けるのは、**頼み直す
 * 相手がいない**ため。あちらの「種類を変えて」は LLM への頼み方の話で、
 * 貼った人が直すのは貼ったもの。どの理由でもキャンバスには触っていないので、
 * そう言い切る。
 *
 * **構文エラーのときだけ `detail` にパーサのメッセージを載せる。** 「例外の
 * 中身は画面に出さない」（`web/CLAUDE.md`）の例外。貼った本人しか直せず、
 * どこが読めなかったかは mermaid の位置つきの英文にしか無い。畳んで添え、
 * 前に出すのは固定文にする（サーバーの本文と同じ扱い、ADR 0034）。
 */
export function mermaidPasteFailure(reason: PasteFailure, detail: string): Failure {
  switch (reason) {
    case "empty":
      return {
        message: "フェンスの中に図がありません。キャンバスはそのままです。",
        detail: "",
      };
    case "kind":
      return {
        message: `置けるのは ${ACCEPTED_KINDS_LABEL} だけです。キャンバスはそのままです。`,
        detail: "",
      };
    case "tooLarge":
      return {
        message: `mermaid が変換できる長さ（${MERMAID_MAX_TEXT_SIZE.toLocaleString("ja-JP")} 文字）を超えています。図を分けて貼ってください。キャンバスはそのままです。`,
        detail: "",
      };
    case "syntax":
      return {
        message:
          "mermaid として読めませんでした。詳細の行番号を手がかりに直してください。キャンバスはそのままです。",
        detail,
      };
    case "unsupported":
      return {
        message: "この図は図形に分解できませんでした。キャンバスはそのままです。",
        detail: "",
      };
  }
}

/**
 * draft issue の作成が途中で止まった（ADR 0009 / 0026）。
 *
 * **`code` では表せない。** 1 件ずつ理由が違いうるので 1 つの `ErrorCode` に
 * 落ちない。`summary` は「何件までは GitHub 側に残っているか」で、数える側
 * （項目の内訳を持つのはコンポーネント）から受け取る。
 *
 * `detail` はサーバーが `SyncRun.error` で返した本文。例外ではないので畳んで
 * 残す（`web/CLAUDE.md` の「失敗の見せ方」）。
 */
export function partialCreationFailure(
  summary: string,
  detail: string | undefined,
  retryAfterSeconds?: number,
): Failure {
  // 待ち時間は作成の応答（`CreatedRun`）にだけ載る。履歴（`SyncRun`）には
  // 残さないので、履歴の一覧からは渡らない（ADR 0130）。
  const wait = retryWait(retryAfterSeconds);
  const message = `途中で失敗しました（${summary}）`;
  // 契約上は任意。incomplete なら必ず入るが、型に従って畳む。
  return { message: wait === "" ? message : `${message}。${wait}`, detail: detail ?? "" };
}
