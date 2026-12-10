package usecase

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"slices"
	"strconv"

	"github.com/yusuke0610/etoki/port"
)

// 届いたか分からない書き込みを確かめるときのエラー（ADR 0126）。
//
// **指された item を結べない理由ごとに分ける。** どれも「結べない」だが、
// 開発者が次にすることが違う（URL を貼り直す、GitHub で中身を見る、別の item を
// 探す）。
var (
	// ErrUnconfirmedItemNotFound は、その注釈に確かめる書き込みが無いことを表す。
	// 確かめ済み、あとの確定で解けた、別の注釈のもの、がここに来る。
	ErrUnconfirmedItemNotFound = errors.New("etoki: unconfirmed write not found")

	// ErrItemNotInProject は、URL が指す item が作成先の Project に見つからない
	// ことを表す。別の Project の item か、URL の写し間違い。
	ErrItemNotInProject = errors.New("etoki: item is not in the target project")

	// ErrItemLookupTruncated は、上限まで辿っても見つからなかったことを表す
	// （port.ProjectItemLookup.Truncated）。**「無い」とは言わない。** 見ていない
	// ところに在るかもしれない。
	ErrItemLookupTruncated = errors.New("etoki: gave up looking for the item")

	// ErrItemNotDraftIssue は、指された item が draft issue ではないことを表す。
	// etoki が作るのは draft issue だけなので、本物の issue や PR は結ばない。
	ErrItemNotDraftIssue = errors.New("etoki: item is not a draft issue")

	// ErrItemLookupFailed は、GitHub に item を問い合わせられなかったことを表す。
	//
	// **元のエラーと一緒に包む。** GitHub が断った（port.ErrForbidden /
	// port.ErrNotAuthenticated）なら打ち手はそちらで決まるので、httpapi の表は
	// それらを先に引く。どれでもなければ、上流の失敗として返す。包まないと、
	// 名乗らない失敗が DB の失敗と同じ 500 に落ち、開発者は GitHub を疑えない。
	ErrItemLookupFailed = errors.New("etoki: could not look up the item on github")

	// ErrItemAlreadyRecorded は、指された item をこのボードの記録がすでに指して
	// いることを表す。結ぶと 1 つの item に 2 つの記録が付き、畳み込み（ADR 0026）
	// が別々の書き込みを 1 件にまとめる。
	ErrItemAlreadyRecorded = errors.New("etoki: item is already recorded on this board")
)

// Resolution は開発者が GitHub を見て確かめた結果（ADR 0126）。
//
// **真偽値にしない。** ゼロ値が「無かった」になると、送り忘れが在る draft issue の
// 記録を畳み込みから外す。ゼロ値（空文字）は誤りとして弾く。
type Resolution string

// Resolution の取りうる値。
const (
	// ResolutionPresent は GitHub に在った。作成なら draft issue が在り、更新なら
	// 書き換えが届いていた。
	ResolutionPresent Resolution = "present"
	// ResolutionAbsent は GitHub に無かった。
	ResolutionAbsent Resolution = "absent"
)

// UnconfirmedAnswer は開発者が GitHub を見て答えたこと（ADR 0126）。
type UnconfirmedAnswer struct {
	// Resolution は確かめた結果。
	Resolution Resolution
	// ItemURL は在った作成のときだけ要る。GitHub で item を開いたときの URL で、
	// `itemId` に数値の識別子が載っている（ADR 0057）。
	//
	// **更新と、無かったときは空にする。** 黙って捨てると、渡した値が使われ
	// なかったことに呼び出し側が気づけない（.claude/rules/validation-boundaries.md）。
	ItemURL string
}

