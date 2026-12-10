// Command etoki は etoki サーバーの起動とマイグレーション適用を行う。
//
// ここは配線だけに留め、ロジックを置かない。どのアダプタで組み立てたかを
// 1 か所で読めるようにしておくため。以前は、クラウド固有のアダプタが要る
// 利用者がこの main を写して独自の実装を差し込む前提だったが、その約束は
// 外した（ADR 0001 の追記）。
package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki"
	githubauth "github.com/yusuke0610/etoki/internal/adapter/auth/github"
	"github.com/yusuke0610/etoki/internal/adapter/github"
	"github.com/yusuke0610/etoki/internal/adapter/llm"
	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
	"github.com/yusuke0610/etoki/internal/version"
	"github.com/yusuke0610/etoki/port"
)

// usage は const ではなく var。実行の上限の既定値（ADR 0044）は数値と
// time.Duration なので、文字列にするのが定数式にならない。
var usage = `usage:
  etoki                 サーバーを起動する
  etoki migrate         マイグレーションを適用する
  etoki version         動いている版を表示する
  etoki claim [--yes] <login>
                        所有者の無いボードを引き受ける。引き当てた相手を
                        見せて確かめる（--yes で省く）
  etoki grants [--login <login>]
                        MCP のクライアントに許した接続を一覧する
  etoki revoke [--yes] <grant-id>
  etoki revoke [--yes] --login <login>
                        接続を取り消す。--login はその利用者の接続をすべて。
                        取り消す前に対象を見せて確かめる（--yes で省く）

environment:
  ETOKI_ADDR            リッスンアドレス（既定: ` + etoki.DefaultAddr + `）
                        ループバックの外へ広げるなら、認証と https の公開 URL
                        （ETOKI_PUBLIC_URL）が要る（無ければ起動しない）
  ETOKI_ALLOWED_ORIGINS 追加で許すオリジン（カンマ区切り）。ループバックと
                        公開 URL（ETOKI_PUBLIC_URL）は常に許す。
                        オリジンの形でなければ起動しない
  ETOKI_DB_PATH         SQLite ファイルのパス（既定: ` + defaultDBPath + `）
  ETOKI_WEB_DIR         ビルド済みフロントエンドの置き場所（例: web/dist）
                        未設定なら画面を配らない（make dev では Vite が配る）
  ETOKI_LOG_FORMAT      ログの形（text / json、既定: ` + defaultLogFormat + `）
                        json は 1 行 1 JSON。基盤のログの仕組みに読ませる向け
  ETOKI_LLM_BASE_URL    LLM のエンドポイント（既定: ` + llm.DefaultBaseURL + `）
                        鍵を設定しているなら、http はループバックだけ
  ETOKI_LLM_API_KEY     LLM の API キー（認証不要なら未設定でよい）
  ETOKI_LLM_MODEL       モデル ID（既定: ` + llm.DefaultModel + `）
  ETOKI_LLM_TIMEOUT     LLM の 1 回の呼び出しを待つ上限（既定: ` + etoki.DefaultLLMCallTimeout.String() + `）
                        出力を直させる呼び直しがあれば、その回数ぶんまで待つ
  ETOKI_LLM_THINKING    disabled で思考を切らせる（既定: モデルに任せる）
                        手元の LLM 向け。Anthropic の接続先では起動時に断る
  ETOKI_LLM_EFFORT      思考の深さ（low / medium / high / xhigh / max）
                        未設定なら送らず、モデルの既定に任せる
  ETOKI_LLM_MAX_CONCURRENT     1 人が同時に走らせられる解釈・図の生成の数
                               （既定: ` + strconv.Itoa(etoki.DefaultLLMMaxConcurrent) + `）
  ETOKI_LLM_RATE_LIMIT         ETOKI_LLM_RATE_WINDOW のあいだに始められる回数
                               未設定なら無制限。単独で設定してよく、
                               そのとき窓は既定になる
  ETOKI_LLM_RATE_WINDOW        回数を数える窓（既定: ` + etoki.DefaultLLMRateWindow.String() + `）
                               単独では設定できない（回数の上限が要る）
  ETOKI_GITHUB_TOKEN    GitHub の classic PAT（scope は repo と project）
                        認証を設定しても、GitHub はこの 1 本で叩く
  ETOKI_GITHUB_BASE_URL GitHub API のルート（既定: ` + github.DefaultBaseURL + `）
                        /graphql を持つ先。http はループバックだけ。
                        GHES では確かめていない
  ETOKI_GITHUB_APP_CLIENT_ID      GitHub App の client ID（設定するとログインを要求する）
  ETOKI_GITHUB_APP_CLIENT_SECRET  同 client secret
  ETOKI_ALLOWED_GITHUB_USER_ID    ログインを通す 1 人の GitHub の数値 ID（認証を使うなら必須）
                                  それ以外の人はログインできない
  ETOKI_PUBLIC_URL                外から開く URL のオリジン（例: https://etoki.example）
                                  ループバックの外では必須で https に限る。
                                  ループバックで空ならリクエストの Host から組む
  ETOKI_GITHUB_KIND_FIELD    種別のカスタムフィールド名（既定: ` + etoki.DefaultKindFieldName + `）
  ETOKI_GITHUB_PARENT_FIELD  親のカスタムフィールド名（既定: ` + etoki.DefaultParentFieldName + `）

LLM や GitHub を未設定のままでも起動する。その場合、解釈や作成のエンドポイント
だけが「設定されていない」と返し、ボードの編集と状態表示は使える。

draft issue の作成先はボードごとに画面で選ぶ。環境変数では指定しない。

GitHub App を設定するとログインを要求する。App は誰であるかを確かめるだけで、
GitHub への読み書きは認証の有無によらず ETOKI_GITHUB_TOKEN の PAT で行う。
認証の設定が揃っていないとき（片方だけ、通す利用者が無い）と、認証なしで
ループバックの外へ広げたときは、起動しない。
`

