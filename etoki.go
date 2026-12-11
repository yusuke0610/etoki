// Package etoki は etoki サーバーの組み立て口を提供する。
//
// このパッケージと port パッケージは internal/ の外に置いてある。外部
// リポジトリが port のインターフェースを実装し、自前の main からこの
// パッケージを呼んで差し込めるようにするためだったが、その約束は外した
// （ADR 0001 の追記）。呼ぶのは cmd/etoki とテストだけで、外への互換は約束しない。
package etoki

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/yusuke0610/etoki/internal/adapter/cimd"
	"github.com/yusuke0610/etoki/internal/httpapi"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// 種別・親を表すカスタムフィールド名の既定値。
//
// usecase の定数をここから出している。cmd/etoki を写して独自の main を書く
// 利用者が internal/ を import できないためだった。その約束は外したが
// （ADR 0001 の追記）、別名ははがしていない。いま読むのはこのリポジトリの中だけ。
const (
	DefaultKindFieldName   = usecase.DefaultKindFieldName
	DefaultParentFieldName = usecase.DefaultParentFieldName
)

// LLMLimits は LLM を叩く実行の上限（ADR 0044）。
//
// 実体はユースケース層の型。別名にしてあるのは DefaultKindFieldName と同じ理由。
type LLMLimits = usecase.LLMLimits

// 実行の上限の既定値。**回数の上限には既定値が無い。** 未設定なら無制限で、
// 妥当な値は料金プランと使い方という外の世界の値で決まる（ADR 0044）。
const (
	DefaultLLMMaxConcurrent = usecase.DefaultLLMMaxConcurrent
	DefaultLLMRateWindow    = usecase.DefaultLLMRateWindow
)

// DefaultLLMCallTimeout は LLM の 1 回の呼び出しを待つ上限の既定値（ADR 0104）。
// usecase の定数をここから出している（DefaultKindFieldName と同じ理由）。
const DefaultLLMCallTimeout = usecase.DefaultLLMCallTimeout

// DefaultAddr は Options.Addr が空のときに使うリッスンアドレス。
//
// 認証を設定しない構成が既定であり続ける。既定でループバックだけにバインドする
// のはそのためで（ADR 0016）、公開インターフェースにバインドしたい場合は
// 利用者が明示的に Addr を指定する必要がある。**そのときは認証と https の公開 URL が
// 要る**（ErrExposedWithoutAuth / ErrExposedWithoutPublicURL）。
const DefaultAddr = "127.0.0.1:8080"

// ErrExposedWithoutAuth は、認証を設定しないままループバック以外で待ち受けようと
// したことを表す（#492）。New が返す。
//
// **警告ではなく起動を止める。** この組み合わせでは、届く範囲の誰もがログインなしで
// 全ボードを読み書きでき、PAT と LLM の鍵もそのまま使える。Cloud Run に秘密の値を
// 1 つ渡し忘れただけでそうなるので、知らせて動き続けるのでは遅い。
var ErrExposedWithoutAuth = errors.New("etoki: refusing to listen beyond loopback without authentication")

// ErrExposedWithoutPublicURL は、https の公開 URL（Options.PublicURL）を渡さないまま
// ループバック以外で待ち受けようとしたことを表す（#507）。New が返す。
//
// etoki は TLS を自分で終えないので、ループバックの外で https になるのは手前で
// 終える構成（Cloud Run など）だけ。そこで公開 URL が無いと、自分の URL を
// リクエストから http で組み、ログインの戻り先が登録した Callback URL と食い違う。
// セッションの cookie にも Secure が付かない。**ErrExposedWithoutAuth と同じく、
// 使い始めてから気づくのでは遅いので起動を止める。**
var ErrExposedWithoutPublicURL = errors.New("etoki: refusing to listen beyond loopback without an https public url")

// cancelRequestsAfter は停止を始めてから、処理中のリクエストの ctx を切るまでの長さ。
//
// **猶予が尽きるまで待たせたままにしない。** Shutdown は処理中のハンドラを
// 待つだけで ctx は切らないので、切らなければ作成は次の 1 件に手を付け続ける
// （#140、ADR 0051）。切れば、作成は手前で止まって記録に入る。
//
// 停止を始めた瞬間には切らない。保存のような短い処理まで巻き込むため。
const cancelRequestsAfter = 5 * time.Second

