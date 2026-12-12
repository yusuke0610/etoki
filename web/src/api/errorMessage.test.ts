import { describe, expect, it, vi } from "vitest";

import { ApiError } from "./boards";
import {
  canvasMermaidPasteFailure,
  describeFailure,
  ERROR_MESSAGES,
  mermaidPasteFailure,
  missingProjectFieldsMessage,
  PROJECT_LIST_MESSAGES,
  SAVE_MESSAGES,
  partialCreationFailure,
  sceneFileUnreadableFailure,
  sceneUnreadableFailure,
} from "./errorMessage";

describe("describeFailure", () => {
  it("既知の code は表の文言を出し、サーバーの本文は畳んだ側に回す", () => {
    const e = new ApiError(409, "scene_conflict", "etoki: board scene was updated");

    expect(describeFailure("保存できませんでした", e)).toEqual({
      message: `保存できませんでした: ${ERROR_MESSAGES.scene_conflict}`,
      detail: "etoki: board scene was updated",
    });
  });

  // 同じ 409 でも打ち手が違う。ここが畳まれると、画面は「衝突しました」としか
  // 言えなくなる（#86 の出発点）。
  it("同じステータスでも code が違えば違う打ち手を出す", () => {
    const conflict = describeFailure(
      "保存できませんでした",
      new ApiError(409, "scene_conflict", "hint"),
    );
    const locked = describeFailure(
      "設定できませんでした",
      new ApiError(409, "target_locked", "hint"),
    );

    expect(conflict.message).not.toBe(locked.message);
  });

  // サーバーのほうが新しいと、まだ知らない code が来る。畳んで隠すと画面は
  // 何も言えなくなるので、そのときだけ本文を前に出す。
  it("知らない code は本文をそのまま見せる", () => {
    const e = new ApiError(418, "brand_new_code", "サーバーからの説明");

    expect(describeFailure("できませんでした", e)).toEqual({
      message: "できませんでした: サーバーからの説明",
      detail: "",
    });
  });

  // 待ち時間は code で絞らない（ADR 0130）。知らない code でも、本文のあとに足す。
  it("知らない code でも、待ち時間があれば本文のあとに足す", () => {
    const e = new ApiError(503, "brand_new_code", "upstream is busy", 30);

    expect(describeFailure("できませんでした", e)).toEqual({
      message: "できませんでした: upstream is busy 30 秒ほど待ってから試してください。",
      detail: "",
    });
  });

  // 場面ごとの上書き（ADR 0034、#293）。作成先の選択で Project を引いて拒まれた
  // ときは、リポジトリの権限だけを案内すると直らない場合がある。
  it("場面の上書きに載っている code は、表より上書きの文を出す", () => {
    const e = new ApiError(403, "forbidden_project", "github graphql: FORBIDDEN");

    expect(
      describeFailure("プロジェクトを取得できませんでした", e, PROJECT_LIST_MESSAGES),
    ).toEqual({
      message: `プロジェクトを取得できませんでした: ${PROJECT_LIST_MESSAGES.forbidden_project}`,
      detail: "github graphql: FORBIDDEN",
    });
    // 上書きは表を書き換えない。作成で拒まれた場面は元の文のまま。
    expect(describeFailure("作成できませんでした", e).message).toBe(
      `作成できませんでした: ${ERROR_MESSAGES.forbidden_project}`,
    );
  });

  // 上書きに無い code まで消すと、その場面で起きたほかの失敗が何も言えなくなる。
  it("場面の上書きに無い code は、表の文を出す", () => {
    const e = new ApiError(502, "github_unavailable", "hint");

    expect(
      describeFailure("プロジェクトを取得できませんでした", e, PROJECT_LIST_MESSAGES)
        .message,
    ).toBe(`プロジェクトを取得できませんでした: ${ERROR_MESSAGES.github_unavailable}`);
  });

  // 原因を決めつけない（#293）。書く権限と、fine-grained PAT では個人アカウントの
  // Project を扱えないことの両方を並べる。打ち手（classic PAT の project スコープ）も
  // 句で見る。語だけを見ると「classic PAT は使えません」に変えても通る。
  it("Project の取得を拒まれた場面では、権限と個人アカウントの両方を言う", () => {
    expect(PROJECT_LIST_MESSAGES.forbidden_project).toContain("PAT に書く権限が無い");
    expect(PROJECT_LIST_MESSAGES.forbidden_project).toContain(
      "fine-grained PAT で個人アカウントの Project を辿った",
    );
    expect(PROJECT_LIST_MESSAGES.forbidden_project).toContain(
      "classic PAT の project スコープが要ります",
    );
  });

  // 保存の口は自分では request_too_large を返さない（歯止めも scene_too_large に
  // 写す）。保存で読むのは etoki の手前が JSON でない 413 で断ったときで
  // （ADR 0120）、表の「量を減らして」では何を減らすのかも、断ったのが誰かも読めない。
  it("保存の場面では、etoki の手前が断った 413 を上書きの文で言い、本文は畳む", () => {
    const e = new ApiError(413, "request_too_large", "<html>413 Too Large</html>");

    expect(describeFailure("保存できませんでした", e, SAVE_MESSAGES)).toEqual({
      message: `保存できませんでした: ${SAVE_MESSAGES.request_too_large}`,
      detail: "<html>413 Too Large</html>",
    });
    // 上書きは表を書き換えない。ほかの場面は元の文のまま。
    expect(describeFailure("名前を変えられませんでした", e).message).toBe(
      `名前を変えられませんでした: ${ERROR_MESSAGES.request_too_large}`,
    );
    // etoki 自身の上限は上書きしない。打ち手は貼った画像を減らすこと。
    expect(
      describeFailure(
        "保存できませんでした",
        new ApiError(413, "scene_too_large", "hint"),
        SAVE_MESSAGES,
      ).message,
    ).toBe(`保存できませんでした: ${ERROR_MESSAGES.scene_too_large}`);
  });

  // 誰が断ったかと、打ち手の 2 つ（画像を貼り替える・基盤の側を確かめる）を句で見る。
  it("etoki の手前が保存を断ったときは、断ったのが手前であることと打ち手の 2 つを言う", () => {
    expect(SAVE_MESSAGES.request_too_large).toContain(
      "etoki の手前（載せている基盤やプロキシ）が、1 回に送る量が大きすぎるとして断りました",
    );
    expect(SAVE_MESSAGES.request_too_large).toContain(
      "大きな画像を小さいものに貼り替える",
    );
    expect(SAVE_MESSAGES.request_too_large).toContain(
      "基盤の側で受けられる大きさを確かめてください",
    );
  });

  // 上流が待つ長さを名乗ったら、主文に足す（#443、ADR 0130）。分からないまま
  // 「時間をおいて」と言われると、すぐ押し直して同じ失敗を重ねるか、必要以上に待つ。
  it("待ち時間があれば、表の文に「N 秒ほど待ってから」を足す", () => {
    const e = new ApiError(502, "llm_overloaded", "messages api: 529", 30);

    expect(describeFailure("絵解きできませんでした", e)).toEqual({
      message: `絵解きできませんでした: ${ERROR_MESSAGES.llm_overloaded}30 秒ほど待ってから試してください。`,
      detail: "messages api: 529",
    });
  });

  // 60 秒からは分で言う。切り上げる。切り捨てると、言った長さで押し直しても
  // まだ早い。
  it.each([
    [59, "59 秒ほど"],
    [60, "1 分ほど"],
    [61, "2 分ほど"],
    [3600, "60 分ほど"],
  ])("%d 秒は「%s」と言う", (seconds, phrase) => {
    const e = new ApiError(502, "github_unavailable", "rate limited", seconds);

    expect(describeFailure("取得できませんでした", e).message).toBe(
      `取得できませんでした: ${ERROR_MESSAGES.github_unavailable}${phrase}待ってから試してください。`,
    );
  });

  it("待ち時間が無ければ、表の文だけを出す", () => {
    const e = new ApiError(502, "llm_overloaded", "messages api: 529");

    expect(describeFailure("絵解きできませんでした", e).message).toBe(
      `絵解きできませんでした: ${ERROR_MESSAGES.llm_overloaded}`,
    );
  });

  // 契約は 1 以上の整数。応答は契約より古いか新しいことがあり、ほかの値で
  // 「0 秒ほど」「1.5 秒ほど」と言わない。
  it.each([0, -1, 1.5, Number.NaN])("待ち時間が %d なら言わない", (seconds) => {
    const e = new ApiError(502, "llm_overloaded", "messages api: 529", seconds);

    expect(describeFailure("絵解きできませんでした", e).message).toBe(
      `絵解きできませんでした: ${ERROR_MESSAGES.llm_overloaded}`,
    );
  });

  // 例外の中身は画面に出さない（`web/CLAUDE.md`）。畳んだ側にも置かない。
  // 置くと、`<details>` を開いた利用者に例外の文字列が届く。
  it("応答が返ってこなかったときは、例外の中身を画面に載せない", () => {
    const e = new TypeError("Failed to fetch http://127.0.0.1:8080/api/boards");

    const failure = describeFailure("保存できませんでした", e);

    expect(failure.detail).toBe("");
    expect(failure.message).not.toContain("Failed to fetch");
    expect(failure.message).toContain("保存できませんでした");
  });

  // 消さずに console へ回す。行き先が無くなると、通信の失敗はどこにも残らない。
  it("例外そのものは logger に渡す", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const e = new TypeError("Failed to fetch");

    describeFailure("保存できませんでした", e);

    expect(spy).toHaveBeenCalledWith(expect.stringContaining("保存できませんでした"), e);
    spy.mockRestore();
  });
});