func main() {
	if err := run(); err != nil {
		reportFailure(os.Stderr, err)
		os.Exit(1)
	}
}

// reportFailure は起動や管理用のコマンドが失敗した最後の 1 行を書く。
//
// **JSON の形を選んでいたら、ログと同じ形の ERROR の 1 行で出す**（#501）。設定の
// 誤りで落ちたときこそ、基盤の側で重さを拾って気づきたい。形を読めなかった
// ときは、その読めなかったことが err なので、テキストで出すしかない。
//
// 形は run の外で読む。`etoki version` は環境変数を見ずに版を出すので、run の
// 頭で形を検査すると、起動できない構成で版を確かめられなくなる。
func reportFailure(w io.Writer, err error) {
	if format, ferr := logFormat(); ferr == nil && format == logFormatJSON {
		newLogger(w, format).Error("etoki failed", slog.String("error", err.Error()))
		return
	}
	_, _ = fmt.Fprintf(w, "etoki: %v\n", err)
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// **最初のシグナルで既定の扱いに戻す。** 止めるまでの猶予は作成の後始末を
	// 覆うので最長 75 秒あり（ADR 0056）、そのあいだ `Server.Run` は
	// 「send the stop signal again」と案内する。**`defer stop()` だけだと
	// その案内が嘘になる。** `run` が返るまで stop が呼ばれず、2 回目の
	// シグナルもここが捕まえてしまうため（捕まえた先の ctx はもう
	// キャンセル済みなので、何も起きずに待たされる）。
	//
	// stop は ctx をキャンセルしないので、シグナルが来ないまま終わる経路の
	// ために done で抜ける。
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			stop()
		case <-done:
		}
	}()

	// サブコマンドとその引数は手で読む。flag パッケージは位置引数より後ろの
	// フラグを読まない（`claim <login> --yes` が通らない）うえ、空の `--login` を
	// 断る判定（parseGrantsArgs）は結局ここで書くことになる。サブコマンドが
	// 4 つに増えた時点で見直し、この判断のままにした。
	args := os.Args[1:]
	switch {
	case len(args) == 0:
		return serve(ctx)
	case args[0] == "migrate":
		return migrate(ctx)
	case args[0] == "version":
		// DB も環境変数も見ない。起動できない構成でも版を確かめられるようにする。
		fmt.Println("etoki " + version.String())
		return nil
	case args[0] == "claim":
		login, yes, err := parseClaimArgs(args[1:])
		if err != nil {
			fmt.Fprint(os.Stderr, usage)
			return err
		}
		return claim(ctx, login, yes)
	case args[0] == "grants":
		login, err := parseGrantsArgs(args[1:])
		if err != nil {
			fmt.Fprint(os.Stderr, usage)
			return err
		}
		return listGrants(ctx, login)
	case args[0] == "revoke":
		target, err := parseRevokeArgs(args[1:])
		if err != nil {
			fmt.Fprint(os.Stderr, usage)
			return err
		}
		return revoke(ctx, target)
	default:
		fmt.Fprint(os.Stderr, usage)
		return fmt.Errorf("unknown command %q", args[0])
	}
}

