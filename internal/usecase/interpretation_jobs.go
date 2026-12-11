package usecase

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"log/slog"

	"github.com/yusuke0610/etoki/internal/domain"
	"github.com/yusuke0610/etoki/port"
)

// InterpretationJobInput は解釈のジョブが頼まれたもの。
type InterpretationJobInput struct {
	AnnotationID string
	// InterpretationInput は、このジョブが読んだ入力の要約（interpretationInput）。
	// 画面は保存のあと、注釈の状態の同じ値と比べて、結果を残すかを決める（ADR 0123）。
	InterpretationInput string
}

// InterpretationJob は 1 回の解釈の、いまの様子。
type InterpretationJob = Job[InterpretationJobInput, InterpretationResult]

// InterpretationJobs は解釈をリクエストから切り離して走らせる。
//
// 解釈は 1〜数分かかる。リクエストに結びつけると、画面を離れた時点で結果の
// 受け取り手がいなくなるのに、サーバーは走り続けて枠を握る。画面は終わった
// つもりで再実行し、枠に弾かれる（#307）。**走らせるのと結果を受け取るのを
// 別のリクエストにする**（ADR 0085）。置き場の約束は jobTable。
type InterpretationJobs struct {
	svc   *InterpretationService
	table *jobTable[InterpretationJobInput, InterpretationResult]
}

// NewInterpretationJobs は InterpretationJobs を作る。
//
// ジョブの上限は svc の 1 回の上限と呼ぶ回数から導く（jobTimeout）。
func NewInterpretationJobs(svc *InterpretationService, opts ...JobsOption) *InterpretationJobs {
	return &InterpretationJobs{
		svc: svc,
		table: newJobTable[InterpretationJobInput, InterpretationResult](
			"interpretation", svc.limits, svc.logger, ErrInterpretationFailed,
			jobTimeout(svc.maxAttempts, svc.callTimeout), opts),
	}
}

// Start は解釈を始めて、ジョブを返す。LLM の応答は待たない。
//
// 認可と入力の検証、枠の確保までは呼び出しの中で行う。404 / 400 / 429 は
// 始める時点で返り、ジョブにならない（ADR 0044）。
//
// **同じ操作者が同じ注釈（保存済みの内容が同じもの）をまだ解釈している最中なら、
// 新しく始めず、そのジョブを返す。** そのとき images は読まない。別の注釈は枠に
// 弾かれる（429）。
func (j *InterpretationJobs) Start(
	ctx context.Context, boardID, annotationID string, images []port.Image,
) (InterpretationJob, error) {
	return j.table.start(ctx, boardID, func() (jobRequest[InterpretationJobInput, InterpretationResult], error) {
		p, err := j.svc.prepare(ctx, boardID, annotationID, images)
		if err != nil {
			return jobRequest[InterpretationJobInput, InterpretationResult]{}, err
		}

		input := interpretationInput(p.scene, p.annotation)
		return jobRequest[InterpretationJobInput, InterpretationResult]{
			input: InterpretationJobInput{AnnotationID: annotationID, InterpretationInput: input},
			// 同じ注釈 ID でも、保存で内容が変われば別の入力。保存前のシーンを
			// 読んでいるジョブを返さない。
			//
			// **鍵は解釈が読む入力の要約（interpretationInput）から作る。
			// AnnotationHash ではない。** あちらは frame の名前を入れない
			// （ADR 0079）ので、名前だけ変えて保存し直すと、古い名前で走っている
			// ジョブが返る（ADR 0085）。
			//
			// **ボードの背景も鍵に入れる**（ADR 0093）。背景はハッシュには入らない
			// が、保存すれば LLM に渡すものが変わる。入れないと、背景を直して押し
			// 直したときに古い背景で走っているジョブが返る。別の絵から作ったものは
			// 入れない。変わるのは保存ではなく作成で、前回ぶんを入れないのと同じ。
			// 背景は何でも書けるので末尾に置く（区切りの後ろに続くものが無い）。
			//
			// **矢印のつながりは interpretationInput の中で、LLM に渡す形
			// （connectionsSection）で入る**（ADR 0096）。ハッシュの形（ArrowLink）
			// ではないので、そこでは ComputeContentHash に矢印を渡さない。
			key: annotationID + "\x00" + input + "\x00" + p.context.Premise,
			attrs: []any{
				slog.String("board", boardID), slog.String("annotation", annotationID),
			},
			run: func(ctx context.Context) (InterpretationResult, error) {
				return j.svc.execute(ctx, boardID, annotationID, p)
			},
		}, nil
	})
}

