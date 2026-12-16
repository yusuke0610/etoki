---
paths:
  # 行として意味が決まらない組み合わせを DB でも作らせない、はスキーマ側の話。
  - "migrations/**"
  - "internal/adapter/sqlite/**"
---

# 行の不変条件とマイグレーション

入力の検証の置き場所（単一ゲート）は `.claude/rules/validation-boundaries.md`。
ここは、それとは別に DB が守るもの。

- **単一ゲートは入力の検証についての約束。行として意味が決まらない組み合わせは
  DB でも作らせない。** 重複ではなく、守っている対象が違う。ユースケースが
  弾いていても、復元や保守 SQL はそこを通らない（#117）。
- **対で意味を持つ列は、CHECK に組み合わせの全象限を書く。** 「理由が NULL なら
  許す」だけだと、裏返しの不整合（結末が `incomplete` なのに理由が無い行）が
  通る。**許す形と禁じる形の両方を式に出す。** 既存行のための「どちらも NULL」を
  許すなら、それも象限の 1 つとして書く（#117 / #130）。
- **子テーブルから `REFERENCES ... ON DELETE CASCADE` されている表を作り直すなら、
  SQL の先頭行に `-- etoki:rebuild-table` を置く**（ADR 0049）。SQLite は CHECK を
  後から変えられないのでテーブル再作成が要るが、`PRAGMA foreign_keys` は
  トランザクション内では no-op なので、既定の適用経路（`applyMigration` が常に
  1 トランザクションでラップする）では切れない。`foreign_keys=ON`（`db.go`）の
  まま親を `DROP TABLE` すると暗黙 DELETE が子テーブルの `ON DELETE CASCADE` を
  発火させ、履歴（`sync_items` 等）が全件消える。印を書き忘れると**エラーには
  ならず、黙って消える。** 親テーブルを触る作り直しには、子の行が残ることを
  見るテストを必ず添える（`TestMigrate_RebuildKeepsChildRows`）。
- **接続ごとに効く設定（`PRAGMA`）を一時的に外したら、戻すのは呼び出し元の
  `ctx` に引きずられない文脈で行い、戻せなかった接続はプールへ帰さない。**
  `database/sql` は `Conn.Close()` で物理接続をプールへ戻し、`ResetSession` は
  `PRAGMA` を戻さない。外したまま帰った接続を後続が掴むと、守りが**エラーを
  出さずに**外れる（ADR 0049、#134）。
