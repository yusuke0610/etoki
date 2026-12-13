package httpapi

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// wantMapping は sentinel 1 つに期待する写し先。
type wantMapping struct {
	err    error
	status int
	code   apitypes.ErrorCode
}

// wantMappings は「この sentinel はこのステータスとこの code になる」を固定する。
//
// **鍵は Go 上の名前。** 下の TestErrorMappings_CoverAllSentinels が、
// usecase と port のソースから sentinel を数え直してこの鍵と突き合わせる。
// sentinel を足して写し替えを書き忘れると、そこで落ちる。黙って 500 に落ちる
// 経路を残さないための仕掛けなので、面倒でも名前で持つ。
var wantMappings = map[string]wantMapping{
	"usecase.ErrInvalidInput": {
		usecase.ErrInvalidInput, http.StatusBadRequest, apitypes.ErrorCodeInvalidInput},

	"usecase.ErrBoardNotFound": {
		usecase.ErrBoardNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	"usecase.ErrAnnotationNotFound": {
		usecase.ErrAnnotationNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	"usecase.ErrJobNotFound": {
		usecase.ErrJobNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	"usecase.ErrUnconfirmedItemNotFound": {
		usecase.ErrUnconfirmedItemNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},
	"port.ErrNotFound": {
		port.ErrNotFound, http.StatusNotFound, apitypes.ErrorCodeNotFound},

	// GitHub の拒否。cross-site の拒否と畳むと、直す場所の違いが画面から消える。
	"port.ErrForbidden": {
		port.ErrForbidden, http.StatusForbidden, apitypes.ErrorCodeForbiddenProject},

	"port.ErrNotAuthenticated": {
		port.ErrNotAuthenticated, http.StatusUnauthorized, apitypes.ErrorCodeLoginRequired},

	// 409 はいくつもある。ステータスだけでは打ち手が決まらない代表。
	"usecase.ErrSceneConflict": {
		usecase.ErrSceneConflict, http.StatusConflict, apitypes.ErrorCodeSceneConflict},
	"usecase.ErrPremiseConflict": {
		usecase.ErrPremiseConflict, http.StatusConflict, apitypes.ErrorCodePremiseConflict},
	"usecase.ErrTargetLocked": {
		usecase.ErrTargetLocked, http.StatusConflict, apitypes.ErrorCodeTargetLocked},
	// 固定（変えられない）と食い違い（開き直せば解ける）は別物（ADR 0037）。
	"usecase.ErrTargetMismatch": {
		usecase.ErrTargetMismatch, http.StatusConflict, apitypes.ErrorCodeTargetMismatch},
	"usecase.ErrContentHashMismatch": {
		usecase.ErrContentHashMismatch, http.StatusConflict, apitypes.ErrorCodeContentHashMismatch},
	"usecase.ErrPreviousItemUnknown": {
		usecase.ErrPreviousItemUnknown, http.StatusConflict, apitypes.ErrorCodePreviousItemUnknown},
	"usecase.ErrItemAlreadyRecorded": {
		usecase.ErrItemAlreadyRecorded, http.StatusConflict, apitypes.ErrorCodeItemAlreadyRecorded},
	"usecase.ErrEditedOnGitHub": {
		usecase.ErrEditedOnGitHub, http.StatusConflict, apitypes.ErrorCodeEditedOnGithub},
	"usecase.ErrDraftUnavailable": {
		usecase.ErrDraftUnavailable, http.StatusConflict, apitypes.ErrorCodeDraftUnavailable},
	"usecase.ErrParentUnavailable": {
		usecase.ErrParentUnavailable, http.StatusConflict, apitypes.ErrorCodeParentUnavailable},
	"usecase.ErrCreationConflict": {
		usecase.ErrCreationConflict, http.StatusConflict, apitypes.ErrorCodeCreationConflict},

	// 413 の 3 つ。**畳まない。** 「貼った画像を減らす」「会話をやり直す」
	// 「送っているものを見直す」で打ち手が違う。
	//
	// errRequestTooLarge だけ sentinel が httpapi にある（errors.go に理由）。
	// 下の網羅検査は usecase と port のソースを数え直すので対象外だが、
	// 写し先はここでも固定しておく。
	"httpapi.errRequestTooLarge": {
		errRequestTooLarge, http.StatusRequestEntityTooLarge,
		apitypes.ErrorCodeRequestTooLarge},
	"usecase.ErrSceneTooLarge": {
		usecase.ErrSceneTooLarge, http.StatusRequestEntityTooLarge, apitypes.ErrorCodeSceneTooLarge},
	"usecase.ErrPremiseTooLarge": {
		usecase.ErrPremiseTooLarge, http.StatusRequestEntityTooLarge, apitypes.ErrorCodePremiseTooLarge},
	// 積み上がりすぎた会話。送られた内容は正しいので 400 に畳まない（ADR 0041）。
	"usecase.ErrDiagramChatTooLong": {
		usecase.ErrDiagramChatTooLong, http.StatusRequestEntityTooLarge,
		apitypes.ErrorCodeDiagramChatTooLong},

	// 429 の 2 つ。**畳まない。** 時間をおく話と、いま走っているぶんの終わりを
	// 待つ話で、次にすることが違う（ADR 0044）。
	"usecase.ErrRateLimited": {
		usecase.ErrRateLimited, http.StatusTooManyRequests, apitypes.ErrorCodeRateLimited},
	"usecase.ErrConcurrencyLimited": {
		usecase.ErrConcurrencyLimited, http.StatusTooManyRequests,
		apitypes.ErrorCodeConcurrencyLimited},

	"usecase.ErrTargetNotSelected": {
		usecase.ErrTargetNotSelected, http.StatusUnprocessableEntity, apitypes.ErrorCodeTargetNotSelected},
	"usecase.ErrProjectFieldMissing": {
		usecase.ErrProjectFieldMissing, http.StatusUnprocessableEntity, apitypes.ErrorCodeProjectFieldMissing},
	"usecase.ErrItemNotInProject": {
		usecase.ErrItemNotInProject, http.StatusUnprocessableEntity, apitypes.ErrorCodeItemNotInProject},
	"usecase.ErrItemLookupTruncated": {
		usecase.ErrItemLookupTruncated, http.StatusUnprocessableEntity, apitypes.ErrorCodeItemLookupTruncated},
	"usecase.ErrItemNotDraftIssue": {
		usecase.ErrItemNotDraftIssue, http.StatusUnprocessableEntity, apitypes.ErrorCodeItemNotDraftIssue},

	"usecase.ErrDiagramFailed": {
		usecase.ErrDiagramFailed, http.StatusBadGateway, apitypes.ErrorCodeDiagramFailed},

	"usecase.ErrLLMUnavailable": {
		usecase.ErrLLMUnavailable, http.StatusBadGateway, apitypes.ErrorCodeLlmUnavailable},
	// LLM の呼び出しの失敗は打ち手で分ける（ADR 0087）。上流の混雑は 429 にも
	// rate_limited にもしない。etoki 自身の上限（ADR 0044）とは相手が違う。
	"usecase.ErrLLMTruncated": {
		usecase.ErrLLMTruncated, http.StatusBadGateway, apitypes.ErrorCodeLlmTruncated},
	"usecase.ErrLLMRefused": {
		usecase.ErrLLMRefused, http.StatusBadGateway, apitypes.ErrorCodeLlmRefused},
	"usecase.ErrLLMOverloaded": {
		usecase.ErrLLMOverloaded, http.StatusBadGateway, apitypes.ErrorCodeLlmOverloaded},
	// 1 回の呼び出しを待つ上限に当たった（#444）。待ちきれなかったのは etoki の
	// 側なので 504。打ち手が設定の見直しではないので llm_unavailable に畳まない。
	"usecase.ErrLLMTimedOut": {
		usecase.ErrLLMTimedOut, http.StatusGatewayTimeout, apitypes.ErrorCodeLlmTimedOut},
	"usecase.ErrInterpretationFailed": {
		usecase.ErrInterpretationFailed, http.StatusBadGateway, apitypes.ErrorCodeInterpretationFailed},
	"usecase.ErrCreationIncomplete": {
		usecase.ErrCreationIncomplete, http.StatusBadGateway, apitypes.ErrorCodeCreationIncomplete},
	"usecase.ErrItemLookupFailed": {
		usecase.ErrItemLookupFailed, http.StatusBadGateway, apitypes.ErrorCodeGithubUnavailable},
	"usecase.ErrDraftUnreadable": {
		usecase.ErrDraftUnreadable, http.StatusBadGateway, apitypes.ErrorCodeGithubUnavailable},
}

// notMapped は境界の本文に出てこないので表に載せない sentinel。
//
// **ほとんどはユースケース層が自分のエラーに写し替えて返す**ので、ハンドラまで
// 届かない。届くようになったら表に足す判断が要る。届くが JSON の本文にならない
// ものは、どこで扱うかを理由に書く。
var notMapped = map[string]string{
	"port.ErrConflict": "usecase.ErrSceneConflict / ErrPremiseConflict に写して返す（ADR 0020 / 0093）",
	// LLMClient の実装が名乗る原因。ユースケース層が入れ子にせず写し替える
	// （llmCallError、ADR 0087）。
	"port.ErrLLMTruncated":  "usecase.ErrLLMTruncated に写して返す",
	"port.ErrLLMRefused":    "usecase.ErrLLMRefused に写して返す",
	"port.ErrLLMOverloaded": "usecase.ErrLLMOverloaded に写して返す",
	// ReadDraftIssue が名乗る、書き換え先が draft issue でなくなった理由（#434）。
	"port.ErrDraftConverted": "usecase.ErrDraftUnavailable に項目ごとの理由として、親なら usecase.ErrParentUnavailable に写して返す",
	"port.ErrDraftGone":      "usecase.ErrDraftUnavailable に項目ごとの理由として、親なら usecase.ErrParentUnavailable に写して返す",
	// 原因ではなく「GitHub が受理していない」という印（ADR 0056 の追記、#438）。
	// 原因の sentinel（ErrNotAuthenticated / ErrForbidden）と一緒に、作成では
	// usecase.ErrCreationIncomplete に包まれて届くので、打ち手はそちらで決まる。
	"port.ErrNotAccepted": "原因の sentinel か usecase.ErrCreationIncomplete と一緒に届く印",
	// ログインのコールバックはブラウザのトップレベル遷移で、JSON を返さない。
	"usecase.ErrLoginNotAllowed": "failAuth がログインの画面へ理由つきで戻す（#492）",
}

func TestErrorMappings(t *testing.T) {
	t.Parallel()

	for name, want := range wantMappings {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			// 実際に届くのは包まれたエラー。errors.Is で引けることまで見る。
			err := fmt.Errorf("%w: board-1", want.err)

			got, ok := lookupError(err)
			if !ok {
				t.Fatalf("%s が表に無い。表に無い sentinel は黙って 500 に落ちる", name)
			}
			if got.status != want.status {
				t.Errorf("status = %d, want %d", got.status, want.status)
			}
			if got.code != want.code {
				t.Errorf("code = %q, want %q", got.code, want.code)
			}
		})
	}
}

// 404 だけは本文に err を載せない。決めたときの理由（非メンバーのボードに存在を
// 読み取らせない、ADR 0016 / 0017）は所有者で絞るのをやめて（ADR 0124）消えたが、
// 載せて助かるものも無いので揃えたままにしてある（hintFor）。
func TestHintFor_HidesNotFoundDetail(t *testing.T) {
	t.Parallel()

	err := fmt.Errorf("%w: board-1", usecase.ErrBoardNotFound)
	m, ok := lookupError(err)
	if !ok {
		t.Fatal("ErrBoardNotFound が表に無い")
	}

	if hint := (&handlers{}).hintFor(m, err); hint != "not found" {
		t.Errorf("hint = %q, want %q", hint, "not found")
	}
}

// 表に無いエラーは既定に落ちる。fail が 500 を返す前提を固定する。
func TestLookupError_UnknownError(t *testing.T) {
	t.Parallel()

	if _, ok := lookupError(fmt.Errorf("db: boom")); ok {
		t.Error("見知らぬエラーが表に引っかかった")
	}
}

// 表が sentinel を取りこぼしていないことを、ソースから数え直して確かめる。
//
// **これが無いと、sentinel を足したときに写し替えを書き忘れても緑のまま通る。**
// 忘れた経路だけが 500 に落ち、画面は「原因不明」としか言えなくなる。
// 意図して載せないものは notMapped に理由つきで書く。
func TestErrorMappings_CoverAllSentinels(t *testing.T) {
	t.Parallel()

	for _, dir := range []struct{ pkg, path string }{
		{"usecase", filepath.Join("..", "usecase")},
		{"port", filepath.Join("..", "..", "port")},
	} {
		for _, name := range sentinelNames(t, dir.pkg, dir.path) {
			if _, ok := wantMappings[name]; ok {
				continue
			}
			if reason, ok := notMapped[name]; ok {
				t.Logf("%s は表に載せない: %s", name, reason)
				continue
			}
			t.Errorf("%s が写し替えの表にない。"+
				"errors.go に足すか、載せない理由を notMapped に書く", name)
		}
	}
}

// sentinelNames はパッケージのソースから、公開された Err* 変数の名前を集める。
func sentinelNames(t *testing.T, pkg, dir string) []string {
	t.Helper()

	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read %s: %v", dir, err)
	}

	var names []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") ||
			strings.HasSuffix(e.Name(), "_test.go") {
			continue
		}

		file, err := parser.ParseFile(
			token.NewFileSet(), filepath.Join(dir, e.Name()), nil, parser.SkipObjectResolution)
		if err != nil {
			t.Fatalf("parse %s: %v", e.Name(), err)
		}

		for _, decl := range file.Decls {
			gen, ok := decl.(*ast.GenDecl)
			if !ok || gen.Tok != token.VAR {
				continue
			}
			for _, spec := range gen.Specs {
				value, ok := spec.(*ast.ValueSpec)
				if !ok {
					continue
				}
				for _, ident := range value.Names {
					if strings.HasPrefix(ident.Name, "Err") {
						names = append(names, pkg+"."+ident.Name)
					}
				}
			}
		}
	}

	return names
}
