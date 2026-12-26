# コントリビュートガイド

etoki への変更は Pull Request で受ける。**ブランチを切る前にここを読む。**

このファイルはブランチ・コミット・PR・レビュー対応の**正本**。設計と実装の規約は
別で、[`CLAUDE.md`](CLAUDE.md) と各ディレクトリの `CLAUDE.md`（`internal/` /
`web/` / `api/` と、その下の階層）にある。**書いていないことはそちらを見る。**

## はじめに

**判断で迷ったら中核となる思想に戻る。** 3 つとも
[README](README.md#中核となる思想) にある。何を作るかも、PR で何を説明すべきかも、
だいたいここで決まる。

過去の設計判断は [`docs/adr/`](docs/adr/) にある。**「なぜこうなっているのか」を
知らないまま直すと、記録された判断を黙って覆すことになる。** 触るところに関係する
ADR があるかは、先に索引（[`docs/adr/README.md`](docs/adr/README.md)）で見る。

## 仕様の正本

**仕様の正本は、マージされるまでは issue、マージされたあとはコード。**

- **マージまで。** 何を作るかは issue の本文で固める（`/spec`）。本文だけを読めば
  実装できる形にする。
- **マージのあと。** 正本はコード・テスト・`api/openapi.yaml`・`testdata/` の
  判定データに移る。「なぜ」は ADR と PR 本文に残る。
- **閉じた issue を仕様の根拠にしない。** 本文はマージの時点で止まり、その後の
  変更を追わない。今の振る舞いはコードとテストで確かめる。

**文章の仕様書（`docs/specs/` のような置き場）は作らない。** コードと食い違っても
落ちるものが無く、古くなる。ADR に加えて読むものが増え、着手のたびに
コンテキストを食う。

## 開発環境

[Nix](https://nixos.org/) 以外はインストール不要。手順は
[README の「開発」](README.md#開発)。`make` を通さずに `go test` や
`bunx vitest` を叩くときの注意は [`CLAUDE.md` の「開発コマンド」](CLAUDE.md#開発コマンド)。

## ブランチ運用

**必ず `main` を起点にブランチを切る。`main` に直接コミットしない。**

```sh
git switch main && git pull
git switch -c <prefix>/<短い説明>
```

`<prefix>` はコミットの種別に合わせる（`feat` / `fix` / `docs` / `build` / `ci` /
`chore` / `refactor` / `test`）。

## コミット

- 1 コミットの粒度を小さく保つ。
- Conventional Commits 形式（`feat(scope): 要約`）。要約は英語、本文は日本語。
- **本文には「何をしたか」ではなく「なぜそうしたか」を書く。** 差分を読めば分かる
  ことは書かない。
- **常に緑のコミットにする。** テストだけ先にコミットして赤い状態を履歴に残さない。

## コミット前に通すもの

`make lint` と `make test`。UI かハンドラを触ったなら `make test-e2e` も通す
（`make test` には含まれない）。保存・作成のように画面とサーバーをまたぐ流れか、
ビルドと配り方を触ったなら `make test-e2e-stack` も通す（CI でも回る、
[ADR 0097](docs/adr/0097-stack-e2e-in-ci.md)）。goroutine か、プロセスの中の共有の状態を
触ったなら `make test-race` も通す（CI でも回る）。**各ターゲットが何をするかは `make help`。**
一覧を書き写した場所を作ると、Makefile に足したものが漏れたまま残る。

**`api/openapi.yaml` を変えたら `make codegen` の生成物を同じコミットに含める**
（[`CLAUDE.md`](CLAUDE.md#http-契約は-openapi-が正本)）。忘れると CI の codegen
drift で落ちる（下の「CI」）。

## 実装後のセルフレビュー

実装が一段落したら、**コミット前に `/rv` を実行する。** 差分を規約と中核思想に
照らして点検し、問題があれば直して再度点検する。

**手順・観点・打ち切り条件は
[`.claude/skills/rv/SKILL.md`](.claude/skills/rv/SKILL.md) が正本。** `/rv` を
実行すればスキルが読まれるので、ここに写しても読まれる先は増えず、スキルを
直した日にここだけが古くなる。

## issue から PR まで任せる

**issue を 1 件渡し、CI が緑の PR まで任せるなら `/issue-to-pr <番号>`。** 人が見る
のは issue と PR で、途中の push に確認は要らない
（[ADR 0151](docs/adr/0151-review-at-the-issue-and-the-pr.md)）。着手しない条件、
途中で止まる条件、直す回数の上限は
[`.claude/skills/issue-to-pr/SKILL.md`](.claude/skills/issue-to-pr/SKILL.md) が正本。

## Pull Request を出す

### タイトル

コミットと同じ Conventional Commits 形式だが、**要約は日本語**にする。一覧で読む
ものなので、変更の中身より「何が変わるか」が伝わる書き方を選ぶ。

```text
feat(web): 作るものを選び、手直しできるようにする
fix: ブラウザ由来の cross-site リクエストを Host と Origin で弾く
```

### 本文

**[`.github/pull_request_template.md`](.github/pull_request_template.md) の見出しに
沿って埋める。** GitHub の Web UI では新規 PR の本文に自動で入る。**該当しない節は
消す。** 空の見出しを残すと、書き忘れたのか無いのかが読み手に分からない。

各節に何を書くかは以下のとおり。共通するのは 1 つで、**差分を読めば分かることは
書かない。** レビュアーが差分から復元できないのは「なぜそうしたか」と「採らな
かった案」だけで、PR 本文はそこに紙面を使う。

#### 何が困っていたか

**「機能が無い」ではなく「無いことで誰が何を失うか」を書く。** 中核となる思想や
ADR のどれに反していたかを名指しする。ここが埋まらないなら、その変更が要る理由が
まだ言語化できていない。

#### やったこと

**非自明な判断ごとに理由を添える。** 実装の一覧ではなく、判断の一覧にする。

採らなかった案があれば、なぜ採らなかったかも書く。**後から「なぜこうしなかったの
か」を聞かれる案は、だいたい検討済みで却下したもの**であり、それが残っていないと
同じ議論をやり直すことになる。

#### 判断の記録

**設計判断を下したなら [`docs/adr/`](docs/adr/) に記録し、PR から指す。** 実装を
読んでも分からない「なぜそうしたか」だけを書く。

**ADR 番号は他の PR と衝突しうる。** 同時期に進んでいる PR がすでに次の番号を
採っていないか確認する。あわせて `docs/adr/README.md` は両方が末尾に 1 行足すので
軽い衝突が出る。**先に気づいて PR 本文に書いておけば、マージする側が驚かない。**

#### テスト

**層ごとに何を固定したかを書く。** 件数だけでは、通っていることしか伝わらない。
回帰止めなら**どこが切れると落ちるか**を書く。それが無いと、後からそのテストを
消してよいかを誰も判断できない。

`make lint` / `make test` / `make test-e2e` の結果と件数を添える。**回していない
ものは「回していない」と書く。** 黙って省くと、通ったものと区別が付かない。

#### 画面

UI を触ったならスクリーンショットを添える。`make test-e2e` が
`web/e2e-output/screenshots/` に書き出すので、そのパスを指してよい（詳細は
[`web/CLAUDE.md`](web/CLAUDE.md)）。

**UI を触ったのに添えないなら、添えない理由を書く。** ネイティブの確認ダイアログの
ように撮れないものもある。節ごと消すのは、UI をまったく触っていないときだけ。

#### 確認していないこと

**通していない検証と、人にやってほしい確認を正直に書く。** 手元で動かせなかった
ツール、実物のサービスに繋いでいない部分、CI の結果を見てほしいところ。

**draft issue の作成は取り消せない**（[ADR 0009](docs/adr/0009-partial-creation-is-recorded.md)）。
作成に関わる変更では、**GitHub の実物に作らせた確認をしたか否かを必ず書く。**
していないなら、していないと書く。

#### 残した制約 / 宿題

今回入れなかったもの、別 issue に送るもの。無ければ節ごと消す。

## レビュー対応

**PR を作っても CodeRabbit のレビューは自動では付かない。** 要約は「自動
レビューの対象外」と言ったまま止まり、`@coderabbitai full review` で依頼して
初めて付く。依頼・待ち・決着したかの判定は `/pr-watch`
（[`.claude/skills/pr-watch/SKILL.md`](.claude/skills/pr-watch/SKILL.md)）。
付いた指摘は**作りっぱなしにせず、1 件ずつ決着させる。** 手順は `/pr-review`
（[`.claude/skills/pr-review/SKILL.md`](.claude/skills/pr-review/SKILL.md)）。

決着は「直す」か「理由を返す」のどちらか。全部そのとおりに直すという意味では
ない。**リポジトリの規約や仕様と衝突する指摘は直さず、理由をコメントで返す。**
レビュアーは事情を知らない。どちらにせよ**黙って閉じない。**

**全部決着させたら、PR にまとめのコメントを残す。** 直したものと、直さなかった
ものとその理由の一覧。ユーザーは指摘を全部は読まないので、Claude が下した判断を
あとから辿れるのはここになる。書き方は `/pr-review` の「まとめを書く」。

**PR を離れる前に、決着した指摘のうち一般化できるものを
[`.claude/rules/`](.claude/rules/) か、1 つのディレクトリで閉じるならそのディレクトリの
`CLAUDE.md` へ還す**（[ADR 0033](docs/adr/0033-review-derived-rules.md) /
[0111](docs/adr/0111-split-claude-md-by-directory.md)）。

## マージ

**変更の重さで、確かめ方とマージする人を分ける。** 重さは、差分の中でいちばん
重いファイルで決める。迷ったら重いほうに倒す。

| 重さ   | 当たるもの                                                                                                   | 条件                                | マージする人 |
| ------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------- | ------------ |
| 軽い   | 文書（`*.md`）、`.claude/` の規約とスキル、テストだけの変更、依存の更新だけの PR（Dependabot と web の、下） | CI が緑                             | Claude       |
| ふつう | 軽いにも重いにも当たらないもの（アプリのコード、`.github/` のワークフローなど）                              | full review の指摘が決着し、CI が緑 | Claude       |
| 重い   | GitHub に書き込む経路（作成・更新）、DB のマイグレーション、認証・セッション・トークン・OAuth・Origin の検証 | ふつうと同じ                        | ユーザー     |

**重いは、間違えたときに戻せないか、外から入られうるもの。** draft issue の作成は
取り消せず（[ADR 0009](docs/adr/0009-partial-creation-is-recorded.md)）、
マイグレーションは本番の DB に起動のたびに当たる。Claude は仕上げてユーザーに
渡す。**条件を満たさない PR も、Claude はマージしない。**

**「full review の指摘が決着した」は、指摘を全部決着させ（未解決のスレッドが 0）、
そのあとに、いまの head を名指ししたまとめのコメントを残したこと。** 指摘が 0 件
でも、読んだことを示すためにまとめを残す
（[ADR 0143](docs/adr/0143-one-way-to-settle-a-review.md)）。

**決着させるための直しを push しても、full review は依頼し直さない。** 依頼し
直すのは、full review のあとに直し以外の変更を積んだとき（直した範囲が指摘より
広がった、機能を足した、など）だけ。main の取り込み（`/sync-prs`）は直し以外に
数えない。ただし、衝突を解くときにどちらかの変更を書き換えた（main で名前が
変わった関数の呼び出しを直した、など）なら依頼し直す。両方の変更をそのまま残す
解き方なら依頼し直さない。増分レビュー（`@coderabbitai review`）は、どの場合も
full review の代わりにならない。

**Dependabot の PR には full review を依頼しない。** CodeRabbit は bot が作った
PR を飛ばし、依頼しても「Review skipped」で終わる（#424）。代わりに変更履歴を
読み、etoki の使い方と照らす（`/land` の「Dependabot の PR」）。**軽いに当たる
のは、Dependabot が上げた依存と、その更新に要る生成物の作り直し
（`make codegen`）だけ。** 人がそれ以外の変更（アプリのコードの手直しなど）を
足したら、重さはその変更で決める。ふつうか重いに当たれば、full review を
通せないので Claude はマージせず、ユーザーに渡す。

**人が出した web の依存の更新だけの PR も、Dependabot の PR と同じに扱う。**
変えたのが `web/package.json` と `web/bun.lock`（と、その更新に要る生成物の作り
直し）だけなら軽いで、確かめ方も `/land` の「Dependabot の PR」に揃える。
`web/bun.lock` は CodeRabbit の対象から外してあり（`.coderabbit.yaml`）、lock だけの
PR は full review を依頼しても「Review skipped」で終わる（#591）。ふつうのままだと、
`bun audit fix` のような直しが通る道が無い。`flake.lock` や `go.mod` を上げる PR は
full review が読める（`.coderabbit.yaml` が `**/*.lock` を戻している）ので、ふつうの
まま。

**なぜこの形か（2026-11-25）。** それまでは「最新の head に対する full review で
指摘が 0 件」だけを条件にしていた。直して push するたびに full review をやり直し、
その枠は 1 時間に 1 本しかない。直近 70 本では、作ってからマージまでの中央値が
約 26 時間だった。人に出すための開発を終え、作者が自分で使いながら直す形に
なったので、直しへの再レビューを手放して速さを取った。代わりに、取り返しの
つかない変更だけはユーザーが見る。

**決着の読み方は `/pr-watch` の「full review の読み方」、マージの手順（表・
確認・main に入ったかの確かめ）は `/land`
（[`.claude/skills/land/SKILL.md`](.claude/skills/land/SKILL.md)）が正本。** 走って
いる最中の full review を 0 件と読んでマージした例がある（#256）。

## イメージ

**main に入るたびに、[`.github/workflows/image.yml`](.github/workflows/image.yml) が
linux/amd64 のイメージを作り、`make image-check` で確かめてから
`ghcr.io/yusuke0610/etoki:<コミット>` に送る**
（[ADR 0109](docs/adr/0109-container-image-on-main.md)）。送るまでで、デプロイは
基盤の側で行う（スコープ外）。

イメージの手順に関わるファイル（どれかは `image.yml` の `paths`）を触った PR では、
同じワークフローがイメージを組んで起動まで確かめる（送らない）。手元に docker の
デーモンが無くても、ここで壊れたことが分かる。

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) が PR ごとに走る。job は
`check` と `race` と `e2e` と `e2e-stack` の 4 つで、並べて走る。E2E は lint / test の
結果を使わないので、後ろで待たせない（#269）。

| job         | ステップ                                          | 中身                                                                                                                                  |
| ----------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `check`     | `nix flake check`                                 | Nix コードのフォーマット検査（[ADR 0002](docs/adr/0002-toolchain.md)）                                                                |
| `check`     | `setup` / `lint` / `test` / `build` / `vulncheck` | 手元と同じ `make` ターゲット                                                                                                          |
| `check`     | `codegen drift`                                   | 生成物が `api/openapi.yaml` と一致し、コミットされていること                                                                          |
| `check`     | `web audit`（定期実行のときだけ）                 | `make audit-web`。受け入れていない web の依存の advisory で落とす（[ADR 0142](docs/adr/0142-weekly-web-audit-with-accepted-list.md)） |
| `race`      | `setup` / `race`                                  | 手元と同じ `make` ターゲット。Go のテストを競合の検出つきで回す（#619）                                                               |
| `e2e`       | `setup` / `e2e`                                   | 手元と同じ `make` ターゲット                                                                                                          |
| `e2e-stack` | `setup` / `e2e-stack`                             | 手元と同じ `make` ターゲット。実物の etoki と偽の上流に繋ぐ（[ADR 0097](docs/adr/0097-stack-e2e-in-ci.md)）                           |

**CI は手元と同じ入口（`nix develop --command make …`）を通る。** CI 専用の
セットアップ手順を持たないことで、「手元では通るが CI で落ちる」の原因を devShell の
外に閉じ込めている。落ちたら、まず手元で同じ `make` を叩いて確かめる（flaky な
E2E は 1 回では再現しないことがある。下の「E2E は…」）。

e2e が落ちたときは Playwright のレポートが artifact（`playwright-report`）に、
e2e-stack が落ちたときは `playwright-stack-report` に上がる。

**E2E は、再試行で通ったテスト（flaky）があっても落ちる**
（[ADR 0147](docs/adr/0147-fail-ci-on-flaky-e2e.md)）。手元の `make` は再試行しない
ので、1 回では再現しないことがある。artifact の trace と、Playwright の
`--repeat-each` で原因を探す。差分と関係の無い flaky で止まった PR は、落ちた job を
回し直して進めてよいが、**原因は issue に残す。** 残さないと、緑に隠れていたころと
同じになる。

### 必須の check

**main のルールセット「Require CI」が、`check`・`e2e`・`e2e-stack` を必須の
status check にしている**（[ADR 0133](docs/adr/0133-require-ci-checks-in-a-separate-ruleset.md)）。どれかが
緑でないとマージできない。bypass を持たないので、管理者も通れない（外すには
ルールセットを無効にする）。発行元は GitHub Actions に限り、「最新の main に追従
していること」は課さない。`image.yml` は `paths` で走らない PR があるので入れて
いない。`race` も入れていない（ADR 0133 の追記）。落ちていてもマージはできるので、
`/land` の「CI が緑」で止める。ルールセットはリポジトリの設定で、ファイルには
残らない。

**job 名を変える PR は、マージの直前にルールセットの check 名も直す。** 必須の
check は名前で照らすので、直さないと古い名前の check がいつまでも付かず、その PR
を含めてどの PR もマージできなくなる。直すのはリポジトリの設定を変える外向きの
操作なので、Claude が直すならユーザーの確認を取る。ほかの開いている PR は、
`/land` の「CI を回し直す」で回し直し、新しい名前の check が付いたかを見る。
付かなければ `/sync-prs` で main を取り込む。job を足す・減らすときも同じで、
必須にするかを決めて ADR 0133 とこの節を直す。

## 依存の更新

[`.github/dependabot.yml`](.github/dependabot.yml) が週次で更新の PR を出す
（[ADR 0035](docs/adr/0035-know-about-dependency-updates.md)）。

**更新 PR は緑で出てくるとは限らない。落ちたら、落ちた理由がそのまま作業。**
生成器（`openapi-typescript`）が上がった PR は codegen drift で落ちるので、その
ブランチで `make codegen` を回して同じコミットに含める。**赤いのは知らせであって、
設定の不具合ではない。**

**web の依存を手で足す・上げるときは、`web/bun.lock` も同じコミットに含める。**
`make setup` は lockfile の版しか入れず、lockfile で `web/package.json` を満たせ
なければ落ちる。CI も同じ入口なので、そういう PR は CI で落ちる（#338）。
devShell の中で `cd web && bun add <パッケージ>`（上げるなら
`bun update <パッケージ>`）を叩けば lockfile ごと書き換わる。**`package.json`
だけを手で直したなら、`--frozen-lockfile` を付けずに `bun install` を 1 回叩いて
lockfile を作り直す。**

**`flake.lock` は Dependabot に出させない。** nix のエコシステムは選べるが
有効にしていないので（理由は ADR 0035）、nixpkgs 側（Go / Bun / `oapi-codegen` /
`playwright-driver`）は手で `nix flake update` を回す。回したあとに
`@playwright/test` を揃える手順は [`.claude/rules/web-toolchain.md`](.claude/rules/web-toolchain.md)。
