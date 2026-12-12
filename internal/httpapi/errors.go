package httpapi

import (
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// errRequestTooLarge は既定の上限を超える本文が届いたことを表す（issue #147）。
//
// **ここだけ sentinel が httpapi にある。** 他は usecase / port が持つが、これは
// 読み込みの歯止め（router.go の defaultMaxBody）そのものであって、ユースケース層
// には対応する判定が無い。シーンの大きさ（usecase.MaxSceneBytes）のように「正本は
// ユースケース層、ハンドラのは歯止め」という関係を持たないので、上に置くと
// 誰も使わない上限がユースケース層に生える。
//
// errors_test.go の網羅検査は usecase と port のソースだけを数え直すので、
// これは対象外。写し替えは下の表で持つ。
var errRequestTooLarge = errors.New("etoki: request body is too large")

// errorMapping は sentinel error 1 つを、契約の code と HTTP ステータスに写す。
type errorMapping struct {
	err    error
	status int
	code   apitypes.ErrorCode
}

// errorMappings は写し替えの正本。**ここ以外に分岐を置かない。**
//
// 以前はエンドポイントごとに 5 つの switch があった。同じ sentinel が別の
// ステータスに写る箇所は無かったので、1 表に畳める。エンドポイントごとに違うのは
// **表に無かったときの既定だけ**で、そこは fail / failCatalog が持つ。
//
// **ステータスだけでは打ち手が決まらない。** 409 には「開き直す」「諦める」
// 「解釈からやり直す」「入力を変える」が同居しており、403 は cross-site の拒否と
// GitHub 側の拒否で直す場所が違う。画面が打ち手を分けられるよう、ステータスと
// 一緒に code を返す。
//
// 先に一致したものを採る。sentinel はふつう互いに入れ子にならない（ユースケース層が
// port のエラーを自分のものに写し替えて返す）。例外は次の 2 つで、どちらも
// port.ErrForbidden / port.ErrNotAuthenticated を包んだまま届く。
//
//   - 作成の 1 件目を GitHub が断ったとき（ADR 0056 の追記、#438）の
//     usecase.ErrCreationIncomplete。何も作っていないので原因どおりに写す。
//     並びは TestCreateItems_RejectedFirstWriteCreatesNothing が固定している。
//   - usecase.ErrItemLookupFailed。GitHub が断った理由と一緒に届く。並びは
//     TestResolveUnconfirmedItem_LookupFailures が固定している。
//
// **その 2 つ（Forbidden と NotAuthenticated）を、ErrCreationIncomplete と
// ErrItemLookupFailed より前に置く。**
var errorMappings = []errorMapping{
	{usecase.ErrInvalidInput, http.StatusBadRequest, apitypes.ErrorCodeInvalidInput},

	{usecase.ErrBoardNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	{usecase.ErrAnnotationNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	// 別のボードのジョブもここに来る（ADR 0085）。
	{usecase.ErrJobNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	// 確かめ済み・あとの書き込みで解けた・別の注釈のもの（ADR 0126）。画面は
	// 一覧を取り直せば消えている。
	{usecase.ErrUnconfirmedItemNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	{port.ErrNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},

	// GitHub の拒否。直すのはリポジトリ側の権限か、GitHub の資格情報（ADR 0017）。
	// cross-site の拒否（cross_site_rejected）とは直す場所が違うので畳まない。
	{port.ErrForbidden, http.StatusForbidden, apitypes.ErrorCodeForbiddenProject},

	// セッションが失効した、あるいはトークンを更新できなかった。画面が
	// 「再ログインが要る」と判断できるようにする（ADR 0015）。
	{port.ErrNotAuthenticated, http.StatusUnauthorized, apitypes.ErrorCodeLoginRequired},

	// 409 は「いまの状態では通せない」。やり直せば通るとは限らないので 400 に
	// しない。何をすればよいかは code ごとに違う。
	{usecase.ErrSceneConflict, http.StatusConflict, apitypes.ErrorCodeSceneConflict},
	// 背景の食い違い（ADR 0093）。シーンの衝突と打ち手が違う（読み直すのは
	// キャンバスではなく背景）ので、同じ code に畳まない。
	{usecase.ErrPremiseConflict, http.StatusConflict, apitypes.ErrorCodePremiseConflict},
	{usecase.ErrTargetLocked, http.StatusConflict, apitypes.ErrorCodeTargetLocked},
	// 固定とは別。作成先は動かせないが、送られた projectId が古いだけなら
	// 開き直せば解ける（ADR 0037）。
	{usecase.ErrTargetMismatch, http.StatusConflict, apitypes.ErrorCodeTargetMismatch},
	{usecase.ErrContentHashMismatch, http.StatusConflict, apitypes.ErrorCodeContentHashMismatch},
	{usecase.ErrPreviousItemUnknown, http.StatusConflict, apitypes.ErrorCodePreviousItemUnknown},
	// 指した item をこのボードの記録がすでに指している（ADR 0126）。入力の形は
	// 正しく、いまの記録と噛み合わない。打ち手は別の item を探すこと。
	{usecase.ErrItemAlreadyRecorded, http.StatusConflict, apitypes.ErrorCodeItemAlreadyRecorded},
	// GitHub で直されていた（ADR 0125）。解釈からやり直す話ではなく、差分を見て
	// 上書きするか選択を外すかを選ぶ話なので、上の 2 つに畳まない。本文には
	// 直された項目のいまの内容が載る（create.go の failCreate）。
	{usecase.ErrEditedOnGitHub, http.StatusConflict, apitypes.ErrorCodeEditedOnGithub},
	{usecase.ErrDraftUnavailable, http.StatusConflict, apitypes.ErrorCodeDraftUnavailable},
	{usecase.ErrParentUnavailable, http.StatusConflict, apitypes.ErrorCodeParentUnavailable},
	// 解釈のあとに作成が記録された（ADR 0122）。打ち手は上の 2 つと同じく絵解き
	// 直しだが、**content_hash_mismatch に畳まない。** ボードは変わっておらず、
	// 「GitHub にあるものを確かめる」が先に要る。
	{usecase.ErrCreationConflict, http.StatusConflict, apitypes.ErrorCodeCreationConflict},

	// 既定の上限を超える本文。**scene_too_large に畳まない。** あちらは「貼った
	// 画像を減らす」、こちらは「送っているものがそもそも想定外」で、画面が
	// 案内できることが違う。
	{errRequestTooLarge, http.StatusRequestEntityTooLarge, apitypes.ErrorCodeRequestTooLarge},

	// 大きすぎるシーン。400 に畳まない。中身の誤りではなく大きさなので、
	// 打ち手が「送った内容を直す」ではなく「貼った画像を減らす」になる。
	{usecase.ErrSceneTooLarge, http.StatusRequestEntityTooLarge, apitypes.ErrorCodeSceneTooLarge},
	// 積み上がりすぎた会話。**送られた内容は正しい。** 打ち手が「送った内容を
	// 直す」ではなく「会話をやり直す」になるので、400 に畳まない（ADR 0041）。
	{usecase.ErrDiagramChatTooLong, http.StatusRequestEntityTooLarge,
		apitypes.ErrorCodeDiagramChatTooLong},
	// 長すぎる背景（ADR 0093）。中身の誤りではなく長さで、打ち手は「短くする」。
	{usecase.ErrPremiseTooLarge, http.StatusRequestEntityTooLarge,
		apitypes.ErrorCodePremiseTooLarge},

	// LLM を叩く実行の上限（ADR 0044）。**1 つに畳まない。** ステータスは
	// 同じでも、時間をおく話と、いま走っているぶんの終わりを待つ話で、次に
	// することが違う。**上流の LLM が混んでいる場合とも別**で、そちらは
	// llm_overloaded として 502 に出る（下）。
	{usecase.ErrRateLimited, http.StatusTooManyRequests, apitypes.ErrorCodeRateLimited},
	{usecase.ErrConcurrencyLimited, http.StatusTooManyRequests,
		apitypes.ErrorCodeConcurrencyLimited},

	// 設定不足であって、リクエストの誤りではない。
	{usecase.ErrTargetNotSelected, http.StatusUnprocessableEntity, apitypes.ErrorCodeTargetNotSelected},
	{usecase.ErrProjectFieldMissing, http.StatusUnprocessableEntity, apitypes.ErrorCodeProjectFieldMissing},
	// 指した item を結べない（ADR 0126）。**理由ごとに code を分ける。** URL を
	// 貼り直すのか、GitHub で中身を確かめるのか、打ち手が違う。
	{usecase.ErrItemNotInProject, http.StatusUnprocessableEntity, apitypes.ErrorCodeItemNotInProject},
	{usecase.ErrItemLookupTruncated, http.StatusUnprocessableEntity, apitypes.ErrorCodeItemLookupTruncated},
	{usecase.ErrItemNotDraftIssue, http.StatusUnprocessableEntity, apitypes.ErrorCodeItemNotDraftIssue},

	// 上流の失敗。500 に丸めると、開発者は自分の設定を疑えない。
	{usecase.ErrLLMUnavailable, http.StatusBadGateway, apitypes.ErrorCodeLlmUnavailable},
	// LLM の呼び出しの失敗のうち、打ち手が違うもの（ADR 0087）。
	// llm_unavailable に畳むと、画面は鍵と接続を疑わせることしか言えない。
	//
	// **上流の混雑を rate_limited / concurrency_limited に畳まない。** どれも
	// 待つ話だが、あちらは etoki 自身が置いた上限（ADR 0044、429）で、こちらは
	// 向こうが断った。相手が違うので、待つ長さも、続いたときに見直すものも違う。
	// ステータスも 429 にしない。etoki に対する要求が多すぎたわけではない。
	{usecase.ErrLLMTruncated, http.StatusBadGateway, apitypes.ErrorCodeLlmTruncated},
	{usecase.ErrLLMRefused, http.StatusBadGateway, apitypes.ErrorCodeLlmRefused},
	{usecase.ErrLLMOverloaded, http.StatusBadGateway, apitypes.ErrorCodeLlmOverloaded},
	// 1 回の呼び出しを待つ上限に当たった（#444、ADR 0104）。待つのをやめたのは
	// etoki の側なので 504。打ち手が「待つ上限を延ばす・速いモデルにする・頼む量を
	// 減らす」で、設定を見直す llm_unavailable とは違う。
	{usecase.ErrLLMTimedOut, http.StatusGatewayTimeout, apitypes.ErrorCodeLlmTimedOut},
	{usecase.ErrInterpretationFailed, http.StatusBadGateway, apitypes.ErrorCodeInterpretationFailed},
	{usecase.ErrDiagramFailed, http.StatusBadGateway, apitypes.ErrorCodeDiagramFailed},
	{usecase.ErrCreationIncomplete, http.StatusBadGateway, apitypes.ErrorCodeCreationIncomplete},
	// item を引けなかった（ADR 0126）。GitHub が断った理由を名乗っていれば、
	// 上の forbidden_project / login_required が先に当たる。
	{usecase.ErrItemLookupFailed, http.StatusBadGateway, apitypes.ErrorCodeGithubUnavailable},
	// 書き換える前に GitHub を読めなかった（ADR 0125）。何も書いていないので
	// creation_incomplete に畳まない。
	{usecase.ErrDraftUnreadable, http.StatusBadGateway, apitypes.ErrorCodeGithubUnavailable},
}

// lookupError は sentinel を表から引く。載っていなければ false。
func lookupError(err error) (errorMapping, bool) {
	for _, m := range errorMappings {
		if errors.Is(err, m.err) {
			return m, true
		}
	}
	return errorMapping{}, false
}

// respondMapped は表に載っているエラーだけを応答にする。載っていなければ false を
// 返し、既定に落とすかどうかは呼び出し側が決める。
func (h *handlers) respondMapped(c *gin.Context, err error) bool {
	m, ok := lookupError(err)
	if !ok {
		return false
	}

	upstreamErrorJSON(c, m.status, m.code, h.hintFor(m, err), err)
	return true
}

// hintFor は本文に載せる手掛かりを返す。
//
// **404 だけは err の文言を載せない。** 決めたときは非メンバーのボードも
// ここに来たので、本文の違いから存在を読み取れないようにした（ADR 0016 /
// 0017）。所有者で絞るのをやめたあと（ADR 0124）も、載せて助かるものが無い
// ので揃えたままにしてある。
//
// 時間切れ（llm_timed_out）には、待つ上限の設定の案内を添える（#444）。画面の
// 主文は code から引く日本語で、設定の名前は出さない。名前を知っているのは配線
// だけなので、ここで補わない（ADR 0083）。**ほかの code には添えない。** 鍵の誤りに
// 「上限を延ばせ」と添えると、待っても直らない失敗で上限を延ばしにいく。
func (h *handlers) hintFor(m errorMapping, err error) string {
	switch m.code {
	case apitypes.ErrorCodeNotFound:
		return "not found"
	case apitypes.ErrorCodeLlmTimedOut:
		return withHint(err.Error(), h.hints.LLMCallTimeout)
	default:
		return err.Error()
	}
}

// errorJSON はエラー本文を 1 つの型に揃える。gin.H を直に書くと、契約に
// 無いキーが混ざっても気づけない。
//
// **code は引数で受ける。** 任意にすると、足し忘れた経路だけが画面の対応表から
// 漏れて、静かに既定の文言に落ちる。引数なら忘れるとコンパイルエラーになる。
func errorJSON(c *gin.Context, status int, code apitypes.ErrorCode, hint string) {
	c.JSON(status, errorResponse(code, hint, nil, time.Time{}))
}

// upstreamErrorJSON は errorJSON に、上流が名乗った待ち時間を添える（#443、
// ADR 0130）。失敗そのもの（err）を持っている口が使う。表を引いた失敗と、
// GitHub の一覧の既定（failCatalog）。
func upstreamErrorJSON(c *gin.Context, status int, code apitypes.ErrorCode, hint string, err error) {
	c.JSON(status, errorResponse(code, hint, err, time.Now()))
}

// errorResponse はエラー本文を組み立てる。err に待ち終わりの時刻が添えられて
// いれば（port.WithRetryAt）、now から数えた秒数を載せる（ADR 0130）。
//
// **code では絞らない。** 上流が名乗った長さなら、どの code に写っても打ち手の
// 材料になる。**etoki 自身の上限（rate_limited / concurrency_limited）にだけは
// 載せない**（ADR 0044 の「待つ長さは返さない」）。上流の長さとは相手が違う。
func errorResponse(code apitypes.ErrorCode, hint string, err error, now time.Time) apitypes.ErrorResponse {
	out := apitypes.ErrorResponse{Code: code, Error: hint}
	switch code {
	case apitypes.ErrorCodeRateLimited, apitypes.ErrorCodeConcurrencyLimited:
	default:
		out.RetryAfterSeconds = retryAfterSeconds(err, now)
	}
	return out
}

// retryAfterSeconds は err に添えられた待ち終わりの時刻を、now から数えた秒数に
// する。添えられていないか、過ぎていれば nil。
//
// **時刻を応答の時点で秒数に直す。** 解釈はジョブで走り、失敗は画面が見に来た
// ときに返る（ADR 0085）。端数は切り上げる。切り捨てると、言った秒数で押し
// 直してもまだ早い。
func retryAfterSeconds(err error, now time.Time) *apitypes.RetryAfterSeconds {
	at, ok := port.RetryAt(err)
	if !ok {
		return nil
	}
	wait := at.Sub(now)
	if wait <= 0 {
		return nil
	}
	// wait+time.Second-1 で切り上げると、遠い時刻（Retry-After の大きな秒数や
	// 遠い日付）で桁があふれて負に回る。正だと確かめたあとなので 1 を引いて割る。
	secs := int((wait-1)/time.Second + 1)
	return &secs
}

// 設定不足（503）の応答。**1 つの code に畳まない。** 設定するものが違うので、
// 畳むと画面が「何を設定すればよいか」を言えなくなる。
//
// 404 ではなく 503 なのは、URL の誤りではなく設定の不足だと伝えるため。ルート
// 自体は生やしてある（router.go の Deps を参照）。文言はここにまとめてあり、
// 画面に出るのは code から引いた日本語のほう。何を設定すればよいかは配線から
// 受け取る（Deps.SetupHints）。

func (h *handlers) llmNotConfigured(c *gin.Context) {
	notConfigured(c, apitypes.ErrorCodeLlmNotConfigured, "llm is not configured", h.hints.LLM)
}

// githubNotConfigured は GitHub 未設定のときの案内。
//
// 作成先はボードごとに選ぶので、必要なのはトークンだけ（ADR 0014）。
func (h *handlers) githubNotConfigured(c *gin.Context) {
	notConfigured(c, apitypes.ErrorCodeGithubNotConfigured,
		"github is not configured", h.hints.GitHub)
}

func (h *handlers) authNotConfigured(c *gin.Context) {
	notConfigured(c, apitypes.ErrorCodeAuthNotConfigured,
		"authentication is not configured", h.hints.Auth)
}

// notConfigured は設定不足の本文に、配線から受け取った案内を添える（ADR 0083）。
//
// **案内が無ければ何も足さない。** 環境変数の名前を知っているのは配線
// （cmd/etoki）だけで、ここで補うと名前の置き場所が 2 つになる。
func notConfigured(c *gin.Context, code apitypes.ErrorCode, what, hint string) {
	errorJSON(c, http.StatusServiceUnavailable, code, withHint(what, hint))
}

// withHint は本文に案内を「: 」で続ける。案内が空なら本文だけを返す。
func withHint(msg, hint string) string {
	if hint == "" {
		return msg
	}
	return msg + ": " + hint
}