// shutdownTimeout は graceful shutdown で処理中のリクエストを待つ上限。
//
// **作成が記録を終えるまでの最長から導く**（ADR 0056）。固定値にすると、
// `usecase` 側の上限を動かした日に猶予だけが取り残され、書き込み中の 1 件が
// 返る前にプロセスが終わる。そのとき失われるのは、その 1 件ではなく **run
// ごと**――先に作れていた項目の記録も消える（#170）。
//
// **止まるのが遅いことは受け入れる。** ここまで待つのは作成の最中に止めたときだけで、
// 何も作っていなければ Shutdown はハンドラが返り次第すぐ戻る。作成中に待たされる
// のが困るときは、もう一度止める合図（Ctrl-C や SIGTERM）を送れば即座に終われる。
// **そのとき記録が失われることは、待っていると知らせたうえで人に選ばせる**
// （中核思想 3）。
//
// **2 回目が効くのは、最初のシグナルで `signal.NotifyContext` の stop を呼んで
// いるから**（`cmd/etoki` の `run`）。`defer stop()` だけでは `run` が返るまで
// 捕まえ続けるので、下の「send the stop signal again」の案内が嘘になる。
// **この案内を動かすなら、あちらも一緒に見る。**
const shutdownTimeout = cancelRequestsAfter + usecase.MaxCreationDrain

// readTimeout はリクエストのヘッダと本文を読み終えるまでの上限（#64）。
//
// **本文をゆっくり送る接続を切るため。** 本文の大きさの上限（#147）は量を縛る
// だけで、送り終えるまでの長さは縛らない。ヘッダだけを縛る ReadHeaderTimeout
// では、ヘッダを送ったあと本文を少しずつ送る接続が残り続ける。
//
// **長さは保存できる最大のシーンから決める**（usecase.MaxSceneBytes の 8 MiB）。
// 0.6 Mbps 程度の上りでも送り切れる。短くすると、遅い回線から大きなボードを
// 保存できなくなる。
//
// **読み終えたあとのハンドラは切らない。** net/http は本文を読み終えると読み
// 込みの期限を外すので、ctx で接続断を見る作成（ADR 0051）は長くかかっても
// この期限で止まらない。`TestRunReadTimeoutDoesNotCancelLongHandlers` が固定
// している。WriteTimeout は同じ理由では置けない（応答を書き終えるまでの上限に
// なるので、長い作成が途中で切れる）。解釈と図のドラフト生成はジョブになり
// （ADR 0085 / 0091）、リクエストの中では待たない。
const readTimeout = 2 * time.Minute

// idleTimeout はキープアライブの接続を、次のリクエストを待って開けておく上限（#64）。
//
// 置かないと ReadTimeout の値が使われる。分けて持つのは、本文を送るための長さと
// 何もしない接続を残す長さが別の問いだから。
const idleTimeout = 2 * time.Minute

