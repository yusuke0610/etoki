---
paths:
  # web/node_modules を拾わないための除外 3 つ。
  - "go.mod"
  - ".golangci.yml"
  - ".markdownlint-cli2.yaml"
  # 整形の対象と printWidth（yamllint を入れない理由の line-length に効く）。
  - ".prettierignore"
  - ".prettierrc.json"
  # 包み直しの印は flake.nix と flake.lock のハッシュ。lint-nix の重ね方と、
  # 整形をルートから呼ぶことは Makefile。
  - "Makefile"
  - "flake.nix"
  - "flake.lock"
  # YAML の検査を足す・変える日に触る先。
  - ".github/workflows/**"
  # 権限（allow / ask / deny）の形。
  - ".claude/settings.json"
---

# ツールチェーン上の非自明な設定

触る前に理由を把握しておくべきもの。消すと壊れる。**理由は設定の隣の
コメントが正本で、ここには「どこにあるか」だけを置く。** コメントを書けない
ものと、置き場所になる設定が無いものだけは、ここに理由を書く。フロント
エンド側は `.claude/rules/web-toolchain.md`、生成器は `api/CLAUDE.md`。

- **`web/node_modules` を拾わないための除外 3 つ** — `go.mod` の `ignore ./web`、
  `.golangci.yml` の `exclusions.paths: ^web/`、`.markdownlint-cli2.yaml` の
  `gitignore: true`。**どれも `bun install` 後にしか再現しない**ので、
  `bun install` する前の作業ツリーでは消しても緑のまま通る。理由は各ファイルの
  コメント。
- **`.prettierignore`** と、**整形を必ずリポジトリのルートから呼ぶこと** —
  理由は `.prettierignore` と Makefile の `lint-fmt` のコメント。
- **Makefile の `ETOKI_DEVSHELL` による包み直し** — 印の値を比べる理由と、包み
  直しの中で `$(MAKE)` と書かない理由は Makefile の冒頭と `nix-develop` の
  コメント。印（`ETOKI_DEVSHELL`）の値の作り方と、`shellHook` ではなく
  derivation の環境に置く理由は `flake.nix` のコメント。
- **devShell の `GOTOOLCHAIN=local`** — 理由は `flake.nix` のコメント。
- **`nix flake check` は Nix コードのフォーマット検査のみ**（ADR 0002）。同じ
  検査を `make lint`（`lint-nix`）にも重ねている理由は Makefile のコメント。
- **YAML を見ているのは prettier と actionlint。yamllint は入れていない。**
  構文エラーと重複キーは prettier がパースに失敗して落とす。yamllint を足して
  増えるのは `document-start` のような様式の指摘だけで、`line-length` は
  prettier の `printWidth` と食い違う。ワークフロー固有の検証（式、
  コンテキスト、`run:` の中のシェル）は actionlint の担当。
- **`ci.yml` の job 名は、main のルールセット「Require CI」の必須の check 名。**
  ルールセットはリポジトリの設定でコメントを書けないので、ここに置く。名前を
  変える・job を足す・減らす手順は `CONTRIBUTING.md`「必須の check」（ADR 0133）。
- **`.claude/settings.json` の権限。** 判断は ADR 0151。JSON にコメントを書けない
  ので、形の理由をここに置く。
  - **`Bash(gh api:*)` は読み取りに限定できない。** `gh api -X POST` も同じ許可に
    入る。指摘の取得と返信、PR の作成に要るので入れていて、**POST も通す判断。**
    マージに届くものは、`allow` より先に見られる `ask` で当てる。
  - **`ask` は `-X PUT` ではなく、値（`*PUT*`）で当てる。** `gh api -X PUT:*` と
    書くと、後ろに置いた `-X PUT`・`-XPUT`・`--method=PUT` が抜ける。代わりに、
    題名や本文に PUT などの語を直に書いたものと、`$(…)` の結果を埋めたもの（値が
    分からない）は、読むだけでも訊かれる。
  - **それでも抜ける形がある。訊かれるのを避けるために使わない。** 小文字の
    `-X put`（`gh` が大文字にして送る）、GraphQL の本文をファイルで渡す形、`-X` の
    無い POST での更新（`pulls/<番号>` に `-f state=closed` など）。
  - **push の許可は `git push -u origin HEAD` の 1 つだけ。** `git push:*` では、
    どの枝にも確認なしで届く。この形でも、main に居れば main に届く（ADR 0151）。
    `deny` は force push の書き方を並べたもので、`+` は refspec での force。
    push の後ろに別のコマンドをつなぐと、そちらの `-f` に当たって拒否されることが
    ある（`cut -f1` で起きた）。push は単独で打つ。
  - **`make` は、CI が PR で呼ぶものを入れる。** `/issue-to-pr` が、落ちた job と同じ
    ものを手元で回し直すのに要る。CI に足したら、ここにも足す（#632）。`setup` だけは
    入れない。手元の DB にマイグレーションを当てる。
  - **`Bash(echo:*)`** は、`/rv` が検査の終了コードを出すのに要る。
