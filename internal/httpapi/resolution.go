package httpapi

import (
	"fmt"
	"net/http"
	"strconv"

	"github.com/gin-gonic/gin"

	"github.com/yusuke0610/etoki/internal/httpapi/apitypes"
	"github.com/yusuke0610/etoki/internal/usecase"
)

// resolveUnconfirmedItem は届いたか分からない書き込み 1 件に、開発者が GitHub を
// 見て確かめた結果を書き足す（ADR 0126）。
//
// 入力の検証はユースケース層が持つ（`.claude/rules/validation-boundaries.md`）。
// ここで読むのはパスの数と本文の形だけ。
func (h *handlers) resolveUnconfirmedItem(c *gin.Context) {
	// 「無かった」は GitHub を引かないが、未確定の書き込みは GitHub に書く構成で
	// しか生まれない。作成と同じ条件で開けておく。
	if h.creations == nil {
		h.githubNotConfigured(c)
		return
	}

	recordID, err := strconv.ParseInt(c.Param("recordId"), 10, 64)
	if err != nil || recordID <= 0 {
		h.badRequest(c, fmt.Errorf("recordId %q is not a record", c.Param("recordId")))
		return
	}

	var req apitypes.UnconfirmedResolutionRequest
	if !h.bindJSON(c, &req) {
		return
	}

	if err := h.creations.ResolveUnconfirmed(c.Request.Context(),
		c.Param("id"), c.Param("annotationId"), recordID,
		usecase.UnconfirmedAnswer{Resolution: usecase.Resolution(req.Resolution), ItemURL: req.ItemURL},
	); err != nil {
		h.fail(c, err)
		return
	}

	c.Status(http.StatusNoContent)
}