// Options は Server の組み立てに必要な設定と依存を束ねる。
//
// リポジトリは引数で受け取り、etoki 本体は SQLite を前提としない。SQLite の
// 配線を知っているのは cmd/etoki だけ。利用者が独自の実装を差し込めるように
// した形で、その約束は外したが形は保っている（ADR 0001 の追記）。
type Options struct {
	// Addr はリッスンアドレス。空なら DefaultAddr を使う。
	Addr string
	// Boards はボードの永続化。必須。
	Boards port.BoardRepository
	// Mappings は注釈と draft issue の対応の永続化。必須。
	Mappings port.MappingRepository

	// LLM は注釈を解釈させる Vision LLM。任意。
	//
	// nil でも起動する。その場合、解釈のエンドポイントだけが「設定されていない」
	// と返し、ボードの編集と状態表示は使える。ブレストだけ先にやる使い方を
	// 潰さないため（ADR 0008）。
	LLM port.LLMClient

	// GitHub は draft issue を作る先。任意。
	//
	// nil でも起動する。その場合、作成と作成先の一覧だけが「設定されていない」
	// と返す。LLM と同じ扱い（ADR 0008）。
	//
	// どの Projects v2 に作るかはボードが持つ（ADR 0014）。ここでは指定しない。
	GitHub port.GitHubClient

	// KindFieldName と ParentFieldName は種別・親を表すカスタムフィールドの名前。
	// 空なら usecase の既定を使う。
	KindFieldName   string
	ParentFieldName string

	// Auth はログインとセッション。ループバックで待ち受けるなら任意。NewAuthenticator で作る。
	//
	// nil なら認証しない。いまの単一ユーザー動作のままになる。指定すると
	// 全 API がログインを要求する。GitHub を叩く資格情報は変わらず GitHub
	// クライアントの PAT（ADR 0106）。**Addr がループバック以外なら必須**で、
	// nil なら New が ErrExposedWithoutAuth を返す。
	Auth *Authenticator

	// OAuthGrants は MCP のクライアントに発行する許可の保存先（ADR 0076）。任意。
	//
	// Auth と両方あるときだけ、認証ありの構成で `/mcp` を OAuth で開く。nil なら
	// 認証ありの構成の `/mcp` はこれまでどおり 503 を返す（ADR 0071）。認証なしの
	// 構成では使わない（`/mcp` は許可なしで開いている）。
	OAuthGrants port.OAuthGrantRepository

	// OAuthClientMetadataDocuments は、Client ID Metadata Document で名乗る
	// MCP のクライアントを受けるか（ADR 0076）。
	//
	// 受けると、同意の画面を開いたときに client_id の URL を取りに行く。
	// **外へ出ていく通信が 1 種類増える。** 行き先は公開アドレスの https だけに
	// 絞ってあり、プロキシは使わない。false でも動的登録のクライアントは使える。
	OAuthClientMetadataDocuments bool

	// WebDir はビルド済みフロントエンド（web/dist）の置き場所。任意。
	//
	// 空なら画面を配らない。make dev では Vite が同じものを持っているので、
	// 両方が配ると画面の出どころが構成によって変わる（ADR 0032）。
	//
	// 指定するとその場で index.html の有無を確かめ、無ければ New が落ちる。
	// 「設定したのに配られない」を実行時の 404 に持ち越さないため。
	WebDir string

	// PublicURL は外から開く URL のオリジン。認可から戻ってくる先と、MCP の
	// 認可サーバーの URL の組み立てに使い、セッションの cookie に Secure を
	// 付けるかもこれで決まる。
	//
	// **ループバック以外で待ち受けるなら必須で、https に限る**
	// （ErrExposedWithoutPublicURL、#507）。ループバックでは任意で、空なら
	// リクエストの Host から組む。オリジンの形（scheme://host[:port]）でなければ
	// New が落ちる（httpapi.ParseOrigin）。**このオリジンは AllowedOrigins に
	// 書かなくても許す。**
	PublicURL string

	// Logger はリクエストとエラーの記録先。nil なら slog の既定を使う。
	Logger *slog.Logger

	// LLMLimits は LLM を叩く実行の上限（ADR 0044）。任意。
	//
	// 解釈と図のドラフト生成で 1 つの枠を共有し、利用者ごとに数える。
	// MaxConcurrent の 0 は既定（DefaultLLMMaxConcurrent）、RateLimit の 0 は
	// 無制限。**矛盾した設定はここで落とす。** 負の値と、上限を伴わない窓が
	// 該当する。黙って受けると、設定したつもりの上限が外れる。
	LLMLimits LLMLimits

	// LLMCallTimeout は LLM の 1 回の呼び出しを待つ上限（ADR 0104）。任意。
	//
	// 0 なら DefaultLLMCallTimeout。**負の値は New が落とす。** 解釈と図の
	// ドラフト生成の両方に効き、1 回の実行（ジョブ）の上限もこれと呼ぶ回数から
	// 導く。上限は ctx で掛けるので、LLM の実装が自前の上限を持っていれば、
	// 短いほうで切れる。
	LLMCallTimeout time.Duration

	// AllowedOrigins はループバックと PublicURL のほかに追加で許すオリジン。任意。
	//
	// ブラウザ由来の cross-site リクエストは既定で弾く（ADR 0013）。ループバックは
	// 常に許し、PublicURL のオリジンも許すので、ふつうは空でよい。PublicURL と別の
	// オリジン（スキーム・ホスト・ポートのどれかが違う URL）からも開くときだけ
	// 足す。**1 つでもオリジンの形でなければ New が落ちる**
	// （httpapi.ParseOrigin、#507）。黙って捨てると、全部 403 になってから気づく。
	AllowedOrigins []string

	// SetupHints は「設定されていない」ときと、LLM の 1 回の呼び出しが時間切れに
	// なったとき（ADR 0127）に添える、何を設定すればよいかの案内。任意。
	//
	// 環境変数の名前を知っているのは配線（cmd/etoki）だけ（ADR 0083）。空なら
	// 応答にも起動時の警告にも名前を載せない。
	SetupHints SetupHints
}