func serve(ctx context.Context) error {
	// gin 既定のリクエストログは使わず slog に寄せるので、debug 出力も止める。
	gin.SetMode(gin.ReleaseMode)

	format, err := logFormat()
	if err != nil {
		return err
	}
	logger := newLogger(os.Stderr, format)
	// net/http が自分で書くもの（接続の受け付けや TLS の失敗など）は標準の log
	// パッケージに出る。既定を差し替えて、それも同じ形の 1 行にする（#501）。
	slog.SetDefault(logger)

	db, path, err := openMigratedDB(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()

	llmClient, err := newLLMClient()
	if err != nil {
		return err
	}

	boards := sqlite.NewBoardRepository(db)

	auth, err := newAuthenticator(db)
	if err != nil {
		return err
	}

	githubClient, err := newGitHubClient()
	if err != nil {
		return err
	}

	webDir := os.Getenv(envWebDir)

	limits, err := llmLimits()
	if err != nil {
		return err
	}
	callTimeout, err := llmCallTimeout()
	if err != nil {
		return err
	}

	srv, err := etoki.New(etoki.Options{
		Addr:     os.Getenv("ETOKI_ADDR"),
		Boards:   boards,
		Mappings: sqlite.NewMappingRepository(db),
		LLM:      llmClient,
		GitHub:   githubClient,
		Auth:     auth,
		// 認証ありの構成で `/mcp` を OAuth で開く（ADR 0076）。Auth が nil なら
		// etoki.New が使わない。
		OAuthGrants:                  sqlite.NewOAuthGrantRepository(db),
		OAuthClientMetadataDocuments: true,
		WebDir:                       webDir,
		PublicURL:                    os.Getenv(envPublicURL),
		KindFieldName:                os.Getenv("ETOKI_GITHUB_KIND_FIELD"),
		ParentFieldName:              os.Getenv("ETOKI_GITHUB_PARENT_FIELD"),
		Logger:                       logger,
		LLMLimits:                    limits,
		LLMCallTimeout:               callTimeout,
		AllowedOrigins:               splitList(os.Getenv(envAllowedOrigins)),
		SetupHints:                   setupHints(),
	})
	if err != nil {
		return err
	}

	logger.InfoContext(ctx, "listening",
		slog.String("addr", srv.Addr()),
		slog.String("db", path),
		slog.Bool("llm", llmClient != nil),
		slog.Bool("github", githubClient != nil),
		slog.Bool("auth", auth != nil),
		// 画面を配っているか。配っていないのに :8080 をブラウザで開くと
		// 404 しか返らないので、起動時に読めるようにしておく。
		slog.Bool("web", webDir != ""),
	)

	// 認証を有効にすると、それ以前のボードは所有者が無いので画面から消える
	// （ADR 0016）。黙って消さず、引き受け方を添えて知らせる。
	if auth != nil {
		n, err := boards.CountUnowned(ctx)
		if err != nil {
			return err
		}
		if n > 0 {
			logger.WarnContext(ctx, "boards without an owner are hidden",
				slog.Int("count", n),
				slog.String("hint", "run `etoki claim <login>` to take them over"),
			)
		}
	}

	return srv.Run(ctx)
}

// openMigratedDB は DB を開き、マイグレーション済みであることを確かめる。開いた
// ファイルのパスも返す（起動時のログと案内に載せる）。
//
// SQLite は接続時にファイルを作るため、未初期化でも開けてしまう。そのまま動かすと
// 全 API が 500 を返し続け、管理用のコマンドは原因の分からない SQL エラーになる
// ので、ここで落とす。適用は明示的な操作にしておきたいので自動では行わない。
//
// **serve と管理用のコマンド（openAuthDB）はどちらもここを通す。** 案内を 2 箇所に
// 書くと、片方だけ古い手順を言う。
func openMigratedDB(ctx context.Context) (*sql.DB, string, error) {
	path := dbPath()

	db, err := sqlite.Open(ctx, path)
	if err != nil {
		return nil, path, err
	}

	if err := sqlite.EnsureMigrated(ctx, db); err != nil {
		_ = db.Close()
		if errors.Is(err, sqlite.ErrNotMigrated) {
			// イメージには make が無い（ADR 0109）。clone した手元では make migrate も
			// 通じるので、括弧で添える。
			return nil, path, fmt.Errorf(
				// **1 行に収める。** 1 行ずつ読む基盤のログでは、改行で別のエントリに
				// 割れる（#501）。
				"%w: 先に `etoki migrate` を実行してください（clone した手元では `make migrate`） (%s)",
				err, path)
		}
		return nil, path, err
	}
	return db, path, nil
}

// newLLMClient は環境変数から LLM クライアントを組み立てる。
//
// エンドポイントも鍵も未設定なら nil を返す。「設定していない」と「設定を
// 間違えた」を区別したいため。nil のとき解釈は 503 で「設定されていない」と
// 返り、鍵だけ誤っている場合は呼び出し時に 401 として返る。
//
// 鍵の有無では判断できない。認証不要のローカルエンドポイントに向けるとき、
// 鍵は空のままで正しい（ADR 0008）。
func newLLMClient() (port.LLMClient, error) {
	cfg := llm.ConfigFromEnv()
	if cfg.BaseURL == "" && cfg.APIKey == "" {
		return nil, nil
	}

	// BaseURL の綴り間違いはここで落ちる。実行時まで持ち越さない。
	c, err := llm.New(cfg)
	if err != nil {
		return nil, err
	}
	return c, nil
}

// newAuthenticator は環境変数から認証を組み立てる。
//
// GitHub App が未設定なら nil を返し、認証しない構成になる。GitHub を叩く
// PAT は認証の有無と関係なく newGitHubClient が読む（ADR 0106）。
func newAuthenticator(db *sql.DB) (*etoki.Authenticator, error) {
	cfg := githubauth.ConfigFromEnv()
	if !cfg.Configured() {
		return nil, nil
	}

	// 設定の揃い方を鍵より先に見る。client_id と client_secret の片方だけ、
	// 通す利用者が無い・形が違う、はここで落ちる。通す利用者だけを書いた
	// 状態も Configured なので、ここで「App を設定していない」と言える（#492）。
	provider, err := githubauth.New(cfg)
	if err != nil {
		return nil, err
	}

	return etoki.NewAuthenticator(provider, sqlite.NewSessionRepository(db),
		provider.AllowedSubject())
}

// newGitHubClient は環境変数から GitHub クライアントを組み立てる。
//
// PAT が無ければ nil を返し、作成のエンドポイントが「設定されていない」と返す。
// LLM と同じ扱い。**認証を設定していても PAT で叩く**（ADR 0106）。ログインは
// 誰であるかを確かめるだけで、GitHub を叩く資格情報にはしない。
func newGitHubClient() (port.GitHubClient, error) {
	cfg := github.ConfigFromEnv()
	if cfg.Token == "" {
		return nil, nil
	}

	c, err := github.New(cfg)
	if err != nil {
		return nil, err
	}
	return c, nil
}