// code を持たない失敗も文言はこのモジュールが持つ。コンポーネントに書くと、
// 同じ言い回しがまた散る（`web/CLAUDE.md`）。
describe("code を持たない失敗", () => {
  it("シーンが読めないときは、そのあとどうなるかまで言う", () => {
    const failure = sceneUnreadableFailure();

    expect(failure.message).toContain("空のボードとして開きます");
    expect(failure.detail).toBe("");
  });

  it("取り込むファイルが読めないときは、キャンバスの状態と次の打ち手を言う", () => {
    const failure = sceneFileUnreadableFailure();

    expect(failure.message).toContain("キャンバスはそのままです");
    expect(failure.message).toContain("別の .excalidraw ファイルを選んでください");
    expect(failure.detail).toBe("");
  });

  it("キャンバスへの mermaid の貼り付けを止めたときは、止めたことと次の打ち手を言う", () => {
    const failure = canvasMermaidPasteFailure();

    expect(failure.message).toContain("キャンバスに直接貼れません");
    expect(failure.message).toContain("キャンバスはそのままです");
    expect(failure.message).toContain("テキストを入力している最中に貼り付けてください");
    expect(failure.detail).toBe("");
  });

  // 取り消せない作成の結果なので、サーバーの本文は畳んで残す（ADR 0009）。
  it("部分失敗は件数を前に、サーバーの本文を畳んだ側に置く", () => {
    expect(partialCreationFailure("2 件は作成済み", "etoki: github rejected")).toEqual({
      message: "途中で失敗しました（2 件は作成済み）",
      detail: "etoki: github rejected",
    });
  });

  // 契約上 SyncRun.error は任意。無くても detail は文字列でなければならない。
  it("本文が無ければ畳む側は空になる", () => {
    expect(partialCreationFailure("2 件は作成済み", undefined).detail).toBe("");
  });

  // 止まった理由が待ち時間を名乗っていれば、件数のあとに足す（ADR 0130）。
  it("部分失敗に待ち時間があれば、件数のあとに「N 分ほど待ってから」を足す", () => {
    expect(partialCreationFailure("1 件は作成済み", "rate limited", 90)).toEqual({
      message: "途中で失敗しました（1 件は作成済み）。2 分ほど待ってから試してください。",
      detail: "rate limited",
    });
  });

  // 部分失敗は 201 の本文で届き、ApiError を通らない。言える値かはここでも見る。
  it.each([0, 1.5])("部分失敗の待ち時間が %d なら言わない", (seconds) => {
    expect(
      partialCreationFailure("1 件は作成済み", "rate limited", seconds).message,
    ).toBe("途中で失敗しました（1 件は作成済み）");
  });
});