// SetupHints は機能ごとの「何を設定すればよいか」の案内文。
//
// 別名にしてあるのは DefaultKindFieldName と同じ理由。
type SetupHints = httpapi.SetupHints

// Authenticator はログインとセッションを担う。
//
// 実体はユースケース層の型。別名にしてあるのは DefaultKindFieldName と同じ理由。
type Authenticator = usecase.AuthService

// NewAuthenticator は Authenticator を作る。
//
// allowedSubject はログインを通す 1 人の、認証基盤での ID（port.Identity.Subject）。
// GitHub App なら数値の利用者 ID。**それ以外の人はログインできない**（#492）。
// 必須で、空なら落とす。空のまま組み立てると誰もログインできず、設定を書き
// 忘れたことに起動してから気づく。
func NewAuthenticator(
	provider port.IdentityProvider, sessions port.SessionRepository, allowedSubject string,
) (*Authenticator, error) {
	if provider == nil {
		return nil, errors.New("etoki: identity provider is required")
	}
	if sessions == nil {
		return nil, errors.New("etoki: session repository is required")
	}
	if allowedSubject == "" {
		return nil, errors.New("etoki: the user allowed to sign in is required")
	}
	return usecase.NewAuthService(provider, sessions, []string{allowedSubject}), nil
}

// Server は etoki の HTTP サーバー。
type Server struct {
	addr    string
	handler http.Handler
	logger  *slog.Logger

	// 停止の猶予。テストで短くするためにフィールドで持つ。
	shutdownTimeout     time.Duration
	cancelRequestsAfter time.Duration

	// 接続の読み込みとアイドルの期限。理由は readTimeout / idleTimeout の定数。
	// テストで短くするためにフィールドで持つ。
	readTimeout time.Duration
	idleTimeout time.Duration
}

// log は記録先を返す。未設定なら slog の既定（Options.Logger と同じ扱い）。
func (s *Server) log() *slog.Logger {
	if s.logger == nil {
		return slog.Default()
	}
	return s.logger
}