// ResolveUnconfirmed は届いたか分からない書き込み 1 件に、開発者が確かめた結果を
// 書き足す（ADR 0126）。
//
// **確かめるのは開発者。** etoki は GitHub の状態を推し量らず、答えを記録する。
// 在った作成だけは、指された item が結んでよい相手かを GitHub で確かめる
// （作成先の Project にある・draft issue である・このボードの記録がまだ指して
// いない）。**読むだけで、GitHub には何も書かない。** 種別や親のフィールドが
// 欠けていても埋めない。
//
// 取り消しの口は無い。何が起きるかは押す前に画面が言う。
func (s *CreationService) ResolveUnconfirmed(
	ctx context.Context, boardID, annotationID string, recordID int64, ans UnconfirmedAnswer,
) error {
	// 作成と同じく直列化する。作成の途中で確かめると、作成が記録しようとして
	// いる item を、記録済みかどうかの照合をすり抜けて結べてしまう。
	release, err := s.locks.Acquire(ctx, boardID)
	if err != nil {
		return err
	}
	defer release()

	acc, err := s.access(ctx, boardID)
	if err != nil {
		return err
	}

	if ans.Resolution != ResolutionPresent && ans.Resolution != ResolutionAbsent {
		return fmt.Errorf("%w: resolution %q", ErrInvalidInput, ans.Resolution)
	}
	found := ans.Resolution == ResolutionPresent

	open, err := s.mappings.ListUnconfirmedItemsByBoard(ctx, boardID)
	if err != nil {
		return err
	}
	i := slices.IndexFunc(open[annotationID], func(it port.SyncItem) bool { return it.ID == recordID })
	if i < 0 {
		return fmt.Errorf("%w: %d on %s", ErrUnconfirmedItemNotFound, recordID, annotationID)
	}
	target := open[annotationID][i]

	res := port.UnconfirmedResolution{RecordID: recordID, Present: found, ResolvedAt: s.now()}

	// 作成で在ったときだけ、相手の item を指してもらう。それ以外で URL が来たら
	// 弾く。更新は相手の ID を持っており、無かったものには指す相手が無い。
	creation := target.ItemID == ""
	if !found || !creation {
		if ans.ItemURL != "" {
			return fmt.Errorf("%w: itemUrl is only for a creation that was found", ErrInvalidInput)
		}
		return s.resolve(ctx, boardID, annotationID, res)
	}

	databaseID, err := parseItemURL(ans.ItemURL)
	if err != nil {
		return err
	}
	if !acc.Board.Target.Selected() {
		return fmt.Errorf("%w: %s", ErrTargetNotSelected, boardID)
	}

	lookup, err := s.github.FindProjectItem(ctx, acc.Board.Target.ProjectID, databaseID)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrItemLookupFailed, err)
	}
	switch {
	case lookup.Item == nil && lookup.Truncated:
		return fmt.Errorf("%w: itemId %d", ErrItemLookupTruncated, databaseID)
	case lookup.Item == nil:
		return fmt.Errorf("%w: itemId %d", ErrItemNotInProject, databaseID)
	case !lookup.Item.DraftIssue:
		return fmt.Errorf("%w: itemId %d", ErrItemNotDraftIssue, databaseID)
	}

	recorded, err := s.recordedItemIDs(ctx, boardID, open)
	if err != nil {
		return err
	}
	if _, ok := recorded[lookup.Item.ItemID]; ok {
		return fmt.Errorf("%w: itemId %d", ErrItemAlreadyRecorded, databaseID)
	}

	res.ItemID = lookup.Item.ItemID
	res.ItemDatabaseID = lookup.Item.DatabaseID
	return s.resolve(ctx, boardID, annotationID, res)
}

// resolve は確かめた結果を書く。行が一覧から外れていたら（あいだに確かめられた
// など）、見つからないとして返す。
func (s *CreationService) resolve(
	ctx context.Context, boardID, annotationID string, res port.UnconfirmedResolution,
) error {
	err := s.mappings.ResolveUnconfirmedItem(ctx, boardID, annotationID, res)
	if errors.Is(err, port.ErrNotFound) {
		return fmt.Errorf("%w: %w", ErrUnconfirmedItemNotFound, err)
	}
	return err
}

// recordedItemIDs はこのボードの記録が指している item の ID を集める。
//
// 「いま GitHub に在るもの」（畳み込み）と、届いたか分からない更新が指すもの。
// 注釈をまたいで見る。同じ item を 2 つの絵が指すと、どちらを書き換えても
// もう片方の記録が古くなる。
func (s *CreationService) recordedItemIDs(
	ctx context.Context, boardID string, open map[string][]port.SyncItem,
) (map[string]struct{}, error) {
	folded, err := s.mappings.ListItemsByBoard(ctx, boardID)
	if err != nil {
		return nil, err
	}

	ids := map[string]struct{}{}
	for _, group := range []map[string][]port.SyncItem{folded, open} {
		for _, items := range group {
			for _, it := range items {
				if it.ItemID != "" {
					ids[it.ItemID] = struct{}{}
				}
			}
		}
	}
	return ids, nil
}

// parseItemURL は GitHub で item を開いたときの URL から、数値の識別子を読む。
//
// **見るのは `itemId` だけ。** URL の土台（どの Project か）は照合しない。
// Project の URL は owner が user か org かで形が変わり、etoki はどちらなのかを
// 知らない（ADR 0025）。その item が作成先の Project にあるかは、作成先を
// GitHub で引いて確かめる。
func parseItemURL(raw string) (int64, error) {
	if raw == "" {
		return 0, fmt.Errorf("%w: itemUrl is required for a creation that was found", ErrInvalidInput)
	}
	u, err := url.Parse(raw)
	if err != nil {
		// *url.Error は入力をそのまま載せる。貼られたものなので伏せる必要は
		// 無いが、形を揃えて理由だけを運ぶ。
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return 0, fmt.Errorf("%w: itemUrl is not a URL: %w", ErrInvalidInput, err)
	}
	raw = u.Query().Get("itemId")
	if raw == "" {
		return 0, fmt.Errorf("%w: itemUrl has no itemId", ErrInvalidInput)
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		return 0, fmt.Errorf("%w: itemId %q is not an item", ErrInvalidInput, raw)
	}
	return id, nil
}
