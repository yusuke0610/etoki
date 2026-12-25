package httpapi

import (
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
	"github.com/yusuke0610/etoki/port"
)

// maxCreateBody は作成の本文の読み込みに掛ける上限。
//
// **正本は項目の上限（domain.MaxItems / MaxTitleRunes / MaxBodyRunes）で、ここは
// 歯止め。** 既定の上限（defaultMaxBody）では、数十件の項目が数千字の本文を
// 持つだけで超え、項目の上限の内側にある解釈が作れない。1 項目は title と body の
// 上限いっぱい、1 文字は JSON で最大 6 バイト（\uXXXX）として積み、要約と鍵の
// 名前のぶんに既定の上限を足す。
const maxCreateBody = domain.MaxItems*(domain.MaxTitleRunes+domain.MaxBodyRunes)*6 + defaultMaxBody

// createItems は解釈結果から draft issue を作る。
//
// リクエストボディは解釈のエンドポイントが返したものそのもの。開発者が確認した
// 結果を作る流れなのでサーバー側で解釈し直さない。ただし内容は信用せず、
// ユースケース層で検証し直す。
//
// 解釈とは別のエンドポイントに保つ。解釈結果を見た開発者が明示的に叩く
// （中核思想 3）。
func (h *handlers) createItems(c *gin.Context) {
	if h.creations == nil {
		h.githubNotConfigured(c)
		return
	}

	widenBody(c, maxCreateBody)

	var req apitypes.Interpretation
	if !h.bindJSON(c, &req) {
		return
	}

	run, err := h.creations.Create(
		c.Request.Context(), c.Param("id"), c.Param("annotationId"), req.ContentHash, req.BaseRunID,
		toInterpretation(req), toOverwrites(req))

	// 途中まで作れた場合は run が返る。エラーだけ返すと、開発者は何も作られて
	// いないと誤解して再実行し、重複を増やす（ADR 0009）。
	//
	// err ではなく run で分岐する。この下で run を参照するので、戻り値の
	// 組み合わせが変わっても panic にならないようにしておく。
	if run == nil {
		if err == nil {
			err = errors.New("creation returned no run")
		}
		h.failCreate(c, err)
		return
	}

	out := toCreatedRun(*run)
	if err != nil {
		h.logger.ErrorContext(c.Request.Context(), "creation did not complete",
			slog.String("path", c.Request.URL.Path), slog.Any("error", err))
		out.Incomplete = true
		out.Error = err.Error()
		// 止まった理由が待ち時間を名乗っていれば載せる（ADR 0130）。記録（run）には
		// 残さない。待つ長さは、いま返すこの応答でしか意味が無い。
		out.RetryAfterSeconds = retryAfterSeconds(err, time.Now())
	}

	c.JSON(http.StatusCreated, out)
}

// getCreationProgress は走っている作成の進み具合を返す（ADR 0150）。
func (h *handlers) getCreationProgress(c *gin.Context) {
	if h.creations == nil {
		h.githubNotConfigured(c)
		return
	}

	p, err := h.creations.Progress(c.Request.Context(), c.Param("id"), c.Param("annotationId"))
	if err != nil {
		h.fail(c, err)
		return
	}
	c.JSON(http.StatusOK, apitypes.CreationProgress{Running: p.Running, Done: p.Done, Total: p.Total})
}

// failCreate は作成のエラーを応答にする。
//
// 写し替えは errors.go の表が持つ。ここに残すのは記録だけで、ステータスと code を
// 決め直さない。
func (h *handlers) failCreate(c *gin.Context, err error) {
	if errors.Is(err, usecase.ErrCreationIncomplete) {
		// 1 件も作れずに失敗した。GitHub 側の問題なので手元の記録に残す。
		h.logger.ErrorContext(c.Request.Context(), "creation failed",
			slog.String("path", c.Request.URL.Path), slog.Any("error", err))
	}

	// GitHub で直されていた・draft issue でなくなっていた（ADR 0125、#434）。
	// **ステータスと code は表から引き**、ここで足すのは項目ごとの中身だけ。
	// 画面はそれで差分と止まった理由を見せる。
	var changed *usecase.ChangedOnGitHubError
	if errors.As(err, &changed) {
		if m, ok := lookupError(err); ok {
			c.JSON(m.status, toCreationConflict(m.code, changed))
			return
		}
	}

	h.fail(c, err)
}

// toCreationConflict は書く前に止めた項目を 409 の本文に詰める。
func toCreationConflict(code apitypes.ErrorCode, changed *usecase.ChangedOnGitHubError) apitypes.CreationConflict {
	edited := make([]apitypes.EditedDraftIssue, len(changed.Edited))
	for i, it := range changed.Edited {
		edited[i] = apitypes.EditedDraftIssue{
			ItemID: it.ItemID, Title: it.Title, Body: it.Body, Version: it.Version,
		}
	}
	unavailable := make([]apitypes.UnavailableDraftIssue, len(changed.Unavailable))
	for i, it := range changed.Unavailable {
		unavailable[i] = apitypes.UnavailableDraftIssue{
			ItemID: it.ItemID, Reason: apitypes.UnavailableReason(it.Reason),
		}
	}
	return apitypes.CreationConflict{
		Code: code, Error: changed.Error(), EditedItems: edited, UnavailableItems: unavailable,
	}
}

// toOverwrites は上書きを選んだ項目を集める（ADR 0125）。
//
// 更新先の無い項目の値は捨てる。上書きする相手が無い。
func toOverwrites(req apitypes.Interpretation) usecase.Overwrites {
	var out usecase.Overwrites
	for _, it := range req.Items {
		if it.PreviousItemID == "" || it.OverwriteVersion == "" {
			continue
		}
		if out == nil {
			out = make(usecase.Overwrites)
		}
		out[it.PreviousItemID] = it.OverwriteVersion
	}
	return out
}

// toInterpretation は境界の DTO をドメインの解釈結果に詰め替える。
func toInterpretation(req apitypes.Interpretation) domain.Interpretation {
	in := domain.Interpretation{
		Summary: req.Summary,
		Items:   make([]domain.InterpretedItem, 0, len(req.Items)),
	}

	for _, it := range req.Items {
		item := domain.InterpretedItem{
			LocalID: it.LocalID,
			Kind:    domain.ItemKind(it.Kind),
			Title:   it.Title,
			Body:    it.Body,
		}
		if it.ParentLocalID != "" {
			parent := it.ParentLocalID
			item.ParentLocalID = &parent
		}
		// 省略は「GitHub にある epic を親にしない」。**空文字は省略に畳まない。**
		// ドメインの検証で 400 にする。ユースケース層がその注釈の epic かを
		// 確かめる（ADR 0134）。
		if it.ParentItemID != nil {
			parent := *it.ParentItemID
			item.ParentItemID = &parent
		}
		// 空文字は「新規」。ユースケース層がその注釈のものかを確かめる。
		if it.PreviousItemID != "" {
			previous := it.PreviousItemID
			item.PreviousItemID = &previous
		}
		in.Items = append(in.Items, item)
	}

	return in
}

// toCreatedRun は保存した run を境界の DTO に詰め替える。
func toCreatedRun(run port.SyncRun) apitypes.CreatedRun {
	return apitypes.CreatedRun{
		RunID:     run.ID,
		CreatedAt: run.CreatedAt,
		Items:     toSyncItems(run.Items),
	}
}
