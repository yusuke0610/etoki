SHELL := bash
.DEFAULT_GOAL := help

# devShell の外から呼ばれたら、nix develop の中で make をやり直す。
#
# devShell に入り忘れても道具の無いまま走らないようにするため。README と
# CLAUDE.md の「すべて nix develop の中で実行する」を、書き手の記憶ではなく
# Makefile 側で満たす。
#
# 印は flake.nix の devShell が渡す ETOKI_DEVSHELL を見る。IN_NIX_SHELL では
# 判定しない。あれは「何かの nix shell の中」としか言わないので、別プロジェクト
# の shell から呼ぶと包み直しを飛ばしてしまう。direnv を使っているなら
# devShell がすでに有効なので、ふつうはこの分岐には来ない。flake.nix か
# flake.lock を変えたあと、direnv が読み直す（cd し直す）までは来る（下の値の比較）。
#
# 印の有無ではなく値を比べる。値は flake.nix と flake.lock の中身のハッシュで
# （作り方は flake.nix のコメント）、ここでは同じものをこの作業ツリーのファイル
# から作る。有無だけを見ると、本体の devShell を読んだ端末から worktree で
# 呼んだとき、本体の flake.lock の道具のまま走る（#401）。
#
# sha256sum は devShell にある（coreutils）が、外から呼ばれた macOS には無いことが
# あるので shasum に落とす。
#
# 読むのは make の作業ディレクトリ（$(CURDIR)、$(shell) はそこで走る）の 2 つ。
# Makefile の場所から組まないのは、$(dir) や $(abspath) が空白で語に割り、空白を
# 含むパスで cd に失敗するため。ほかのターゲットもリポジトリのルートで走る前提。
ETOKI_DEVSHELL_ID := $(shell cat flake.nix flake.lock | \
	{ if command -v sha256sum >/dev/null 2>&1; then sha256sum; else shasum -a 256; fi; } | \
	cut -d' ' -f1)

# 値が空なら（ハッシュを作れなかった）、合っているとは見なさず包み直す。空どうしを
# 一致とすると、devShell の外で印も空のとき、ホストの道具のまま走る。
ETOKI_DEVSHELL_MATCH := $(if $(ETOKI_DEVSHELL_ID),$(filter $(ETOKI_DEVSHELL_ID),$(ETOKI_DEVSHELL)))

ifeq ($(ETOKI_DEVSHELL_MATCH),)

# 包み直した先でも合わないなら止める。同じ値を 2 か所で作っているので、作り方が
# ずれると包み直しを繰り返し続ける。印は包み直すときに立てる（nix-develop）。
ifdef ETOKI_DEVSHELL_REWRAPPED
$(error devShell に入り直しても ETOKI_DEVSHELL が合いません（devShell: $(ETOKI_DEVSHELL)、作業ツリー: $(ETOKI_DEVSHELL_ID)）。flake.nix と Makefile の印の作り方を揃えてください)
endif

# 目標はまとめて 1 回だけ包む。ターゲットごとに包むと、dev のように $(MAKE) を
# 呼ぶターゲットで nix develop が入れ子になる。
NIX_GOALS := $(or $(MAKECMDGOALS),$(.DEFAULT_GOAL))

.PHONY: $(NIX_GOALS) nix-develop

$(NIX_GOALS): nix-develop
	@:

nix-develop:
	@command -v nix >/dev/null 2>&1 || { \
		echo "nix が見つかりません。https://nixos.org/download を参照してください。" >&2; \
		exit 1; \
	}
	@# 先頭の + は -n でもこの行を実行させる指定。飛ばすと make -n が
	@# 「nix develop を呼ぶ」としか出さず、中で何が走るのか見えない。-n 自体は
	@# MAKEFLAGS で中の make に渡るので、実際に走るのは包み直しまで。
	@# warn-dirty は切る。作業中は常に uncommitted な木で走るので、残すと make の
	@# たびに同じ警告が出て本当の警告が埋もれる。--no-print-directory は、
	@# MAKELEVEL が上がって Entering/Leaving directory が出るのを止める。
	@# $(MAKE) とは書かない。外側の make（macOS なら 3.81）を呼び直すことになり、
	@# devShell が固定している gnumake が使われない。make migrate DB_PATH=… の
	@# ような指定は MAKEFLAGS が環境変数として引き継がれるので書き足さずに届く。
	@# ETOKI_DEVSHELL_REWRAPPED は、包み直した先でまた包み直さないための印（上）。
	+ETOKI_DEVSHELL_REWRAPPED=1 nix develop --option warn-dirty false \
		--command make --no-print-directory $(NIX_GOALS)

