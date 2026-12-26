# Architecture Decision Records

設計上の判断とその理由を記録する。実装を読んでも分からない「なぜそうしたか」だけを書く。

| #                                                                | タイトル                                                                             | ステータス                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ---------------------------------- |
| [0001](0001-dependency-direction-and-ports.md)                   | 依存の方向とポートの配置                                                             | 採用（追記で改めた）               |
| [0002](0002-toolchain.md)                                        | 開発ツールチェーンは flake.nix と Makefile に限定する                                | 採用                               |
| [0003](0003-sqlite-and-migrations.md)                            | SQLite は modernc.org/sqlite、マイグレーションは embed + 自前 runner                 | 採用                               |
| [0004](0004-single-user-local-tool.md)                           | 単一ユーザーのローカルツールとして設計する                                           | 置き換え済み（0016）               |
| [0005](0005-llm-client-abstraction.md)                           | LLMClient は 1 回の呼び出しだけを担う                                                | 採用                               |
| [0006](0006-two-level-hierarchy.md)                              | GitHub に作るのは epic と issue の 2 階層のみ                                        | 採用                               |
| [0007](0007-run-history.md)                                      | マッピングは実行単位で履歴を残す                                                     | 採用                               |
| [0008](0008-llm-swap-seams.md)                                   | LLM の差し替えは 2 段の継ぎ目で受ける                                                | 採用                               |
| [0009](0009-partial-creation-is-recorded.md)                     | 途中まで作れた run も記録する                                                        | 採用                               |
| [0010](0010-require-content-hash-for-creation.md)                | 作成時に解釈時点の contentHash を必須にする                                          | 採用                               |
| [0011](0011-openapi-as-contract-ssot.md)                         | HTTP 契約の正本を OpenAPI に置き、Go と TypeScript の型を生成する                    | 採用                               |
| [0012](0012-e2e-tests-mock-the-backend.md)                       | E2E はバックエンドを起動せず、契約の型でモックする                                   | 採用（追記で改めた）               |
| [0013](0013-reject-cross-site-browser-requests.md)               | ブラウザ由来の cross-site リクエストを Host と Origin で弾く                         | 採用                               |
| [0014](0014-board-scoped-github-target.md)                       | 作成先の Projects v2 はボードごとに持ち、最初の作成で固定する                        | 採用                               |
| [0015](0015-pluggable-auth-seams.md)                             | 認証は 3 つの継ぎ目で受け、GitHub App を既定実装にする                               | 一部置き換え（0106）・追記で改めた |
| [0016](0016-boards-have-owners.md)                               | 単一ユーザー前提を捨て、ボードに所有者を持たせる                                     | 一部置き換え（0124）               |
| [0017](0017-board-sharing-and-permissions.md)                    | ボードを共有し、etoki の権限と GitHub の権限を別々に持つ                             | 一部置き換え（0107）               |
| [0018](0018-annotation-image-for-interpretation.md)              | 注釈範囲の画像はフロントで書き出し、保存済みシーンと揃ってからだけ渡す               | 採用                               |
| [0019](0019-group-boards-by-target.md)                           | ボードは作成先でまとめて見せ、Project の表示名はスナップショットで持つ               | 採用                               |
| [0020](0020-detect-scene-save-conflicts.md)                      | シーンの保存は版を照合し、衝突を検知だけする                                         | 採用                               |
| [0021](0021-warn-before-leaving-with-unsaved-changes.md)         | 未保存のまま離れる直前に確認を出す（自動保存も下書きも持たない）                     | 採用                               |
| [0022](0022-link-panel-items-to-frames.md)                       | パネルの項目とキャンバスのフレームは選択で結ぶ                                       | 採用（追記で改めた）               |
| [0023](0023-record-created-issue-body.md)                        | 作成した draft issue の本文を記録する（作成時に控えなければ取れない）                | 採用                               |
| [0024](0024-select-and-edit-before-creating.md)                  | 作る前に選ばせ、手直しさせる（足す・親の付け替えも。構造の変更は画面に出す）         | 採用                               |
| [0025](0025-link-to-created-drafts.md)                           | 作成先の URL は組み立てず、GitHub が返したものを控える                               | 採用                               |
| [0026](0026-update-changed-drafts.md)                            | changed の出口を作る（対応づけは LLM に解釈させ、決めるのは開発者）                  | 採用                               |
| [0027](0027-error-boundaries-keep-the-canvas.md)                 | 描画に失敗しても真っ白にせず、境界はキャンバスの外側に置く                           | 採用                               |
| [0028](0028-unique-epic-titles-within-one-interpretation.md)     | 同じ解釈の中で epic のタイトルを一意にする（弾いて直させる）                         | 採用                               |
| [0029](0029-declare-validation-rules-with-their-instructions.md) | 検査と LLM への指示を 1 つの表に結ぶ                                                 | 採用                               |
| [0030](0030-show-what-is-not-configured.md)                      | 使えない機能は押す前に見せる（プロセスの設定と利用者の権限を分ける）                 | 採用                               |
| [0031](0031-record-llm-usage-in-logs.md)                         | LLM の呼び出し実績はログに残す（port は任意の口で受ける）                            | 採用                               |
| [0032](0032-serve-the-built-frontend.md)                         | ビルド済みフロントエンドは外から渡し、指定されたときだけ配る                         | 採用                               |
| [0033](0033-review-derived-rules.md)                             | レビュー由来の落とし穴は `.claude/rules/` にテーマ別で集める                         | 採用                               |
| [0034](0034-error-codes-in-the-contract.md)                      | エラーは契約の code で表し、文言は画面が持つ                                         | 採用                               |
| [0035](0035-know-about-dependency-updates.md)                    | 依存の更新は Dependabot で知る（flake.lock は手のまま残す）                          | 採用（追記で改めた）               |
| [0036](0036-mark-annotation-frames-on-canvas.md)                 | 注釈にした frame はキャンバスに重ねて見分けさせる（要素は変えない）                  | 採用                               |
| [0037](0037-refresh-target-display-after-lock.md)                | 作成先の表示名は固定後も取り直せる（固定するのは作成先そのもの）                     | 採用                               |
| [0038](0038-scene-size-limit.md)                                 | シーンの保存に上限を置き、超えたら 413 で弾く                                        | 採用                               |
| [0039](0039-guard-accessibility-decisions.md)                    | アクセシビリティは形と判断に分けて守る（判断は E2E、形は lint と axe）               | 採用                               |
| [0040](0040-place-mermaid-drafts-as-shapes-only.md)              | mermaid のドラフトは手で直せる図形のときだけ置く                                     | 置き換え済み（0137）               |
| [0041](0041-diagram-chat-changes-no-server-state.md)             | 図のドラフト生成はサーバーの状態を変えない（会話も持たない）                         | 置き換え済み（0137）               |
| [0042](0042-delete-boards-after-showing-what-remains.md)         | ボードの削除は GitHub 側に残るものを見せてから通す                                   | 採用                               |
| [0043](0043-record-run-outcome.md)                               | 途中で失敗した run は記録に残す（埋めずに「不明」を残す）                            | 採用                               |
| [0044](0044-limit-llm-calls.md)                                  | LLM を叩く実行に上限を置く（利用者単位・プロセス内）                                 | 一部置き換え（0124）               |
| [0045](0045-export-and-import-boards.md)                         | ボードの持ち出しと取り込みは etoki の口 1 つに寄せる                                 | 採用                               |
| [0046](0046-show-annotations-that-left-the-scene.md)             | シーンから消えた注釈は別のリストとして見せるだけにする                               | 採用                               |
| [0047](0047-diagram-kind-as-annotation-metadata.md)              | 図の種別は注釈のメタデータに持ち、読み方の規則は実装に書かない                       | 採用                               |
| [0048](0048-show-scene-over-limit-on-open.md)                    | 保存できる上限を超えたボードは、開いた時点で真偽値だけを返して知らせる               | 採用                               |
| [0049](0049-rebuild-parent-tables-outside-the-transaction.md)    | 親テーブルの作り直しは外部キーを切って適用する（印は SQL の先頭行）                  | 採用                               |
| [0050](0050-walk-through-against-fake-upstream.md)               | 通しの確認は偽の上流で手元から行い、偽物はアダプタとの往復で守る                     | 採用                               |
| [0051](0051-stop-creation-on-disconnect-and-record.md)           | 接続が切れたら作成を止め、作れたぶんは切れない文脈で記録する                         | 採用                               |
| [0052](0052-do-not-recreate-from-the-same-draft.md)              | 作った項目は同じ下書きから新規に作らせない                                           | 採用                               |
| [0053](0053-confirm-login-before-granting.md)                    | login は最後にログインした 1 人に絞り、渡す前に相手を見せる                          | 一部置き換え（0107・0135）         |
| [0054](0054-report-repository-list-truncation.md)                | 作成先の候補は打ち切りを添えて返し、絞り込みは手元で行う                             | 採用                               |
| [0055](0055-theme-follows-os-and-canvas.md)                      | 配色は OS に従い、キャンバスと 1 つの値を共有し、シーンには載せない                  | 採用                               |
| [0056](0056-record-writes-with-unknown-delivery.md)              | 届いたか分からない書き込みも記録し、停止の猶予をその後始末から導く                   | 採用（追記で改めた）               |
| [0057](0057-link-to-each-draft-issue.md)                         | 作った draft issue へは Project の URL に識別子を添えて辿らせる                      | 採用                               |
| [0058](0058-notifications-for-passing-failures.md)               | 通知は過ぎ去ってよい失敗のためのもので、状態は通知にしない                           | 採用                               |
| [0059](0059-open-boards-by-url.md)                               | 開いているボードはクエリで URL に載せ、戻り先は state と一緒に持つ                   | 採用                               |
| [0060](0060-one-table-for-mutual-exclusion.md)                   | 操作どうしの排他は 1 つの表に集め、UI はそれを読むだけにする                         | 採用                               |
| [0061](0061-pin-mermaid-until-converter-catches-up.md)           | mermaid を 11.13.0 に固定し、既知の脆弱性を受け入れる                                | 置き換え済み（0137）               |
| [0062](0062-paste-mermaid-as-a-copy.md)                          | 既存の設計（mermaid）は写しとして貼り、図形にして置くだけにする                      | 置き換え済み（0137）               |
| [0063](0063-leave-sticky-notes-to-excalidraw.md)                 | 付箋を置くボタンを外し、Excalidraw の操作に任せる                                    | 採用                               |
| [0064](0064-split-the-board-list-into-its-own-screen.md)         | ボード一覧を別の画面に分け、ボードは全面キャンバスにする                             | 採用                               |
| [0065](0065-mount-on-excalidraw-extension-points.md)             | 画面の部品は Excalidraw の拡張点に載せ、配色は変数で上書きする                       | 採用                               |
| [0066](0066-where-blocked-reasons-live.md)                       | 押せない理由はボタンの隣に置き、待たされる操作だけ外に残す                           | 採用                               |
| [0067](0067-close-excalidraw-mermaid-entrances.md)               | Excalidraw 自身の mermaid の入口を閉じる                                             | 採用（追記で改めた）               |
| [0068](0068-count-annotation-states-in-the-board-list.md)        | ボード一覧で注釈の 3 状態の件数を返し、シーンは 1 枚ずつ読む                         | 採用                               |
| [0069](0069-place-tables-as-grouped-rectangles.md)               | 表は空の矩形を group にして置き、行と列としては読ませない                            | 採用                               |
| [0070](0070-third-party-notices-in-the-build.md)                 | ビルドした画面に、同梱したものの表示を 1 つのファイルで残す                          | 採用                               |
| [0071](0071-mcp-read-only-entrance.md)                           | 既存のサーバーに MCP の入口（/mcp）を開き、読み取りだけを出す                        | 置き換え済み（0136）               |
| [0072](0072-web-source-by-feature.md)                            | フロントエンドのソースは機能ごとのディレクトリに置く                                 | 採用                               |
| [0073](0073-css-by-feature-ordered-by-imports.md)                | CSS は機能のディレクトリに置き、読む順は入口の @import で決める                      | 採用                               |
| [0074](0074-keep-pasted-images-apart-from-the-scene.md)          | 貼った画像はシーンとは別に持ち、保存ではまだ無い画像だけを書く                       | 採用                               |
| [0075](0075-board-layout-follows-excalidraw-breakpoint.md)       | ボードの置き方は Excalidraw のモバイル判定の式に揃える                               | 採用                               |
| [0076](0076-mcp-oauth-authorization-server.md)                   | 認証ありの構成では、etoki が認可サーバーになって `/mcp` を OAuth で開く              | 置き換え済み（0135）               |
| [0077](0077-ekidoki-saves-before-interpreting.md)                | 「絵解き」は保存を挟み、未保存のときだけ保存してから進む                             | 採用                               |
| [0078](0078-share-dialog-and-panel-names.md)                     | メンバーは「共有」のダイアログで開き、パネルの名前を使う人の言葉に寄せる             | 一部置き換え（0107）               |
| [0079](0079-name-annotations-on-the-frame.md)                    | 囲みの名前は絵解きの面で付け、frame の name にそのまま書く                           | 採用                               |
| [0080](0080-canvas-scroll-by-keys-and-edges.md)                  | キャンバスの移動を etoki が足す（矢印キーと、ドラッグ中の端）                        | 採用                               |
| [0082](0082-logo-as-outlined-svg.md)                             | ロゴは字を輪郭にした SVG で持ち、色は絵の側に固定する                                | 置き換え済み（0084）               |
| [0083](0083-setup-hints-from-the-wiring.md)                      | 設定の案内に載せる環境変数の名前は、配線だけが持つ                                   | 採用                               |
| [0084](0084-logo-wordmark-in-ui-typeface.md)                     | ロゴは UI の書体で書いた名前の文字にし、字の色はテーマから引く                       | 採用                               |
| [0085](0085-interpretation-as-server-side-job.md)                | 解釈をリクエストから切り離し、サーバー側のジョブとして走らせる                       | 一部置き換え（0124）               |
| [0086](0086-screen-vocabulary-e-and-ekidoki.md)                  | 画面の語彙を「絵」「絵解き」に揃え、「フレーム」は Excalidraw の枠だけを指す         | 採用                               |
| [0087](0087-split-llm-call-failures-by-remedy.md)                | LLM の呼び出しの失敗は、打ち手ごとに code を分ける                                   | 採用                               |
| [0088](0088-check-project-fields-when-choosing.md)               | 作成先を選んだときに、作成に要るフィールドが揃っているかを見せる                     | 採用                               |
| [0089](0089-save-button-while-unsaved.md)                        | 保存だけの口を、未保存のあいだ「未保存」の隣にボタンで出す                           | 採用                               |
| [0090](0090-boards-without-target-when-github-is-unset.md)       | GitHub を設定していない構成では、作成先を選ばずにボードを作れる                      | 採用                               |
| [0091](0091-diagram-draft-as-server-side-job.md)                 | 図のドラフト生成もサーバー側のジョブにし、会話はジョブの入力から戻す                 | 置き換え済み（0137）               |
| [0092](0092-only-scene-saves-advance-the-version.md)             | 版を進めるのはシーンの保存だけにし、ほかの書き込みの応答の版は基準にしない           | 採用                               |
| [0093](0093-board-premise-for-interpretation.md)                 | 解釈に添える背景をボードに持たせ、ハッシュには入れない                               | 採用                               |
| [0094](0094-usage-guide-on-demand.md)                            | 使い方は押したときだけ開くダイアログに置き、心得を手順より先に書く                   | 採用                               |
| [0095](0095-clean-drawing-style.md)                              | 線を揺らさず、書体を Excalifont から外す                                             | 採用                               |
| [0096](0096-pass-arrow-connections-to-interpretation.md)         | 人がつないだ矢印の結び先は、解釈に文字でも渡す                                       | 採用                               |
| [0097](0097-stack-e2e-in-ci.md)                                  | 画面とサーバーの往復は、実物と偽の上流に繋いだ E2E で CI でも確かめる                | 採用                               |
| [0103](0103-accept-nothing-to-create.md)                         | 「作るものは無い」を解釈の答えとして受け取る                                         | 採用                               |
| [0104](0104-llm-call-timeout-and-thinking.md)                    | LLM を待つ上限は設定にして呼び出しごとに掛け、思考は手元でだけ切らせる               | 採用                               |
| [0105](0105-only-the-owner-signs-in.md)                          | ログインを 1 人に絞り、認証なしで外に開かない                                        | 採用                               |
| [0106](0106-github-with-one-pat.md)                              | GitHub は PAT 1 本で叩き、ログインは誰であるかを決めるだけにする                     | 採用                               |
| [0107](0107-no-board-sharing.md)                                 | ボードの共有を外し、ロールで操作を分けない                                           | 採用                               |
| [0108](0108-single-user-cloud-tool.md)                           | 1 人専用のツールにしてクラウドで使い、手元は開発のために残す                         | 採用                               |
| [0109](0109-container-image-on-main.md)                          | イメージは linux/amd64 だけを main に入るたびに作り、GHCR に公開する                 | 採用（追記で改めた）               |
| [0110](0110-check-public-url-and-origins-at-startup.md)          | 公開 URL と許すオリジンを起動時に検査し、外では https の公開 URL を求める            | 採用                               |
| [0111](0111-split-claude-md-by-directory.md)                     | 1 つのディレクトリで閉じる約束は、そのディレクトリの `CLAUDE.md` に置く              | 採用                               |
| [0120](0120-split-images-across-save-requests.md)                | 保存で送る画像は何回かに分け、基盤の JSON でない 413 も「大きすぎる」と読む          | 採用                               |
| [0121](0121-llm-effort-setting.md)                               | 思考の深さ（effort）は設定にし、未設定なら送らない                                   | 採用                               |
| [0122](0122-check-base-run-on-creation.md)                       | 作成は、解釈が読んだ前回ぶんの run と照合する                                        | 採用                               |
| [0123](0123-keep-unchanged-interpretations-on-save.md)           | 保存のあと、入力が変わっていない絵の解釈は捨てない                                   | 採用                               |
| [0124](0124-no-board-owners.md)                                  | ボードを所有者で絞らず、利用者ごとに分けていたものを 1 つにする                      | 採用                               |
| [0125](0125-read-github-before-overwriting.md)                   | 書き換える直前に GitHub を読み、etoki が書いたものと違えば止める                     | 採用                               |
| [0126](0126-resolve-unconfirmed-writes-by-hand.md)               | 届いたか分からない書き込みは、開発者が GitHub を見た結果で解く                       | 採用                               |
| [0127](0127-name-llm-timeouts-and-dropped-connections.md)        | LLM の時間切れは自分の code で返し、途中で切れた接続は混雑に寄せる                   | 採用                               |
| [0128](0128-log-format-setting.md)                               | ログの形は設定で選び、既定はテキストのまま、キーは slog の既定にする                 | 採用                               |
| [0129](0129-hash-unwrapped-text-and-arrow-links.md)              | ハッシュは折り返す前の文字で見て、人がつないだ矢印も入れる                           | 採用                               |
| [0130](0130-carry-upstream-retry-after.md)                       | 上流が名乗った待ち時間を、応答の本文で画面の主文まで運ぶ                             | 採用                               |
| [0133](0133-require-ci-checks-in-a-separate-ruleset.md)          | CI の job を bypass の無いルールセットで必須にし、main 追従は課さない                | 採用                               |
| [0134](0134-point-at-an-existing-epic-as-parent.md)              | GitHub にある epic を書き換えずに親として指せるようにする                            | 採用                               |
| [0135](0135-drop-mcp-authorization-server.md)                    | MCP の認可サーバーを外し、`/mcp` は認証なしの構成でだけ開く                          | 一部置き換え（0136）               |
| [0136](0136-drop-mcp-entrance.md)                                | MCP の入口（`/mcp`）ごと外す                                                         | 採用                               |
| [0137](0137-drop-diagram-draft-and-mermaid-paste.md)             | 図のドラフト生成と mermaid の貼り付けを外し、mermaid の固定をやめる                  | 採用                               |
| [0138](0138-list-sessions-and-log-out-the-others.md)             | ログイン中のセッションを見せ、ほかをまとめてログアウトさせる                         | 採用                               |
| [0139](0139-record-whether-kind-and-parent-were-set.md)          | 種別と親を設定し終えたかを項目ごとに記録し、できなかった項目に印を出す               | 採用                               |
| [0140](0140-cap-auto-loaded-rules-per-scene.md)                  | 自動で読まれる規約に場面ごとの上限を置き、lint で守る                                | 採用                               |
| [0142](0142-weekly-web-audit-with-accepted-list.md)              | web の依存の advisory は週 1 の `bun audit` で知り、受け入れたものは一覧で外す       | 採用                               |
| [0143](0143-one-way-to-settle-a-review.md)                       | full review の決着は、いまの head を名指ししたまとめ 1 通りにし、PR のスキルを縮める | 採用                               |
| [0144](0144-stop-scripts-inside-the-canvas.md)                   | etoki が配る画面の CSP で、キャンバスに入った HTML のスクリプトを止める              | 採用                               |
| [0145](0145-keep-pending-logins-in-the-browser.md)               | 始めたログインはブラウザの cookie に持たせ、サーバーは覚えない                       | 採用                               |
| [0146](0146-give-up-waiting-for-a-save.md)                       | 保存は待つ時間に上限を置き、応答を失ったら次の保存で書けていたかを確かめる           | 採用                               |
| [0147](0147-fail-ci-on-flaky-e2e.md)                             | 再試行で通った E2E（flaky）でも CI を落とす                                          | 採用                               |
| [0148](0148-keep-finished-interpretations-on-the-server.md)      | 受け取った解釈のジョブも残し、開き直したら結果を戻す                                 | 採用                               |
| [0149](0149-close-the-excalidraw-library.md)                     | Excalidraw のライブラリの入口を閉じる                                                | 採用                               |
| [0150](0150-show-creation-progress-from-a-separate-read.md)      | 作成の進み具合は別の口で読ませ、作成は 1 回の応答のまま待つ                          | 採用                               |
| [0151](0151-review-at-the-issue-and-the-pr.md)                   | push の確認を外し、人が見る場所を issue と PR に置く                                 | 採用                               |