// New は Options を検証し Server を組み立てる。
func New(opts Options) (*Server, error) {
	addr := opts.Addr
	if addr == "" {
		addr = DefaultAddr
	}
	if _, _, err := net.SplitHostPort(addr); err != nil {
		return nil, fmt.Errorf("invalid addr %q: %w", addr, err)
	}
	if opts.Boards == nil {
		return nil, errors.New("etoki: Options.Boards is required")
	}
	if opts.Mappings == nil {
		return nil, errors.New("etoki: Options.Mappings is required")
	}
	if err := checkExposure(addr, opts.Auth != nil, opts.SetupHints.Auth); err != nil {
		return nil, err
	}
	publicURL, allowedOrigins, err := checkOrigins(addr, opts.PublicURL, opts.AllowedOrigins,
		opts.SetupHints.PublicURL)
	if err != nil {
		return nil, err
	}
	if opts.WebDir != "" {
		if err := httpapi.CheckWebDir(opts.WebDir); err != nil {
			return nil, fmt.Errorf("etoki: %w", err)
		}
	}

	if err := validateLLMLimits(opts.LLMLimits); err != nil {
		return nil, err
	}
	if opts.LLMCallTimeout < 0 {
		return nil, fmt.Errorf("etoki: Options.LLMCallTimeout must be positive, got %s", opts.LLMCallTimeout)
	}

	// 作成先の固定を守るには、固定を判定する側と、判定の前提を崩す側とが
	// 同じ排他を見ている必要がある（usecase.BoardLocks）。
	locks := usecase.NewBoardLocks()

	// 解釈と図のドラフト生成は同じ枠で数える。どちらも同じ鍵で同じモデルを
	// 叩くので、片方だけ絞ると抜け道が残る（ADR 0044）。
	llmLimiter := usecase.NewLLMLimiter(opts.LLMLimits)

	// GitHub が無い構成では作成先の候補を引けないので、作成先を選ばずにボードを
	// 作れるようにする（ADR 0090）。必須のままだとボードを 1 枚も作れず、LLM を
	// 設定しなくてもブレストだけ先にできる、という約束（ADR 0008）が GitHub の
	// 設定に縛られる。
	var boardOpts []usecase.BoardServiceOption
	if opts.GitHub == nil {
		boardOpts = append(boardOpts, usecase.WithoutRequiredTarget())
	}

	deps := httpapi.Deps{
		Boards:      usecase.NewBoardService(opts.Boards, opts.Mappings, locks, boardOpts...),
		Annotations: usecase.NewAnnotationService(opts.Boards, opts.Mappings),
		// GitHub が nil でも組み立てる。確かめられないことは「分からない」と
		// して返るので、権限の表示そのものを落とす理由が無い（ADR 0017）。
		Access: usecase.NewBoardAccessService(opts.Boards, opts.GitHub, opts.Logger),
		WebDir: opts.WebDir,
		// 揃えた形で渡す。Secure を付けるかは先頭が "https://" かで見るので、
		// 書いたままの "HTTPS://…" を渡すと付かない。
		PublicURL:      publicURL,
		Logger:         opts.Logger,
		AllowedOrigins: allowedOrigins,
		SetupHints:     opts.SetupHints,
	}
	deps.Auth = opts.Auth
	// MCP のクライアントのための認可サーバー。**認証ありの構成でだけ組み立てる。**
	// 発行した許可は「誰であるか」が決まって初めて意味を持つ（ADR 0076）。
	if opts.Auth != nil && opts.OAuthGrants != nil {
		var fetcher usecase.ClientMetadataFetcher
		if opts.OAuthClientMetadataDocuments {
			fetcher = cimd.New(opts.Logger)
		}
		deps.OAuth = usecase.NewOAuthServer(opts.OAuthGrants, fetcher)
		deps.OAuthMetadataDocuments = opts.OAuthClientMetadataDocuments
	}
	// LLM が無いときはサービスを組み立てない。nil のまま渡し、ハンドラ側で
	// 「設定されていない」と返す。
	if opts.LLM != nil {
		// Mappings も渡す。解釈の入力には「前回この囲みから何を作ったか」も
		// 含まれる（ADR 0026）。
		// ロガーも渡す。解釈は課金を伴う外部呼び出しなので、呼んだ実績は
		// リクエストログと同じ行き先に残す（ADR 0031）。
		// 1 回の呼び出しを待つ上限は両方に同じものを渡す（ADR 0104）。0 は既定。
		deps.Interpretations = usecase.NewInterpretationService(
			opts.Boards, opts.Mappings, opts.LLM, llmLimiter,
			usecase.WithLogger(opts.Logger), usecase.WithCallTimeout(opts.LLMCallTimeout))
		// 図のドラフト生成。**Mappings は渡さない。** 入力はプロンプトだけで、
		// 保存済みシーンも前回作ったものも読まない（ADR 0041）。
		deps.Diagrams = usecase.NewDiagramService(
			opts.Boards, opts.LLM, llmLimiter,
			usecase.WithDiagramLogger(opts.Logger), usecase.WithDiagramCallTimeout(opts.LLMCallTimeout))
	}
	// 作成先はボードごとに持つので、ここで要るのは GitHub クライアントだけ
	// （ADR 0014）。未選択のボードは作成の手前で 422 として止まる。
	if opts.GitHub != nil {
		deps.Creations = usecase.NewCreationService(
			opts.Boards, opts.Mappings, opts.GitHub, locks,
			usecase.WithFieldNames(opts.KindFieldName, opts.ParentFieldName),
		)
		// 名前は作成と同じ値を渡す。押す前の確認が別の名前を見ると、確認と
		// 作成の答えが食い違う（#292）。
		deps.Catalog = usecase.NewGitHubCatalogService(opts.GitHub,
			usecase.ProjectFieldNames{Kind: opts.KindFieldName, Parent: opts.ParentFieldName},
			opts.Logger)
	}

	handler := httpapi.NewRouter(deps)

	return &Server{
		addr:                addr,
		handler:             handler,
		logger:              opts.Logger,
		shutdownTimeout:     shutdownTimeout,
		cancelRequestsAfter: cancelRequestsAfter,
		readTimeout:         readTimeout,
		idleTimeout:         idleTimeout,
	}, nil
}

