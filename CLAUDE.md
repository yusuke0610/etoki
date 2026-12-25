# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with
code in this repository.

## etoki とは

ホワイトボード上のブレスト内容を Vision LLM に解釈させ、GitHub Projects v2 の
draft issue に変換するツール。Go + Gin のバックエンドと、Excalidraw を埋め込んだ
React フロントエンドからなる。**1 人専用で、クラウドに載せて使う**（ADR 0108）。
複数人で使う仕組みは持たない。手元で動かすのは開発と確かめのため。載せる先の
構成はこのリポジトリに置かない（どちらも「スコープ外」）。

## 中核となる思想

設計判断で迷ったらここに立ち返る。**正本は
[README](README.md#中核となる思想)。文言を書き換えるなら README を直す。**

1. **ユーザーはブレスト中に構造を意識してはならない。** issue / epic といった
   概念をブレストフェーズに持ち込まない。
2. **構造は座標から推測せず、LLM に解釈させる。** 付箋の空間的近接やコネクタ
   から構造をルールベースで推測しない。
3. **システムは自動で判断せず、状態を見せて開発者に選ばせる。** 自動同期・
   自動更新・自動作成は行わない。

実装に効く帰結:

- 1 から。構造化の責務はツール側と開発者フェーズに寄せる。
- 2 から。ルールベースで推測する実装を書かない。LLM に渡すのも読む材料（画像、
  要素の生のテキスト、人の囲み）までで、etoki が先に下した結論（近いから同じ
  グループ、など）は渡さない。
- 3 から。すべて開発者の手動トリガーにする。

## 規約の置き場所

**このファイルには全体に効くものだけを置く。** 領域ごとの約束はその
ディレクトリの `CLAUDE.md` にあり、そこを触るときに読み込まれる。

| 場所                               | 中身                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `CONTRIBUTING.md`                  | 仕様の正本・ブランチ・コミット・PR 本文・レビュー対応・マージ・CI        |
| `.github/pull_request_template.md` | PR 本文の雛形                                                            |
| `internal/CLAUDE.md`               | 3 状態判定のデータフロー、保存と実行の記録、ボードの権限                 |
| `internal/**/CLAUDE.md`            | パッケージで閉じる約束（一覧は `internal/CLAUDE.md`）                    |
| `web/CLAUDE.md`                    | 画面をまたぐ約束、報告にブラウザの実行結果を添える                       |
| `web/**/CLAUDE.md`                 | 機能のディレクトリと E2E で閉じる約束（一覧は `web/CLAUDE.md`）          |
| `api/CLAUDE.md`                    | OpenAPI が正本、生成器のバージョン                                       |
| `.claude/rules/`                   | 複数のディレクトリやファイルの種類にまたがるテーマ（触ると読み込まれる） |
| `.claude/skills/`                  | 手順のスキル。使いどころは各 `SKILL.md` の description                   |

`CONTRIBUTING.md` だけは**自動では読み込まれない。ブランチを切る前に読む。**

**分け方は「どこを触るときに要るか」。** 片側だけを触るときにも要る規約
（フロントとバックで一致させる定義など）は遅延して読まれる場所に置かない。
複数のディレクトリにまたがる約束は、共通する上の階層か、`paths` で対象を
名指しした rules に置く（ADR 0111）。**自動で読まれる字数には場面ごとの上限が
あり、`make lint` が数える**（`scripts/rules-budget.ts`、ADR 0140）。

## 開発コマンド

[Nix](https://nixos.org/) 以外はインストール不要。**すべて `nix develop` の中で
実行する。** README にグローバルインストールの手順を書かないこと。例外は GitHub を
扱うスキルが使う `gh` で、ホストに入れる（ADR 0002 の追記）。

`make` は devShell の外や、`flake.nix` / `flake.lock` の違う作業ツリーの devShell
から呼ばれると、`nix develop --command` で自分をやり直す。**`go test` や
`bunx vitest` を直に叩く経路は包まれない。** その作業ツリーの devShell の中で
実行する。

**ターゲットの一覧と中身の正本は [`Makefile`](Makefile)**（`make help`）。
コミット前に通す検査と `make test-e2e` を回す条件は `CONTRIBUTING.md`。Go の
単体テストはパッケージとテスト名で絞る（フロントと E2E は `web/CLAUDE.md`）。

```sh
go test ./internal/domain/ -run TestComputeContentHash_NormalizesUnicode -v
```

`.envrc` があるので、direnv を使うなら `direnv allow` で `cd` 時に devShell が
有効になる。サポートする導線はあくまで `nix develop`。

## アーキテクチャ

### 依存の方向

```text
フロントエンド → Gin ハンドラ → ユースケース層 → port のインターフェース → アダプタ実装
```

ユースケース層がクラウド SDK や GitHub SDK の型を直接参照してはならない。
**コアは特定のクラウド基盤を意識しない。** クラウド SDK を `go.mod` に持ち込まない。

### `internal/` の外に置いたもの

`port/`（インターフェースと境界の DTO）と `etoki.go`（サーバーの組み立て口）は
`internal/` の外にある。外から import できるだけで、**互換は約束しない**（ADR 0001
の追記）。ほかに `cmd/`（実行ファイル）と `migrations/`（SQL を埋め込むだけ）。
**置き場所は動かさない。** 移す日が来たら `port/` と `etoki.go` を一度に移す。

`port/` に足すものも、約束のために作った形に揃える:

- `port/` は `internal/` に依存しない。境界 DTO を自前で持ち、ドメインモデル
  との詰め替えはユースケース層が行う（例: `SyncRun.ContentHash` は `string`）。
- `etoki.New(Options)` は**リポジトリを引数で受け取る**。SQLite の配線を知って
  いるのは `cmd/etoki` だけ。

### HTTP 契約は OpenAPI が正本

**`api/openapi.yaml` が境界の DTO の唯一の定義。Go も TypeScript も生成物。**
手で型を足すと、そこだけ二重定義に戻る（ADR 0011）。契約を変えたら
`make codegen` を実行し、生成物を同じコミットに含める。生成物は手で編集
しない。詳細は `api/CLAUDE.md`。

### フロントとバックで一致させる必要がある定義

**注釈の判定規則とメタデータの形が 2 箇所にある。片方だけ変えると壊れる。**
Go は `internal/domain/scene.go` の `Element.isAnnotation` と `AnnotationMeta`、
TypeScript は `web/src/excalidraw/annotation.ts` の `isAnnotation` と
`AnnotationMeta`。

規則は「`type === "frame"` かつ `customData.etoki` を**メタデータとして読める形で**
持つ」。読める形とは、オブジェクトで、`AnnotationMeta` のキーがどれも、無いか
`null` か文字列であること。etoki が使わないキーは見ない。**frame 単体も、キーの
有無だけも条件にしない。** ブレスト中に使った frame や、他のツールが
`customData` に載せた形の違う値（`null`、`{"granularity":5}` など）を注釈と誤認
する。どれも「メタデータが無い」と同じ扱いにする。

**判定対象は `testdata/annotation-rule.json` に置き、両方から読ませている**
（`internal/domain/annotation_rule_test.go` と
`web/src/excalidraw/annotationRule.test.ts`）。**判定を変えるなら、まずこの
ファイルに case を足す。**

**貼った画像を「参照している」かの規則も 2 箇所にある**（ADR 0074）。Go は
`internal/domain/scene.go` の `Scene.FileIDs`、TypeScript は
`web/src/excalidraw/files.ts` の `referencedFileIds`。規則は「削除されていない
要素の `fileId` が空でなければ参照している。要素の種類は見ない」。**ずれると
送らなかった画像が欠けるか、送った画像が 400 で弾かれる。** 判定対象は
`testdata/file-reference-rule.json`（`internal/domain/file_rule_test.go` と
`web/src/excalidraw/fileReferenceRule.test.ts` が読む）。

**解釈が読んだ画像の要約も 2 箇所で計算する**（ADR 0148）。Go は
`usecase.imageDigest`、TypeScript は `web/src/excalidraw/image.ts` の
`imageDigest`、共有の対象は `testdata/image-digest.json`。

注釈の frame は **Excalidraw のフレームツールで人に作らせる**。etoki は
`customData` を付けるだけ。**frame を自前生成しない線に例外は無い**（ADR 0047）。
ひな形（`web/src/excalidraw/template.ts`）も絵だけを置く。自前で作ると、境界に
またがる要素の帰属を etoki が推測することになる。

**メタデータには粒度のほかに図の種別（`kind`）も載る**（ADR 0047）。選ぶのは
注釈の詳細で、`content_hash` の入力にも解釈のプロンプトにも入る。**種別から図の
読み方を導く実装を書かない。プロンプトに書いても同じ**（中核思想 2）。**ひな形の
選択と種別の選択を自動で結ばない**（中核思想 3）。

## 認証について

**認証はループバックでだけ任意。** 設定しなければ手元で開発するための構成
（ADR 0004・0108）で、既定で `127.0.0.1` にのみバインドする。**認証なしで、または
https の公開 URL（`ETOKI_PUBLIC_URL`）なしでループバックの外にバインドしたら、
`etoki.New` が起動を止める**（ADR 0105 / 0110）。警告に戻さないこと。

**ログインできるのは 1 人だけ**（ADR 0105）。通す相手は `Identity.Subject` で、
`AuthService` がログインの完了とセッションの解決の 2 箇所で照らす。照らす場所を
認証基盤のアダプタに移さないこと（セッションが照らされなくなる）。

GitHub App を設定するとログインを要求する（ADR 0015）。**ログインは誰であるかを
決めるだけで、GitHub は認証の有無によらず PAT 1 本で叩く**（ADR 0106）。ログインで
受け取った GitHub のトークンは、誰であるかを確かめたら捨てる。**保存も更新も
しない**（利用者ごとのトークンに戻すなら ADR 0106 から見直す）。

| 差し替える対象         | 継ぎ目                   |
| ---------------------- | ------------------------ |
| 誰であるかを決める基盤 | `port.IdentityProvider`  |
| セッションの置き場所   | `port.SessionRepository` |

- **ボードも LLM の上限もジョブも、利用者で分けない**（ADR 0124）。利用者を
  ユースケース層へ運ぶ口は持たない。誰として通ったかはリクエストのログに載せるだけ。
- **GitHub クライアントは `ETOKI_GITHUB_TOKEN` だけで組み立てる**（`cmd/etoki`）。
  認証の設定を見て分岐しない。App のインストール経由の経路は持たない（ADR 0106）。

ボードの権限は `internal/CLAUDE.md`。Gin ハンドラの約束と Origin 検証は
`internal/httpapi/CLAUDE.md`。

## 貢献の手順

**ブランチ・コミット・PR 本文・レビュー対応・マージの正本は `CONTRIBUTING.md`。**

- **仕様の正本はマージまで issue、マージ後はコード。** 閉じた issue を仕様の
  根拠にしない。
- **`main` を起点に `<prefix>/<短い説明>` でブランチを切る。`main` に直接
  コミットしない。**
- コミットは Conventional Commits 形式（`feat(scope): 要約`）。要約は英語、本文は
  日本語で「なぜそうしたか」。常に緑のコミットにする。
- **PR 本文は `.github/pull_request_template.md` の見出しに沿って埋める。**
- **マージの条件は変更の重さで分ける。** 重い（GitHub への書き込み・
  マイグレーション・認証）は仕上げてユーザーに渡す。

## 実装の進め方

- **テストを先に書く。** 特に状態判定と冪等性は、テストケースを提示して合意して
  から実装する。
- 外部サービスに触れる部分はインターフェースを先に切り、テストではフェイク実装
  を使う。
- Go は慣用的な書き方を優先する。一般的でない書き方には理由をコメントで添える。
- **設計判断を下したら `docs/adr/` に記録する**（索引は `docs/adr/README.md`）。
- 判断できないときは実装を止めて質問する。
- **コミット前に `/rv` を実行する**（`.claude/skills/rv/SKILL.md`）。
- **CodeRabbit のレビューは `@coderabbitai full review` で依頼して初めて付き、
  枠は 1 時間に 1 本。** PR を作ったセッションは自分で見回らず、見回りのセッションに
  渡す（`/pr-watch` の「受け取り口」）。

## スコープ外（このリポジトリに入れない）

- Terraform / OpenTofu などの IaC、IAM ロール設計
- 特定クラウド基盤前提の実装（Bedrock / Vertex AI アダプタ等）
- デプロイ先の構成、CI/CD のデプロイ部分（lint / test を回す CI と、イメージを作って
  GHCR に送る CI は可。ADR 0109）
- 複数人で使うための仕組み（ADR 0108）
- Postgres 実装（インターフェースのみ用意）
- GitHub → ボードへの逆方向同期
- ボードのスナップショット / バージョニング
- 差分の自動検知による自動再同期
- draft issue へのラベル付与（GitHub の仕様上できない。識別が必要なら
  Projects v2 のカスタムフィールドを使う）
- ボードの共有（招待・ロール）。招待できる相手がいない（ADR 0107）
- GitHub 側の権限を etoki に複製すること。必ず古くなる（ADR 0017）