describe("mermaidPasteFailure", () => {
  // どの理由でもキャンバスには触っていない。貼った人が「何か壊したか」を
  // 確かめに行かなくてよいように言い切る。
  it.each(["empty", "kind", "tooLarge", "syntax", "unsupported"] as const)(
    "キャンバスがそのままだと言う（%s）",
    (reason) => {
      expect(mermaidPasteFailure(reason, "x").message).toContain(
        "キャンバスはそのままです",
      );
    },
  );

  // 構文エラーだけは直す場所がパーサの位置つきの英文にしか無い（ADR 0062）。
  // 前に出すのは固定文で、本文は畳んだ側に置く。
  it("構文エラーのときだけパーサのメッセージを畳んで添える", () => {
    const syntax = mermaidPasteFailure("syntax", "Parse error on line 2");
    expect(syntax.detail).toBe("Parse error on line 2");
    expect(syntax.message).not.toContain("Parse error");

    for (const reason of ["empty", "kind", "tooLarge", "unsupported"] as const) {
      expect(
        mermaidPasteFailure(reason, "conversion returned a image element").detail,
      ).toBe("");
    }
  });

  // 図のドラフトの「種類を変えて」は LLM への頼み方の話。貼った人には打ち手が
  // 無いので、置ける種類を名指しする。
  it("種類で拒んだときは、置ける種類を名指しする", () => {
    const message = mermaidPasteFailure("kind", "").message;

    for (const kind of ["erDiagram", "sequenceDiagram", "flowchart"]) {
      expect(message).toContain(kind);
    }
    expect(message).not.toContain("種類を変えて");
  });
});