// Get はジョブを 1 件返す。**読んでも消えない**（jobTable.get）。
func (j *InterpretationJobs) Get(
	ctx context.Context, boardID, jobID string,
) (InterpretationJob, error) {
	if _, err := j.svc.access(ctx, boardID); err != nil {
		return InterpretationJob{}, err
	}
	return j.table.get(ctx, boardID, jobID)
}

// List は操作者の、そのボードのジョブを始めた順に返す。結果は含めない。
func (j *InterpretationJobs) List(ctx context.Context, boardID string) ([]InterpretationJob, error) {
	if _, err := j.svc.access(ctx, boardID); err != nil {
		return nil, err
	}
	return j.table.list(ctx, boardID), nil
}

// Discard はジョブを要らないものとして捨てる。走っていれば止める。
func (j *InterpretationJobs) Discard(ctx context.Context, boardID, jobID string) error {
	if _, err := j.svc.access(ctx, boardID); err != nil {
		return err
	}
	return j.table.discard(ctx, boardID, jobID)
}

// interpretationInput は、解釈が保存済みシーンから読む入力の要約を返す。
//
// 入れるのは、プロンプトに載る形の文字（promptTexts、frame の名前と折り返す前の
// 文字）・粒度・種別・人がつないだ矢印の結び先（ADR 0096）と、作成が照合する
// content_hash（AnnotationHash）。**ジョブの鍵と、保存の
// あとに引いた解釈を残すかの判定（ADR 0123）が同じものを使う。** 別々に組むと、
// 鍵には入れたのに判定に入れ忘れた入力の変わった保存で、古い解釈が残る。
//
// **ボードの背景は入れない。** 背景はシーンの保存では変わらず、書き換えても
// 引いた解釈は捨てない（ADR 0093）。ジョブの鍵は背景を自分で足す。画像は
// キャンバスから取る（ADR 0018）ので、サーバーは知らない。比べるのは画面。
//
// **content_hash も入れる。** 作成は解釈の content_hash といまのそれを照合する
// （ADR 0010）。content_hash は矢印の結び先を要素 ID で持つ（ADR 0129）ので、
// 同じ文字の別の箱へつなぎ直した保存では、プロンプトの文字も矢印の節も変わらずに
// content_hash だけが変わる。入れないと、作成に使えない解釈が保存のあとに残る。
// 折り返したあとの文字はどちらにも入らないので、箱の幅だけを変えた保存では
// 要約も変わらない。
//
// 値に意味は無い。等しいかだけを比べる。
//
// **矢印の節が上限（MaxConnectionsSectionBytes）を超える絵は、組み立てずに空文字を
// 返す。** 節は矢印ごとに結び先の文字を書き出すので、保存の上限の中のシーンでも
// 桁違いに膨らみうる。注釈の一覧は取得のたびにすべての絵でこれを呼ぶので、測る
// 前に組み立てると一覧の取得がメモリを食い潰す（#545）。その絵は解釈を始められ
// ない（prepare が弾く）ので、どのジョブの入力とも一致せず、保存のあとに残る
// 解釈も無い。
func interpretationInput(scene domain.Scene, a domain.Annotation) string {
	conns := scene.AnnotationConnections(a.ID)
	if connectionsSectionMaxLen(conns) > MaxConnectionsSectionBytes {
		return ""
	}
	h := sha256.Sum256([]byte(string(domain.ComputeContentHash(
		promptTexts(scene.AnnotationTexts(a.ID)), nil, a.Granularity, a.Kind)) +
		"\x00" + connectionsSection(conns) +
		"\x00" + string(scene.AnnotationHash(a))))
	return hex.EncodeToString(h[:])
}