else

BIN_DIR := bin
BINARY  := $(BIN_DIR)/etoki
WEB_DIR := web
DB_PATH ?= etoki.db

# make try-fake で etoki と偽の GitHub / LLM を立てる先。etoki のほうは etoki 自身と
# 同じ ETOKI_ADDR で変える（README）。make test-e2e-stack は、手元の try-fake や
# make dev と並べて回せるよう別のポートを渡す（web/e2e-stack/addresses.ts）。
# export しないので、ここで既定を置いても start や dev-api には効かない。
ETOKI_ADDR ?= 127.0.0.1:8080
FAKE_ADDR ?= 127.0.0.1:8090

# make measure-llm で本物の LLM に絵解きさせる組と、etoki を立てる先（#505）。
# 既定は、いまの既定のモデルと 1 つ前の既定のモデルを、2 つの effort で比べる。default は
# effort を送らない（モデルの既定）。手元の try-fake や make dev と並べて回せるよう、
# 立てる先は分けてある。
MEASURE_MODELS ?= claude-opus-5 claude-opus-5-6
MEASURE_EFFORTS ?= medium high
MEASURE_REPEAT ?= 2
MEASURE_ADDR ?= 127.0.0.1:8095
MEASURE_DIR ?= $(WEB_DIR)/e2e-output/measure/$(shell date +%Y%m%d-%H%M%S)

# 版。ビルドのたびにバイナリへ埋める（internal/version、ADR 0109）。
#
# **git に訊く。** Go が VCS から埋める値は、作業ツリー（.claude/worktrees/）の
# 中では外側のチェックアウトの版になる。git の外（展開したソースなど）では空に
# なり、バイナリは Go の値か (devel) を言う。そのときは VERSION=… で渡す。
# タグは打たないので、ふつうはコミットの短い SHA になる。
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null)
GO_LDFLAGS = -X github.com/yusuke0610/etoki/internal/version.value=$(VERSION)

# ローカルで動かすときの鍵の置き場（gitignore 済み）。無くてもよい。
#
# make の include ではなく shell の `.` で読む。include すると `$` を含む値が
# make の変数展開に食われ、書き手側から逃がす手段が無い。shell なら
# クォートの規則が普段 export を書くときと同じになる。
#
# 読むのは recipe の中だけで、Go 側は環境変数しか見ない。クラウドに載せる
# ときも設定は環境変数で渡すので（ADR 0108）、バイナリに設定ファイルを読む
# 経路を別に持たせない。
ENV_FILE := .env
LOAD_ENV := set -a; [ -f $(ENV_FILE) ] && . ./$(ENV_FILE); set +a;

.PHONY: help setup dev dev-api dev-web build build-api build-web build-fakeupstream start \
        try-fake fake-stack measure-llm dist image image-check \
        test test-go test-race test-web test-scripts test-e2e test-e2e-stack lint lint-go lint-web lint-docs lint-fmt \
        lint-nix lint-actions lint-sh lint-rules fmt \
        codegen codegen-go codegen-web migrate token-report mutate clean reset-db vulncheck audit-web

