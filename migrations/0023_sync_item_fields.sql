-- draft issue を書いたあとに、種別（Kind）と親（Parent）を設定し終えたかを
-- 行ごとに持つ（ADR 0139、#441）。
--
-- draft issue の書き込みが通ったあとのフィールド設定で止まると、その行は
-- 確定（confirmed = 1）として記録され、ふつうの「作成した」と見分けが付か
-- なかった。GitHub には種別も親も無い draft issue が残り、Project のビューから
-- 漏れる。
--
-- fields の意味:
--
--   NULL      記録していなかった頃の行。印を出さない
--   'set'     設定し終えた
--   'not_set' 設定し終えなかった。draft issue が届いたか分からない行
--             （confirmed = 0）も、設定に進んでいないのでこちら
--
-- **設定し終えたのは、draft issue が届いたと確かめられた行だけ。** 届いたか
-- 分からない行で「設定できた」は意味が決まらないので、組み合わせを CHECK に
-- 書く（.claude/rules/validation-boundaries.md）:
--
--   NULL      / confirmed は問わない → 許す（既存の行）
--   'set'     / confirmed = 1       → 許す
--   'set'     / confirmed = 0       → 禁じる
--   'not_set' / confirmed は問わない → 許す（届いたか分からない行を、開発者が
--                                       「在った」と確かめて確定にしても、
--                                       設定はしていないので 'not_set' のまま）
--
-- **CASE で書く。** OR で並べると、fields が NULL の行で式が NULL になり、
-- CHECK は NULL を通す。ここでは NULL を通したいので結果は同じだが、0021 と
-- 同じ書き方に揃えて、象限を 1 行ずつ読めるようにする。
ALTER TABLE sync_items
  ADD COLUMN fields TEXT NULL
  CHECK (
    CASE
      WHEN fields IS NULL THEN 1
      WHEN fields = 'set' THEN confirmed = 1
      WHEN fields = 'not_set' THEN 1
      ELSE 0
    END
  );