// checkExposure は、認証なしでループバック以外にバインドしようとしたら
// ErrExposedWithoutAuth を返す（#492）。
//
// **知らせるのではなく止める。** 以前は警告だけで起動していた（issue #148）。
// 広げるのは利用者が明示的に選んだ設定なので、拒むとその選択を覆す、という判断
// だった（ADR 0016）。自分用に Cloud Run で動かす形になり、秘密の値を 1 つ渡し
// 忘れただけでこの組み合わせになる。そのとき全ボードは「空文字の所有者」1 人の
// もので（ADR 0016）、届く範囲の誰もがログインなしで読み書きでき、PAT と LLM の
// 鍵もそのまま使える。動き続けてから気づくのでは遅い。
//
// **判定は httpapi.IsLoopbackHost に預ける。** Origin 検証と同じ問いに 2 つの
// 答えを持たせない。
//
// **New に置くのは Run より前に止めるため。** 危ういのは設定の組み合わせなので、
// 組み立てた時点で断る。
//
// 認証の設定の仕方は authHint（Options.SetupHints.Auth）で受け取る。空なら名前を
// 出さずに言う（ADR 0083）。
func checkExposure(addr string, authConfigured bool, authHint string) error {
	if authConfigured || httpapi.IsLoopbackHost(addr) {
		return nil
	}

	configure := "configure authentication"
	if authHint != "" {
		configure += " (" + authHint + ")"
	}
	return fmt.Errorf("%w on %s: anyone who could reach it could read and write every board, "+
		"and use the configured GitHub token and LLM key; %s, or bind to %s",
		ErrExposedWithoutAuth, addr, configure, DefaultAddr)
}

// checkOrigins は公開 URL と追加で許すオリジンを検査し、揃えた形で返す（#507）。
// 返すオリジンの一覧には、公開 URL のオリジンも入れる。
//
// **形の誤りは起動の時点で止める**（httpapi.ParseOrigin）。以前は許すオリジンの
// 書き損じを黙って捨て、公開 URL は形を見ずに使っていた。どちらも起動して
// しまい、全部 403 やログインできない状態になってから気づくことになった。
//
// **ループバック以外では https の公開 URL を求める**（ErrExposedWithoutPublicURL）。
// 判定は checkExposure と同じ httpapi.IsLoopbackHost に預ける。認証なしで外に
// 開く構成は checkExposure が先に止めるので、ここに来るのは認証ありの構成だけ。
//
// **公開 URL のオリジンを許すオリジンに足す。** 外から開く URL はそれ自体が
// ブラウザの Origin になる。許すオリジンに別に書かせると、片方だけ書いて全部
// 403 になる（ADR 0013 が Host と Origin を 1 つの変数から導いたのと同じ理由）。
//
// 公開 URL の設定の仕方は publicURLHint（Options.SetupHints.PublicURL）で受け取る。
// 空なら名前を出さずに言う（ADR 0083）。
func checkOrigins(addr, publicURL string, allowed []string, publicURLHint string) (string, []string, error) {
	origins := make([]string, 0, len(allowed)+1)
	for _, raw := range allowed {
		origin, err := httpapi.ParseOrigin(raw)
		if err != nil {
			return "", nil, fmt.Errorf("etoki: invalid allowed origin: %w", err)
		}
		origins = append(origins, origin)
	}

	if publicURL != "" {
		origin, err := httpapi.ParseOrigin(publicURL)
		if err != nil {
			return "", nil, fmt.Errorf("etoki: invalid public url: %w", err)
		}
		publicURL = origin
		origins = append(origins, origin)
	}

	if !httpapi.IsLoopbackHost(addr) && !strings.HasPrefix(publicURL, "https://") {
		configure := "pass the https URL etoki is opened at"
		if publicURLHint != "" {
			configure += " (" + publicURLHint + ")"
		}
		return "", nil, fmt.Errorf("%w on %s: login would return to an http URL "+
			"and the session cookie would not be Secure; %s, or bind to %s",
			ErrExposedWithoutPublicURL, addr, configure, DefaultAddr)
	}
	return publicURL, origins, nil
}