help: ## ターゲット一覧を表示する
	@echo "使い方: make <target>"
	@echo
	@grep -hE '^[a-zA-Z0-9_-]+:.*?## ' $(MAKEFILE_LIST) \
		| sort \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-13s\033[0m %s\n", $$1, $$2}'

setup: ## 依存関係を取得し DB を初期化する
	go mod download
	@# lockfile の版だけを入れ、lockfile では package.json を満たせなければ落とす
	@# （#338）。固定しないと bun は lockfile を黙って書き換え、レジストリから
	@# 解決し直した版を入れる。CI もこの入口を通るので、レビューしていない版で
	@# lint / test / E2E が走る。bun は CI=true でも固定しない。依存を足すときは
	@# bun add などで lockfile を作り直し、一緒にコミットする（CONTRIBUTING.md の
	@# 「依存の更新」）。
	cd $(WEB_DIR) && bun install --frozen-lockfile
	$(MAKE) migrate

dev: ## バックエンドとフロントエンドを同時に起動する
	@# `kill 0` はプロセスグループ全体を落とす。Ctrl-C や異常終了で
	@# air と bun のどちらかが取り残されるのを防ぐために trap で囲んでいる。
	@trap 'kill 0' EXIT INT TERM; \
	$(MAKE) dev-api & \
	$(MAKE) dev-web & \
	wait

dev-api: ## バックエンドのみ起動する（ホットリロード有効）
	@# 鍵が要るのはサーバーだけなので、$(ENV_FILE) を読むのもサーバーを起動する
	@# ターゲット（dev-api と start）だけにする。migrate は ETOKI_DB_PATH しか
	@# 要らず、それは DB_PATH で渡している。
	$(LOAD_ENV) air

dev-web: ## フロントエンドのみ起動する（ホットリロード有効）
	cd $(WEB_DIR) && bun run dev

build: build-api build-web ## バイナリとフロントエンドのビルド成果物を生成する

start: build ## ビルド済みの成果物で起動する（dev サーバーを使わない）
	@# 配布する構成と同じ形で動かす。ETOKI_WEB_DIR を渡さないと画面を配らない
	@# ので（ADR 0032）、ここで渡す。ブラウザは :8080 側にいることになるため、
	@# GitHub App の Callback URL と ETOKI_PUBLIC_URL もそちらに合わせる。
	$(LOAD_ENV) ETOKI_WEB_DIR=$(WEB_DIR)/dist $(BINARY)

try-fake: build build-fakeupstream ## 偽の GitHub / LLM に向けて、ビルド済みの etoki を通しで動かす
	@# 手元の確認用で、make test にも CI にも入れない（ADR 0050）。CI で回す通しは
	@# make test-e2e-stack（ADR 0097）で、起動は同じ fake-stack を通る。
	@$(MAKE) --no-print-directory fake-stack

fake-stack:
	@# 起動の手順と、DB を作り直す・鍵を外す・片方が落ちたら両方止める理由は
	@# scripts/fake-stack.sh。ここではビルドしない。make test-e2e-stack の
	@# Playwright が webServer として直に呼ぶので、ビルドは呼ぶ側で済ませる。
	@# バイナリと画面の置き場所はここから渡す（スクリプトに既定を持たせない）。
	@BIN_DIR="$(BIN_DIR)" WEB_DIST="$(WEB_DIR)/dist" \
		ETOKI_ADDR="$(ETOKI_ADDR)" FAKE_ADDR="$(FAKE_ADDR)" \
		scripts/fake-stack.sh

measure-llm: build ## 本物の LLM に 4 枚のボードを絵解かせ、組ごとの結果を控える（課金される。MEASURE_MODELS / MEASURE_EFFORTS / MEASURE_REPEAT で組を変える）
	@# 鍵は .env か環境変数の ETOKI_LLM_API_KEY から。手順は scripts/measure-llm.sh、
	@# 絵解く手順とボードは web/e2e-measure/。テストではないので test にも CI にも
	@# 入れない。
	@$(LOAD_ENV) BIN_DIR="$(BIN_DIR)" WEB_DIST="$(WEB_DIR)/dist" WEB_DIR="$(WEB_DIR)" \
		ETOKI_ADDR="$(MEASURE_ADDR)" OUT_DIR="$(MEASURE_DIR)" \
		MODELS="$(MEASURE_MODELS)" EFFORTS="$(MEASURE_EFFORTS)" REPEAT="$(MEASURE_REPEAT)" \
		scripts/measure-llm.sh

build-fakeupstream:
	go build -o $(BIN_DIR)/etoki-fakeupstream ./cmd/etoki-fakeupstream

build-api:
	go build -ldflags "$(GO_LDFLAGS)" -o $(BINARY) ./cmd/etoki

dist: build-web ## イメージに詰める linux/amd64 の配布物を dist/ に作る。版は VERSION（既定は git describe）
	@# 道具は devShell のものだけを使う（ADR 0002）。Dockerfile はここで作ったものを
	@# 詰めるだけで、自分ではビルドしない（ADR 0109）。置き場所は dist/ に固定する。
	@# 変数にすると、make dist DIST=… で消す先（下の rm）を外から変えられる。
	@# CGO を切るのは、SQLite（modernc）が純 Go で、手元の OS / CPU を問わず
	@# linux/amd64 向けにそのまま組めるため。-trimpath は、手元のパスをバイナリに
	@# 残さないため。
	@# 公開のイメージは配布にあたるので、Go の依存のライセンスを写す（ADR 0109）。
	@# etoki 自身は LICENSE を置くので外す。go-licenses の警告（アセンブリを読め
	@# ない、など）は落ちたときだけ見せる。GOROOT を渡すのは、go-licenses が標準
	@# ライブラリをそのパスで見分けるため。無いと標準ライブラリを依存と取り違えて
	@# 落ちる（google/go-licenses#149）。go-licenses は LICENSE しか写さないので、
	@# モジュールの根にある NOTICE 類（取り込んだコードの表示）は別に写す。Go 本体
	@# （標準ライブラリ）は go-licenses が数えず、Nix の Go は LICENSE を持たないので、
	@# Go のリポジトリから写したもの（third_party/go/LICENSE）を置く。
	@# pipefail を付けるのは、依存の一覧（go list）が落ちたときに NOTICE 類を写さない
	@# まま進まないようにするため。
	@if [ -z "$(VERSION)" ]; then \
		echo "VERSION が空です。git の外で作るなら VERSION=… を渡してください"; exit 1; \
	fi
	rm -rf dist
	@set -eo pipefail; dir=dist/linux_amd64/etoki; \
	mkdir -p "$$dir"; \
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 \
		go build -trimpath -ldflags "$(GO_LDFLAGS)" -o "$$dir/etoki" ./cmd/etoki; \
	cp -R $(WEB_DIR)/dist "$$dir/web"; \
	cp LICENSE "$$dir/LICENSE"; \
	goroot="$$(go env GOROOT)"; \
	GOROOT="$$goroot" GOOS=linux GOARCH=amd64 go-licenses save ./cmd/etoki --save_path "$$dir/licenses" \
		--ignore github.com/yusuke0610/etoki 2>dist/go-licenses.log \
		|| { cat dist/go-licenses.log; exit 1; }; \
	GOOS=linux GOARCH=amd64 go list -deps -f '{{with .Module}}{{.Path}} {{.Dir}}{{end}}' ./cmd/etoki \
		| sort -u | while read -r mod moddir; do \
			[ "$$mod" = github.com/yusuke0610/etoki ] && continue; \
			for f in "$$moddir"/NOTICE* "$$moddir"/THIRD-PARTY-NOTICES*; do \
				[ -f "$$f" ] || continue; \
				mkdir -p "$$dir/licenses/$$mod"; \
				cp "$$f" "$$dir/licenses/$$mod/"; \
			done; \
		done; \
	mkdir -p "$$dir/licenses/go"; \
	cp third_party/go/LICENSE "$$dir/licenses/go/LICENSE"
	@# DB の置き場所の雛形。Dockerfile が持ち主ごと写す（RUN を置かないため）。
	mkdir -p dist/data

image: dist ## dist/ の配布物を linux/amd64 のコンテナイメージに詰める（ホストの docker を使う）
	@# docker は devShell に入れない。デーモンはホストのもので、gh と同じ扱い
	@# （ADR 0002 の追記）。--platform を渡すのは、手元が amd64 でなくても
	@# Cloud Run が引く linux/amd64 で組むため（Dockerfile に RUN が無いので真似は
	@# 要らない）。source のラベルは、GHCR がイメージをこのリポジトリに結ぶのに使う。
	docker build --platform linux/amd64 \
		--label "org.opencontainers.image.source=https://github.com/yusuke0610/etoki" \
		--label "org.opencontainers.image.revision=$$(git rev-parse HEAD)" \
		--label "org.opencontainers.image.version=$(VERSION)" \
		--label "org.opencontainers.image.licenses=MIT" \
		-t "etoki:$(VERSION)" .

image-check: image ## イメージが起動し、版・/healthz・画面を返すかを確かめる（ホストの docker を使う）
	@# 手元に docker のデーモンが無くても PR で確かめられるよう、イメージの
	@# ワークフローもこれを通る（ADR 0109）。DB は使い捨てのボリュームに作り、
	@# ホストの空いているポートにだけ出す。落ちても片付けてから抜ける。
	@# イメージはループバックの外（0.0.0.0）で待ち受けるので、認証と https の公開 URL を
	@# 設定しないと起動しない（ADR 0105 / 0110）。確かめるのは起動・/healthz・画面だけ
	@# なので、使い捨ての値を渡す。GitHub には繋がない（ログインを始めない限り使われ
	@# ない）。公開 URL は届かない名前（.invalid）にしておく。curl はループバックの
	@# Host で叩くので、その名前を引くことはない。
	@name="etoki-check-$$$$"; \
	cleanup() { \
		status=$$?; \
		trap - EXIT INT TERM; \
		docker rm -f "$$name" >/dev/null 2>&1 || :; \
		docker volume rm "$$name" >/dev/null 2>&1 || :; \
		exit "$$status"; \
	}; \
	trap cleanup EXIT INT TERM; \
	docker run --rm "etoki:$(VERSION)" version | grep -qxF "etoki $(VERSION)" \
		|| { echo "image-check: etoki version が $(VERSION) を言わない"; exit 1; }; \
	docker volume create "$$name" >/dev/null \
		|| { echo "image-check: ボリュームを作れない"; exit 1; }; \
	docker run --rm -v "$$name:/var/lib/etoki" "etoki:$(VERSION)" migrate \
		|| { echo "image-check: migrate が落ちた"; exit 1; }; \
	docker run -d --name "$$name" -p 127.0.0.1::8080 -v "$$name:/var/lib/etoki" \
		-e ETOKI_GITHUB_APP_CLIENT_ID=image-check \
		-e ETOKI_GITHUB_APP_CLIENT_SECRET=image-check \
		-e ETOKI_ALLOWED_GITHUB_USER_ID=1 \
		-e ETOKI_PUBLIC_URL=https://image-check.invalid \
		"etoki:$(VERSION)" >/dev/null \
		|| { echo "image-check: コンテナを起動できない"; exit 1; }; \
	port=$$(docker port "$$name" 8080/tcp | head -n 1 | sed 's/.*://'); \
	[ -n "$$port" ] || { echo "image-check: 出したポートが分からない"; docker logs "$$name"; exit 1; }; \
	for _ in $$(seq 1 30); do \
		curl -fsS -o /dev/null "http://127.0.0.1:$$port/healthz" 2>/dev/null && break; \
		sleep 1; \
	done; \
	curl -fsS "http://127.0.0.1:$$port/healthz" | grep -qF '"version":"$(VERSION)"' \
		|| { echo "image-check: /healthz が $(VERSION) を言わない"; docker logs "$$name"; exit 1; }; \
	curl -fsS -o /dev/null "http://127.0.0.1:$$port/" \
		|| { echo "image-check: 画面（ETOKI_WEB_DIR）が配られていない"; docker logs "$$name"; exit 1; }; \
	echo "image-check: etoki:$(VERSION) は起動し、版と画面を返した"

build-web:
	cd $(WEB_DIR) && bun run build

test: test-go test-web test-scripts ## Go / フロントエンド / scripts のテストを実行する

test-go: ## Go のテストのみ実行する
	go test ./...

test-race: ## Go のテストを競合の検出つきで実行する（test には含めない）
	@# 絵解きのジョブ、LLM の枠、ボードのロックはプロセスの中の共有の状態に寄りかかる
	@# （ADR 0044 / 0085）。競合を入れてもふつうのテストは緑のままなので、別に回す。
	@# test に含めないのは、ビルドし直しと計測で何倍も掛かり、手元の検査を毎回
	@# 遅くするため。CI では PR ごとに別の job で回る（#619）。
	@# 競合の検出には cgo（C コンパイラ）が要る。devShell の stdenv が渡す。
	go test -race ./...

test-web: ## フロントエンドのテストのみ実行する
	cd $(WEB_DIR) && bun run test

test-scripts: ## scripts/ のテストのみ実行する
	@# vitest ではなく bun test を使う。scripts/ は web/ の外にあり、web の
	@# devDependencies（vitest）を前提にできない。bun は devShell に既にある。
	bun test scripts

test-e2e: ## Playwright で E2E テストを実行する（test には含めない）
	@# 実行のたびに web/e2e-output/screenshots/ が作り直される。UI を変えたときは
	@# ここの画像を報告に添える（web/CLAUDE.md の「報告にブラウザの実行結果を添える」）。
	cd $(WEB_DIR) && bun run test:e2e

test-e2e-stack: build build-fakeupstream ## 実物の etoki と偽の GitHub / LLM に繋いだ E2E を実行する（test にも test-e2e にも含めない）
	@# 起動は Playwright の webServer が fake-stack を呼ぶ（web/playwright.stack.config.ts）。
	@# 画面の約束はモックの E2E（test-e2e）の担当で、ここは画面とサーバーが本物どうしで
	@# 往復できることだけを見る（ADR 0097）。
	cd $(WEB_DIR) && bun run test:e2e-stack

lint: lint-go lint-web lint-docs lint-fmt lint-nix lint-actions lint-sh lint-rules ## Go / フロントエンド / Markdown / Nix / Actions / シェルと整形と、自動で読まれる規約の字数を検査する

lint-go:
	golangci-lint run
	@# gofmt / goimports は formatters に登録してあり run では検査されない。
	@# 整形崩れが緑のまま通らないよう、差分が出たら落とす。
	golangci-lint fmt --diff

lint-web:
	cd $(WEB_DIR) && bun run lint

lint-docs:
	@# 対象と規則は .markdownlint-cli2.yaml にある。引数で glob を渡さないのは、
	@# 検査対象の定義がここと設定ファイルの 2 箇所に散るのを避けるため。
	@# 対象は prettier と同じリポジトリ全体。あちらが整形を、こちらが構造を見る。
	markdownlint-cli2

lint-fmt:
	@# リポジトリ全体を見る。web/ の中から呼ぶと docs/adr やルートの Markdown が
	@# 対象から外れる。除外は .prettierignore と .gitignore が決める。
	prettier --check .

lint-nix:
	@# nix flake check も同じ検査をするが、そちらは CI でしか回らない。手元で
	@# make lint だけ通したときに Nix の整形崩れを見落とさないよう、ここにも置く。
	nixfmt --check flake.nix

lint-actions:
	@# ワークフロー固有の検証。YAML の構文エラーと重複キーは prettier が落とす
	@# ので、ここが見るのは式やコンテキストの誤りと、run: の中のシェル。
	@# シェルを見るのは devShell の shellcheck で、actionlint が自動で拾う。
	actionlint

lint-sh:
	@# actionlint が拾うのはワークフローの run: だけ。スキルが持つスクリプトは
	@# make のどのターゲットからも呼ばれないので、ここで見ないと実行するまで
	@# 壊れたことに気づけない。shellcheck は actionlint のために devShell へ
	@# 既に入っている。scripts/ のシェルは make から呼ばれるが、通しの起動
	@# （fake-stack.sh）は CI の e2e-stack でしか走らないので、同じくここで見る。
	shellcheck .claude/skills/*/*.sh scripts/*.sh

lint-rules:
	@# 自動で読まれる規約（CLAUDE.md 群と .claude/rules/）の字数を、載る場面ごとに
	@# 数えて上限で落とす（#406、ADR 0140）。上限の値はスクリプトの 1 か所だけに置く。
	bun scripts/rules-budget.ts

fmt: ## Go / フロントエンド / Markdown / Nix を整形する
	golangci-lint fmt
	nixfmt flake.nix
	prettier --write .

codegen: codegen-go codegen-web ## api/openapi.yaml から Go / TypeScript の型を再生成する

codegen-go:
	cd api && oapi-codegen --config oapi-codegen.yaml openapi.yaml

codegen-web:
	cd $(WEB_DIR) && bun run codegen

vulncheck: ## 依存と Go ツールチェーンの既知の脆弱性を調べる（通信する）
	@# lint / test には入れない。脆弱性のデータベースを取りに行くので、差分と
	@# 関係なく、外で新しい脆弱性が公開された日に落ちる。CI では別のステップと
	@# 定期実行で回す（ADR 0035）。
	@# Go 本体の脆弱性もここで拾う。flake.lock の Go は Dependabot の
	@# security updates の対象にならない。
	govulncheck ./...

audit-web: ## 画面に同梱される web の依存の advisory を調べ、受け入れたものを外して落とす（通信する）
	@# vulncheck と同じ理由で lint / test には入れない。CI では週 1 の定期実行で
	@# だけ回す（#573）。PR ごとに回すと、差分と関係なく外で公開された日に落ちる。
	@# 受け入れた advisory は .github/bun-audit-accepted.tsv に、基準は ADR 0142。
	bun scripts/web-audit.ts

migrate: ## マイグレーションを適用する
	ETOKI_DB_PATH="$(DB_PATH)" go run ./cmd/etoki migrate

token-report: ## 直近のセッションのトークン消費の内訳を出す（SESSION=JSONL のパスで指定もできる。docs/token-budget.md）
	@# lint には入れない。読むのは Claude Code が手元に残す transcript で、CI には
	@# 存在しない。検査ではなく、削る先を決めるための道具（#125）。
	@# SESSION はクォートして 1 個の引数として渡す。transcript のパスは
	@# ~/.claude/projects/<作業ディレクトリ> の下にあり、空白を含みうる。
	bun scripts/token-report.ts $(if $(SESSION),"$(SESSION)")

mutate: ## 守りを 1 つずつ壊し、テストが落ちるかを確かめる（SPEC=宣言の JSON。手順は /mutate）
	@# 壊したファイルは走らせるたびに戻す。出力は tmp/mutate/ に落とし、画面には
	@# 落ちたかどうかの表だけを出す。SPEC は token-report の SESSION と同じく、
	@# クォートして 1 個の引数として渡す。
	bun scripts/mutate.ts "$(SPEC)"

clean: ## 生成物を削除する（etoki.db には触らない）
	@# DB は生成物ではなく利用者のデータ。sync_runs / sync_items は作成の瞬間に
	@# 控えたもので取り直せない（ADR 0023）。ビルドをやり直すつもりの 1 コマンドで
	@# 消えないよう、消すのは reset-db に分けてある。
	rm -rf $(BIN_DIR) dist $(WEB_DIR)/dist $(WEB_DIR)/node_modules $(WEB_DIR)/e2e-output

reset-db: ## ボードと作成の記録（etoki.db）を消す。etoki を止めて CONFIRM=1 を付ける
	@# 名前と説明で「データを消す」と分かるだけでは足りない。補完や履歴から
	@# 呼ばれても消えないよう、明示の変数を要求する。
	@if [ -z "$(DB_PATH)" ]; then echo "DB_PATH が空です"; exit 1; fi
	@if [ "$(CONFIRM)" != "1" ]; then \
		echo "reset-db は $(DB_PATH) を消します。ボード・メンバー・作成の記録を含み、元に戻せません。"; \
		echo "GitHub に作った draft issue は残りますが、etoki のどこから作ったかは失われます。"; \
		echo "消すなら、etoki を止めてから: make reset-db CONFIRM=1"; \
		exit 1; \
	fi
	@# 接続が残っているうちは消さない。開いている側は消えたファイルを読み書きし
	@# 続け、そのあいだの書き込み（作成の記録を含む）は閉じた時点で失われる。
	@# WAL の接続は DB を一度読むと閉じるまで共有ロックを持ち続けるので、排他で
	@# 開けるかで残りが分かる（SQLite が最後の接続を閉じるときの判定と同じ）。
	@# 止めるのは、ロックで開けないときと、sqlite3 が動かず確かめられないとき
	@# （終了コード 2 以上）。SQL のエラー（1）では止めない。壊れた DB で止めると
	@# reset-db で消せなくなる。無いファイルを渡すと空の DB ができるので、ある
	@# ときだけ試す。確かめてから消すまでのあいだに開かれた接続は防げない。
	@# etoki を止めてから呼ぶ前提（README）の上での、取り違えへの歯止め。
	@if [ -e "$(DB_PATH)" ]; then \
		out=$$(sqlite3 -- "$(DB_PATH)" \
			'PRAGMA locking_mode=EXCLUSIVE; SELECT count(*) FROM sqlite_master;' 2>&1 >/dev/null); \
		rc=$$?; \
		if printf '%s\n' "$$out" | grep -q 'database is locked'; then \
			echo "$(DB_PATH) を開いている接続があるので、消さずに止めました。"; \
			echo "etoki（make dev / make start）や sqlite3 を止めてから、もう一度実行してください。"; \
			exit 1; \
		fi; \
		if [ "$$rc" -gt 1 ]; then \
			echo "sqlite3 で $(DB_PATH) を確かめられないので、消さずに止めました（終了コード $${rc}）。"; \
			[ -z "$$out" ] || printf '%s\n' "$$out"; \
			exit 1; \
		fi; \
	fi
	@# DB_PATH は上書きできるので、空白や glob を含んでも 1 つのパスとして渡す。
	@# 分割や展開を許すと、CONFIRM=1 で認めた範囲より広く消える。
	rm -f -- "$(DB_PATH)" "$(DB_PATH)-shm" "$(DB_PATH)-wal"

endif
