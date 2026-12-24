{
  description = "etoki — ブレストの絵を解いて、GitHub の設計に落とす";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "x86_64-darwin"
        "aarch64-darwin"
      ];

      # flake-utils を入力に足さずに済ませるための最小ヘルパー。
      # 依存を増やさない方が flake.lock の更新も追いやすい。
      forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in
    {
      devShells = forAllSystems (
        pkgs:
        let
          # go1.26.12 は Go 標準ライブラリの脆弱性（GO-2026-7037 / 7049 / 7051 /
          # 7052、net/http など）を直した版で、make vulncheck が go1.26.11 では
          # 落ちる。nixos-unstable にはまだ来ていないので、nixpkgs の master が
          # 上げたのと同じ版とハッシュで go_1_26 だけを差し替える（nixpkgs 側の
          # 1.26.nix の差分は version と src の hash だけ）。
          #
          # **nixos-unstable が 1.26.12 以降になったら、これを消して go_1_26 に
          # 戻す。** 残すと nix flake update で上がった版を古い版で上書きする。
          go_1_26 = pkgs.go_1_26.overrideAttrs (
            finalAttrs: _: {
              version = "1.26.12";
              src = pkgs.fetchurl {
                url = "https://go.dev/dl/go${finalAttrs.version}.src.tar.gz";
                hash = "sha256-e6hJwtfQxIXHm+RGcKNpMQbmwWrbNz2NUPkvW9EAPAE=";
              };
            }
          );
        in
        {
          default = pkgs.mkShell {
            name = "etoki";

            # Makefile が「この作業ツリーの devShell の中か」を判定するための印。
            # shellHook ではなく derivation の環境に置く。nix develop も nix-direnv も
            # derivation の環境変数は必ず渡すが、shellHook が走るかは経路によって
            # 変わるため。
            #
            # 値は flake.nix と flake.lock の中身のハッシュで、Makefile が同じ値を
            # 計算して比べる。"1" のような固定値だと、本体の devShell を読んだ端末から
            # worktree（.claude/worktrees/*）に入ったとき印が立ったままになり、
            # 包み直しが起きずに本体の flake.lock の道具で検査する（#401）。道具を
            # 決めるのはこの 2 つなので、中身が同じなら入り直さずに済む。
            ETOKI_DEVSHELL = builtins.hashString "sha256" (
              builtins.readFile ./flake.nix + builtins.readFile ./flake.lock
            );

            # バージョンは二重に固定している:
            #   - どの Go / Bun が入るかは flake.lock の nixpkgs リビジョンが決める
            #   - Go は go_1_26 と系列を明示し、nix flake update が想定外の
            #     メジャー移行を静かに持ち込まないようにする
            packages = with pkgs; [
              go_1_26
              gopls
              golangci-lint
              air
              bun
              sqlite
              gnumake
              # api/openapi.yaml から Go の型を生成する。go.mod の tool ディレクティブ
              # ではなくここに置くのは、生成器を require に足すと kin-openapi 一式が
              # アプリの依存グラフに乗り、x/net などの共有依存まで引き上げられて
              # しまうため。go.mod は動かすものの依存だけに保つ（ADR 0011）。
              oapi-codegen
              # Markdown の検査と、リポジトリ全体の整形。web/package.json では
              # なくここに置くのは、対象が docs/adr やルートの CLAUDE.md まで及ぶ
              # ので、web/ の依存として持つと「フロントエンドを触らない変更」で
              # 道具が入らないことになる。
              markdownlint-cli2
              prettier
              # Nix の整形。formatter output と同じものを Makefile から直接呼ぶ。
              # `nix fmt` 経由にすると、検査（nixfmt --check）と整形で呼び方が
              # 2 つになる。他のターゲットと同じく道具をそのまま呼ぶ。
              nixfmt
              # GitHub Actions の検証。shellcheck を併せて入れるのは、actionlint が
              # あれば自動で拾い、run: の中のシェルまで見るため。
              actionlint
              shellcheck
              # 依存と Go ツールチェーンの既知の脆弱性を調べる（make vulncheck）。
              # Go 本体は flake.lock が決めていて Dependabot の security updates の
              # 対象にならないので、ここで調べないと気づく経路が無い（ADR 0035）。
              govulncheck
              # イメージに、焼いた Go の依存のライセンスを写す（make dist、ADR 0109）。
              # 本文を推測で書かないため、各モジュールのファイルをそのまま写す道具に
              # 任せる（ADR 0070 と同じ線）。
              go-licenses
            ];

            shellHook = ''
              # go.mod の go ディレクティブが nixpkgs の Go より新しいと、Go は
              # ツールチェーンを勝手にダウンロードしようとする。それをすると
              # Nix によるバージョン固定が意味を失うので、必ず local に固定する。
              export GOTOOLCHAIN=local

              export ETOKI_DB_PATH="''${ETOKI_DB_PATH:-$PWD/etoki.db}"

              # Playwright にブラウザを自前でダウンロードさせない。npm 側の取得は
              # flake.lock の外側で起きるため、固定が効かなくなる。web の
              # @playwright/test は、ここで渡すブラウザ（playwright-driver）と
              # 同じバージョンに固定しておく必要がある（ADR 0012）。
              #
              # E2E が使うのは Chromium だけなので、Firefox と WebKit は外す。
              # 全部入りは 2 倍以上の量を落とし、使わない WebKit の取得の失敗で CI が
              # 落ちたこともある。**`browsers-chromium` に替えない。** headless の
              # 起動に要る chromium-headless-shell が入っておらず、E2E が起動しない。
              export PLAYWRIGHT_BROWSERS_PATH="${
                pkgs.playwright-driver.selectBrowsers {
                  withFirefox = false;
                  withWebkit = false;
                }
              }"
              export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

              # 対話的に入ったときだけ挨拶する。Makefile は devShell の外から
              # 呼ばれるたびに nix develop --command で包み直すので、無条件に
              # 出すと make のたびにこの 1 行が混ざる。
              if [[ $- == *i* ]]; then
                echo "etoki devShell: $(go version | cut -d' ' -f3), bun $(bun --version)"
              fi
            '';
          };
        }
      );

      # .envrc から参照する。nix-direnv を別途グローバルに入れさせるのではなく
      # ここから取り出すことで、バージョンが flake.lock に固定される。
      packages = forAllSystems (pkgs: {
        inherit (pkgs) nix-direnv;
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt);

      # checks は意図的に Nix コードのフォーマット検査だけに絞っている。
      # Go / フロントエンドのビルドを derivation 化すると vendorHash と
      # Bun のオフライン取得の保守コストが高くつくため、そちらは Makefile と
      # CI に任せる。判断の経緯は docs/adr/0002-toolchain.md を参照。
      checks = forAllSystems (pkgs: {
        nix-fmt =
          pkgs.runCommand "check-nix-fmt"
            {
              nativeBuildInputs = [ pkgs.nixfmt ];
            }
            ''
              nixfmt --check ${./flake.nix}
              touch $out
            '';
      });
    };
}