// validateLLMLimits は実行の上限の設定を見る。
//
// **0 を「無制限」と読ませない**（ADR 0044）。未設定（既定 1）と 0（無制限）で
// 意味が逆向きになるため、設定するなら 1 以上を要求する。無制限にしたい人は
// 指定しないか、大きい数を書く。
//
// **窓だけの設定も落とす。** 回数の上限が無ければ窓は効かないので、受けると
// 設定したつもりの上限が黙って外れる（中核思想 3）。
func validateLLMLimits(l LLMLimits) error {
	if l.MaxConcurrent < 0 {
		return fmt.Errorf("etoki: LLMLimits.MaxConcurrent must be at least 1, got %d",
			l.MaxConcurrent)
	}
	if l.RateLimit < 0 {
		return fmt.Errorf("etoki: LLMLimits.RateLimit must be at least 1, got %d", l.RateLimit)
	}
	if l.RateWindow < 0 {
		return fmt.Errorf("etoki: LLMLimits.RateWindow must be positive, got %s", l.RateWindow)
	}
	if l.RateWindow > 0 && l.RateLimit == 0 {
		return errors.New("etoki: LLMLimits.RateWindow needs RateLimit; " +
			"a window without a limit has no effect")
	}
	return nil
}

// Addr はリッスンアドレスを返す。
func (s *Server) Addr() string { return s.addr }

// Handler は組み立て済みの HTTP ハンドラを返す。
// テストや、利用者が独自のミドルウェアで包みたい場合に使う。
func (s *Server) Handler() http.Handler { return s.handler }

// Run はサーバーを起動し、ctx がキャンセルされたら graceful shutdown する。
// 正常に停止した場合は nil を返す。
func (s *Server) Run(ctx context.Context) error {
	// リクエストの ctx の親。停止の途中で切るために、Run の ctx とは別に持つ。
	// Run の ctx をそのまま親にすると、停止を始めた瞬間に処理中の保存まで
	// 切れる。
	requests, cancelRequests := context.WithCancel(context.WithoutCancel(ctx))
	defer cancelRequests()

	srv := &http.Server{
		Addr:              s.addr,
		Handler:           s.handler,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       s.readTimeout,
		IdleTimeout:       s.idleTimeout,
		BaseContext:       func(net.Listener) context.Context { return requests },
	}

	errCh := make(chan error, 1)
	go func() {
		errCh <- srv.ListenAndServe()
	}()

	select {
	case err := <-errCh:
		// ListenAndServe は Shutdown 経由でも ErrServerClosed を返すが、
		// ここに来るのは Shutdown を呼ぶ前なので実質的に起動失敗のみ。
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("serve on %s: %w", s.addr, err)

	case <-ctx.Done():
		// **止まり始めたことを、その時点で残す**（#501）。基盤は停止を合図して
		// から猶予のあとに強制で落とすので、合図がいつ届き、どこまで進んで
		// 落とされたかは、ここが無いと読めない。
		s.log().Info("shutting down", "timeout", s.shutdownTimeout)

		// ctx はすでにキャンセル済みなので、そのまま渡すと Shutdown が
		// 即座に打ち切られる。猶予を持たせるためキャンセルを切り離す。
		shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.shutdownTimeout)
		defer cancel()

		stop := time.AfterFunc(s.cancelRequestsAfter, cancelRequests)
		defer stop.Stop()

		// **待っていることを知らせる。** 何も作っていなければ Shutdown はすぐ
		// 返るので、ここまで来るのは取り消せない書き込みの最中に止めたときだけ。
		// 黙って数十秒固まると、人は 2 回目の Ctrl-C を「効かないから」押す。
		// 何を待っているかと、押せば終われることを先に出す（ADR 0056）。
		// **Ctrl-C に限らない言い方にする**（#501）。コンテナでは押す人がおらず、
		// 止める合図は基盤が送る。
		notify := time.AfterFunc(s.cancelRequestsAfter, func() {
			s.log().Info("waiting for an in-flight draft issue creation to be recorded",
				"timeout", s.shutdownTimeout,
				"hint", "send the stop signal again (Ctrl-C or SIGTERM) to stop now (the run may go unrecorded)")
		})
		defer notify.Stop()

		if err := srv.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("shutdown: %w", err)
		}
		return nil
	}
}