describe("ERROR_MESSAGES", () => {
  // 網羅は Record<ErrorCode, string> が tsc で見る。ここで見るのは中身のほう。
  it("空の文言を持たない", () => {
    for (const [code, message] of Object.entries(ERROR_MESSAGES)) {
      expect(message, code).not.toBe("");
    }
  });

  // 大きさで弾かれたときの打ち手は「貼った画像を減らす」で、入力の誤りとは
  // 違う。同じ文言に畳むと、413 に専用の code を持たせた意味が無くなる。
  it("大きさの拒否は入力の誤りと別の文言を持つ", () => {
    expect(ERROR_MESSAGES.scene_too_large).not.toBe(ERROR_MESSAGES.invalid_input);
    expect(ERROR_MESSAGES.scene_too_large).toContain("画像");
  });

  // 429 の 2 つ。片方は待つ長さの話、もう片方は「もう 1 つ走っている」話で、
  // 次にすることが違う（ADR 0044）。畳むと画面はどちらとも言えない。
  it("実行の上限の 2 つは別々の文言を持つ", () => {
    expect(ERROR_MESSAGES.rate_limited).not.toBe(ERROR_MESSAGES.concurrency_limited);
  });

  // LLM の呼び出しの失敗は打ち手で分けた（ADR 0087）。畳むと、打ち切りでも
  // 混雑でも「鍵を確かめて」と言うことになる。
  const llmCallFailures = [
    ERROR_MESSAGES.llm_unavailable,
    ERROR_MESSAGES.llm_truncated,
    ERROR_MESSAGES.llm_refused,
    ERROR_MESSAGES.llm_overloaded,
    ERROR_MESSAGES.llm_timed_out,
  ];

  it("LLM の呼び出しの失敗の 5 つは別々の文言を持つ", () => {
    expect(new Set(llmCallFailures).size).toBe(llmCallFailures.length);
  });

  // 図の生成でも同じ code が返る。片方の名前で書くと、もう片方で食い違う。
  // 環境変数の名前も書かない（ADR 0083）。差し込んだ実装は読まない。
  // 画面の語は「絵解き」（ADR 0086）。前の語の「解釈」も残っていないことを見る。
  it("LLM の呼び出しの失敗は「絵解き」と言い切らず、環境変数の名前を書かない", () => {
    for (const message of llmCallFailures) {
      expect(message).not.toContain("絵解き");
      expect(message).not.toContain("解釈");
      expect(message).not.toMatch(/ETOKI_/);
    }
  });

  // 上流の混雑と etoki 自身の上限は、どちらも待つ話だが相手が違う（ADR 0044 / 0087）。
  it("上流の混雑は etoki 自身の上限と別の文言を持つ", () => {
    expect(ERROR_MESSAGES.llm_overloaded).not.toBe(ERROR_MESSAGES.rate_limited);
    expect(ERROR_MESSAGES.llm_overloaded).toContain("LLM 側");
  });

  // 文言が違うことだけでは、打ち手を言わない汎用の文に変えても通る。打ち手そのものを見る。
  it("打ち切りはコンテキスト長を、拒否は頼み方と渡した内容を見直すよう案内する", () => {
    expect(ERROR_MESSAGES.llm_truncated).toContain("コンテキスト長");
    expect(ERROR_MESSAGES.llm_refused).toContain("頼み方");
    expect(ERROR_MESSAGES.llm_refused).toContain("渡した内容");
  });

  // 時間切れの打ち手は 3 つ（#444）。待つ上限は etoki の設定なので、起動する側で
  // 延ばすことまで言う。設定の名前はサーバーの本文（詳細）にだけ載る（ADR 0083、
  // 環境変数の名前を書かないことは上で見ている）。1 句ずつ見るのは、どれか 1 つを
  // 落としても文言の違いだけでは通るため。
  it("時間切れは、起動する側で待つ上限を延ばす・速いモデルにする・頼む量を減らすよう案内する", () => {
    const message = ERROR_MESSAGES.llm_timed_out;

    expect(message).toContain("etoki を起動する側で");
    expect(message).toContain("待つ上限を延ばす");
    expect(message).toContain("速いモデルにする");
    expect(message).toContain("一度に頼む量を減らし");
    // 設定の誤りを疑わせない。それは llm_unavailable の打ち手。
    expect(message).not.toContain("API キー");
  });

  // 設定するものが違うので畳まない。畳むと「何を設定すればよいか」を言えない。
  it("未設定の文言はそれぞれ別々に持つ", () => {
    const messages = [
      ERROR_MESSAGES.llm_not_configured,
      ERROR_MESSAGES.github_not_configured,
      ERROR_MESSAGES.auth_not_configured,
      ERROR_MESSAGES.mcp_connections_not_configured,
    ];

    expect(new Set(messages).size).toBe(messages.length);
  });

  // 言うのは、何が足りないかと、起動する側で設定するものだということまで
  // （ADR 0083）。何で満たすか（GitHub App、環境変数の名前）は配線が決めることで、
  // サーバーの本文として詳細に出る。認証の基盤は差し替えられる（ADR 0015）ので、
  // 「GitHub App を設定」と言い切ると、別の基盤を差した構成で存在しない設定を
  // 案内する。
  //
  // 何が足りないかも句で見る。共通の案内だけだと、別の機能の文に差し替えても通る。
  it.each([
    ["llm_not_configured", "LLM が未設定"],
    ["github_not_configured", "GitHub が未設定"],
    ["auth_not_configured", "認証が未設定"],
    ["mcp_connections_not_configured", "MCP のクライアントへの接続には認証の設定が必要"],
  ] as const)(
    "%s は足りないもの（%s）と起動する側で設定することを言い、何で満たすかは言わない",
    (code, lacking) => {
      const message = ERROR_MESSAGES[code];

      expect(message).toContain(lacking);
      expect(message).toContain("etoki を起動する側で設定してください");
      expect(message).not.toMatch(/GitHub App|ETOKI_/);
    },
  );

  // 切れると: 押したあとに「フィールドがありません」とだけ出て、GitHub 側で
  // 何を作ればよいのかを英文の詳細から読み解くことになる（#292）。
  it("フィールドが足りないときは、何を作るかと次の打ち手を言う", () => {
    const message = ERROR_MESSAGES.project_field_missing;

    expect(message).toContain("種別を表す単一選択のフィールド");
    expect(message).toContain("epic");
    expect(message).toContain("issue");
    expect(message).toContain("親を表すテキストのフィールド");
    expect(message).toContain("GitHub 側で作って");
    expect(message).toContain("押し直せば");
    expect(message).toContain("ボードはそのままで");
  });

  // 切れると: 名前を変える設定（種別と親のフィールド名）を入れた構成で、画面が
  // 既定の名前を案内し続ける。名前は詳細に出るサーバーの本文が持つ（#292）。
  it("フィールドが足りないときも、フィールドの名前は書かない", () => {
    const message = ERROR_MESSAGES.project_field_missing;

    expect(message).not.toMatch(/\bKind\b/);
    expect(message).not.toMatch(/\bParent\b/);
  });
});

