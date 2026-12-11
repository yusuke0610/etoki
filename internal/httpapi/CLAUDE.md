# internal/httpapi/ の規約

Gin ハンドラと境界の防御（境界の DTO・エラーの写し方・Origin 検証など）の約束。

## 境界の DTO とエラー

- **境界の DTO は `internal/httpapi/apitypes/types.gen.go` の生成型を使う。**
  手で型を足さない。正本は `api/openapi.yaml`（ADR 0011、詳細は
  `api/CLAUDE.md`）。
- **列挙の値は domain / port と契約の両方にある。** port/ は internal/ に依存せず
  （ADR 0001）、ハンドラは string のキャストで写し合うので、片方にだけ値を足しても
  コンパイルは通る。`vocabulary_test.go` が両方のソースから値を数え直して照合する。
  **列挙の型を足したら、そこの表にも足す。** 表に無い型は誰も見ていない（#275）。
- **口のパスとメソッドも契約と router.go の両方にある。** ルーティングは生成しない
  （ADR 0011）ので、`routes_test.go` が `Routes()` と `api/openapi.yaml` の `paths` を
  両方向から突き合わせる。**契約に載せない口（`/mcp` や RFC の形で返す OAuth の口）
  は `routesOutsideContract` にメソッドと理由を書く。** パスだけで外すと、同じ
  パスに足した別の口まで照合から外れる。理由が書けない口は契約に載せる側。
- **エラー本文も `ErrorResponse` に揃える。** `gin.H{"error": ...}` を直に
  書かない。
- **sentinel → (status, code) の写し替えは `internal/httpapi/errors.go` の表
  1 つだけ**（ADR 0034）。`fail*` は表を引くだけにする。**ハンドラごとに分岐を
  戻さないこと。** エンドポイントごとに違ってよいのは、表に無かったときの既定
  （GitHub を叩く経路は 502、それ以外は 500）とログの出し分けだけ。
- **`code` は `errorJSON` の必須引数。** 任意にすると、足し忘れた経路だけが
  画面の対応表から漏れて静かに既定の文言に落ちる。sentinel を足したら表にも
  足す。`errors_test.go` が `usecase` と `port` のソースから `Err*` を数え直し、
  表に無ければ落とす。境界に出てこないものは同ファイルの `notMapped` に理由を
  書く。
- **`error` 本文は手掛かりであって利用者向けの文言ではない。** Go の内部文言
  （`etoki: ...`）を画面向けに書き換えない。画面は code から日本語を引く。
- **本文に環境変数の名前を書かない。** 何を設定すればよいかは配線
  （`cmd/etoki`）が `Deps.SetupHints` で渡し、`withHint` が添える（ADR 0083）。
  渡されていなければ何も足さない。ハンドラで名前を補うと置き場所が 2 つになり、
  配線で名前を変えた日に存在しない設定を案内し続ける。`*_not_configured` を
  足したら `setuphints_test.go` の表にも足す。**設定不足でない code に案内を
  添えるのは `llm_timed_out` だけ**（待つ上限の設定、ADR 0127）。添える先は
  `hintFor` の 1 箇所で、ジョブの失敗もそこを通る。
- **`GET /api/capabilities` は `Deps` の nil をそのまま返す**（ADR 0030）。
  押す前に「いまできないこと」を見せるための口で、**判定材料は各エンドポイントと
  同じ nil**。別の材料で組み立てると、案内と 503 が食い違う。
  `TestGetCapabilities_MatchesUnavailableEndpoints` がそこを見ている。
  **利用者ごとの権限は返さない。** そちらはボード単位（ADR 0017、
  `internal/CLAUDE.md`）。
- **`*_not_configured` を名乗れるのは、capabilities が材料にしている nil だけ。**
  `etoki.New` が必ず渡す依存（`Access`）が nil なのは設定の不足ではなく配線の
  不具合なので、ログを残して 500 に落とす。ここで `*_not_configured` を名乗ると、
  「使える」と案内した機能が「未設定」と返る組み合わせができる。
- **`/api` 全体に掛かるものは、認証の要否で分かれる前の親グループ 1 箇所に置く。**
  `noStore()`（`Cache-Control: no-store`）と `limitBody()`（本文の読み込みの
  既定の上限）がこれで、新しいグループは `r.Group("/api/...")` で生やさず親
  （`apiRoot`）にぶら下げる。認証済みのグループにだけ掛けると、**別グループと
  401 で弾かれた応答だけが漏れる。** 漏れても応答は返るので、テストを書くまで
  気づけない（#123）。
- **本文の上限は口ごとに書かない。** `limitBody()` が `defaultMaxBody` を掛け、
  広い本文を受ける口だけが `widenBody(c, ...)` で**置き換える**。
  `http.MaxBytesReader` は重ねると内側が先に切るので、重ねる形にすると広げた
  つもりの上限が効かないまま緑になる。口ごとに `http.MaxBytesReader` を書く形
  だったころ、シーン・解釈・図のドラフトに入れたあとも改名・作成先・作成・招待の
  6 つは素通しのまま残っていた（#147）。**既定で足りるかは、その口が受ける型の
  正本（ドメインの上限）で見積もる。** 作成は項目の上限から既定を超えるのに、
  既定のまま置いて、項目の上限の内側にある解釈を 413 で弾いていた（#168）。
- **ハンドラのテストは、リクエストに Host を入れてから投げる。**
  `httptest.NewRequest` の既定は `example.com` なので、入れ忘れると Origin 検証で
  403 になる。**入れる場所はリクエストを組み立てた場所。** `do`
  （`router_test.go`）を通す経路はヘルパーが入れているので、呼び出し側で重ねない。
  リクエストを直に組む経路（`auth_test.go`）は、その場で
  `req.Host = loopbackHost` を書く。
