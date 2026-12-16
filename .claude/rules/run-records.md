---
paths:
  # 記録を書く側（作成）、読む側（一覧・削除・状態）、置き場所（sqlite と
  # スキーマ）、境界の DTO。
  - "internal/usecase/**"
  - "internal/adapter/sqlite/**"
  # 確定と未確定を分けて返す契約（`unconfirmedItems`）の境界。
  - "internal/httpapi/annotation.go"
  - "internal/httpapi/board.go"
  - "internal/httpapi/resolution.go"
  # 始めた 1 件を取り消しで切らない、は書く側のアダプタでも要る。
  - "internal/adapter/github/**"
  - "migrations/**"
  - "port/**"
  - "etoki.go"
---

# 実行の記録（`sync_runs` / `sync_items`）

- **`sync_runs` は履歴。** 再実行しても過去の run を消さない（ADR 0007）。**読む口は
  `ListRunsByAnnotation`**。畳まずに 1 回ずつ返し、新しい順は `id` で決め、件数は
  `usecase.MaxRunHistory` で頭打ちにする。**最新 run も `created_at` ではなく
  `id` で決める**（同一時刻がありうる）。
- **run の結末（`outcome`）は保存時に必ず決める（ADR 0043）。** `SaveRun` は
  ゼロ値を弾く。**読むときの NULL（記録していなかった頃の run）を成功に倒さない。**
  理由（`error`）が入るのは `incomplete` のときだけで、その食い違いは
  `sync_runs` の CHECK も 4 象限すべて弾く。**3 状態は変わらない**（途中失敗
  でも `created`、ADR 0009）。
  一覧には `lastRunOutcome` を別に出す。
- **run の記録にリクエストの `ctx` をそのまま渡さない**（ADR 0051）。記録は
  `WithoutCancel` と上限つきで行い、GitHub への書き込みは次の 1 件の手前で `ctx` を
  見て止める。**始めた 1 件は取り消しから切り離して最後まで待つ。** 止めるのを
  `port.GitHubClient` の実装に任せない。停止時は猶予が尽きる前にリクエストの `ctx`
  を切る（`cancelRequestsAfter`）。
  - **停止の猶予は `usecase.MaxCreationDrain` から導く**（ADR 0056）。固定値に
    戻すと、書き込み中に終わって run ごと記録を失う
    （`TestShutdownBudgetCoversCreationDrain`）。
- **手を付けた 1 件は、結果が分からなくても記録する**（ADR 0056）。
  `port.SyncItem.Confirmed` の false は「**届いたかどうかを知らない**」。分からない
  側に倒す（ゼロ値が false なのはこのため）。
  - **受理していないと言い切れる失敗だけは記録しない**（#438）。言い切れるかは
    実装が `port.ErrNotAccepted` を名乗るかで決まり、**名乗らなければ記録する。**
    条件は `internal/adapter/github/CLAUDE.md`。**draft issue を書いたあとの
    フィールド設定で断られたものは記録する。**
  - **作成では item ID を空のままにする**（埋めると在りもしない item が更新先の
    照合を通る、ADR 0026）。
  - **畳み込みには入れない。** `ListItemsByAnnotation` / `ListItemsByBoard` は
    `confirmed = 1` だけを返す。未確定は `ListUnconfirmedItemsByBoard` が畳まずに
    返し、契約では `unconfirmedItems` として分ける（ADR 0046）。あとで同じ item に
    確定の記録が付いたものは返さない。**自動で GitHub に照合しにいかない。**
  - **開発者が GitHub を見た結果は行に書き足す**（`resolution` / `resolved_at`、
    ADR 0126）。在ったなら確定にし（作成なら item ID も埋める）、無かったなら
    `confirmed = 0` のまま一覧から外す。**行は消さない。** 書ける行と一覧に
    出す行は同じ条件（`openUnconfirmed`）。在った作成の item は作成先で引いて確かめてから書く
    （`ResolveUnconfirmed`）。
  - **3 状態は変わらない。** 確定が 1 件も無くても `created`。`uncreated` に戻すと
    もう一度作る操作が消せない重複を生む（ADR 0009 / 0056）。
  - **確定しているなら item ID がある**（`SaveRun` と CHECK の両方で弾く）。
- **run は「1 回の実行」の記録で、「そのときの全体像」ではない**（ADR 0026）。
  触っていない item を新しい run にコピーしない。**いま GitHub に在るものは
  `ListItemsByAnnotation` / `ListItemsByBoard` が `item_id` で畳んで出す。画面に
  見せるのも畳み込みで、判定に使うのは最新 run のハッシュだけ。**
- **`sync_items` の `title` と `body` は作成時点のスナップショット**（ADR 0023）。
  作成の瞬間に控えなければ二度と取れない。詰め替えの経路（`applyOne` →
  `port.SyncItem` → `toSyncItem`）で写し忘れない。書き換える直前に GitHub と
  比べる相手もこの控え（ADR 0125）。