describe("missingProjectFieldsMessage", () => {
  // 押す前に足りないものだけを並べる（ADR 0088）。
  // 切れると: 揃っているものまで「ありません」と出て、作る必要の無いものを作りにいかせる。
  it("足りないものだけを並べる", () => {
    const message = missingProjectFieldsMessage(["kind_issue"]);

    expect(message).toContain("種別を表す単一選択のフィールド（選択肢 issue）");
    expect(message).not.toContain("epic");
    expect(message).not.toContain("親を表すテキストのフィールド");
  });

  it("epic の選択肢だけが足りないときは、epic だけを並べる", () => {
    const message = missingProjectFieldsMessage(["kind_epic"]);

    expect(message).toContain("種別を表す単一選択のフィールド（選択肢 epic）");
    // 「draft issue」は文の後半に出るので、選択肢の括弧の中だけを見る。
    expect(message).not.toMatch(/選択肢 [^）]*issue/);
    expect(message).not.toContain("親を表すテキストのフィールド");
  });

  it("親だけが足りないときは、種別のフィールドを言わない", () => {
    const message = missingProjectFieldsMessage(["parent"]);

    expect(message).toContain("親を表すテキストのフィールド");
    expect(message).not.toContain("種別");
  });

  // 選ぶことは止めない。止まるのは作成のとき（中核思想 3）。
  it("選べることと、作成で止まることを言う", () => {
    const message = missingProjectFieldsMessage(["parent"]);

    expect(message).toContain("このまま選べます");
    expect(message).toContain("GitHub 側で作るまで");
    expect(message).toContain("作成は止まります");
  });

  // 押す前と押した後で、何が要るかの言い方が同じ（ADR 0030）。
  // 切れると: 片方だけ直した日に、同じ原因に 2 通りの言い方が並ぶ。
  it("全部足りないときの言い方は、押した後の文と同じ", () => {
    const phrase =
      "種別を表す単一選択のフィールド（選択肢 epic と issue）と、親を表すテキストのフィールド";

    expect(missingProjectFieldsMessage(["kind_epic", "kind_issue", "parent"])).toContain(
      phrase,
    );
    expect(ERROR_MESSAGES.project_field_missing).toContain(phrase);
  });

  it("フィールドの名前は書かない", () => {
    const message = missingProjectFieldsMessage(["kind_epic", "kind_issue", "parent"]);

    expect(message).not.toMatch(/\bKind\b/);
    expect(message).not.toMatch(/\bParent\b/);
  });
});