- **画面の配信は `NoRoute` に置く**（ADR 0032）。ルートに当たらなかったものだけを
  見る位置なので、静的ファイルが API のパスを覆わない。**`/api` と `/healthz` は
  そこで最初に弾く。** 通すと API の打ち間違いが 404 ではなく 200 + HTML で返り、
  フロント側では「JSON のはずが HTML」という読みにくい失敗になる。
  **未知のパスに `index.html` を返す SPA の fallback は持たない。** フロントに
  client-side routing が無く、置くと打ち間違えた URL がすべて 200 になる。
  **開いているボードもログイン後の戻り先もクエリで表す**ので（ADR 0059）、
  配るパスは `/` のまま。配信は `requireAuth` の**外**に置く。ログイン画面
  そのものがここから配られる。

## MCP の入口（ADR 0071）

- **道具の出力は `/api` のハンドラと同じ組み立て関数を通す**（`boardList` /
  `boardAnnotations` / `annotationRuns`）。道具の中で詰め替えを書き直さない。
  契約に足したフィールドが片方にだけ載り、生成型が同じなのでゼロ値のまま通る。
  `mcp_test.go` が `/api` の応答と突き合わせている。
- **道具を足すなら読み取りだけ。** 解釈と作成を出すなら ADR 0071 の判断ごと
  見直す。足した道具には `readOnlyHint` を立てる（`TestMCP_ListsOnlyReadOnlyTools`）。
- **失敗は `toolError` で返す。** 写し替えは `errors.go` の表を引き、404 で理由を
  載せない規則も `/api` と同じにする。
- **Host の検証は originGuard だけ。** SDK の `DisableLocalhostProtection` を
  戻さない。戻すと `ETOKI_ALLOWED_ORIGINS` で許したホストが `/mcp` だけで落ちる。
- **認証ありの構成では Bearer で通す**（`requireBearer`、ADR 0076）。**画面の cookie
  では通さない。** `resolveSession` が cookie から利用者を載せていても、リクエストの
  ログに載せる利用者はトークンの持ち主で上書きする。**`/api` に Bearer を受けさせない。** 口ごとに「どちらで来たか」
  の分岐が入る。
- **OAuth の口（`/oauth/*`・`/.well-known/*`）は RFC の形で返す。** 誤りは
  `ErrorResponse` ではなく `{error, error_description}` で、`errors.go` の表も引かない
  （code が RFC の語彙で、画面のための契約ではない）。`api/openapi.yaml` にも載せない。
  同意の画面が叩く `/api/oauth/*` は画面の契約なので、ふつうの約束に従う。
- **`/oauth/authorize` に検証も書き込みも足さない。** 要求を包んで画面へ転送する
  だけにしてある。足すと副作用を持つ GET が 2 つになり（下の「cross-site
  リクエストの拒否」）、CIMD の取得（外向きの通信）をログインしていない誰でも
  起こせる。検証は `/api/oauth/authorization` で行う。
- **issuer と `/mcp` の URL は `baseURL` から組む。** ログインの `redirect_uri` と
  同じ起点で、別々に組むと同じ構成で別のホストを指しうる。トークンは発行した
  ときの `/mcp` の URL に結びつく（RFC 8707）ので、テストで実際の HTTP サーバーに
  載せるときは PublicURL で起点を固定する。
- **認可サーバーを組み立てていない構成の 503 は text/plain で返す**（上の
  「エラー本文も `ErrorResponse` に揃える」の例外）。`/mcp` で SDK 自身が返すエラーが
  text/plain で、`ErrorResponse` の code は画面のための列挙（ADR 0034）。画面は
  `/mcp` を叩かないので、code を足すと読まれない文言が 1 つ増える。

## cross-site リクエストの拒否（ADR 0013）

**バインド先を絞るだけでは足りない。** ループバックにバインドしていても、
ブラウザ経由なら外部サイトのページから API を叩ける（CSRF / DNS
リバインディング）。`internal/httpapi/origin.go` が Host と Origin を検証して
弾いている。ここを触るときの約束:

- **`Origin` が無いリクエストは通す。** curl やスクリプトが該当する。ブラウザは
  cross-origin の POST に必ず `Origin` を付け、攻撃者はそれを省略・偽装できない。
  ここを塞いでも守れるものは増えず、CLI からの利用だけが壊れる。
- **副作用を持つ GET は `/api/auth/callback` だけ。** これは例外で、Origin では
  なく `state` が守っている。**これ以上増やさないこと。** 増やすなら ADR 0013 の
  判断ごと見直す。送り出し側の `/api/auth/login` を POST にしてあるのも、
  state の発行を Origin 検証の内側に置くため。
- **ループバック判定でポートを見ない。** `make dev` では Vite の dev サーバーが
  `Host` と `Origin` を書き換えずに転送するため、`:8080` ではなく `:5173` が
  届く。リッスンポートに絞ると開発時に落ちる。

## ログインの外に置く口（ADR 0108）

**etoki は 1 人で使う前提で組む。** 費用（LLM とクラウド）を払うのは作者で、
ループバックの外では、通す 1 人（ADR 0105）のほかは費用のかかる口に届かない。
口を足すときの約束:

- **LLM や GitHub を呼ぶ口は、`requireAuth` のグループ（`router.go` の `api`）に
  置く。** 外に置くと、通す 1 人のほかにも費用のかかる呼び出しを起こせる。
- **ログインの手前の口に書き込みを足すなら、窓の中の回数で縛る。** ログインの
  開始（`AuthService.admitLoginStart`）と MCP のクライアントの登録
  （`OAuthServer.admitRegistration`）が同じ形。縛らないと、叩かれた回数だけ表が
  育つ（`MaxLoginStarts` の doc コメント）。
