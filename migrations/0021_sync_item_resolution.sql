-- 届いたか分からない書き込みに、開発者が GitHub を見て確かめた結果を書き足す
-- （ADR 0126、#439）。
--
-- 未確定の行（confirmed = 0、ADR 0056）は、ここまで解く手段が無かった。とくに
-- item ID を持たない作成は、後の run で同じ item に書くこともできないので、
-- 一覧に残り続けていた。
--
-- **行は消さない。** run は「1 回の実行」の記録で、何をしたかは確かめたあとも
-- 変わらない（ADR 0007）。足すのは「確かめた結果」と「いつ確かめたか」だけ。
--
-- resolution の意味:
--
--   NULL      まだ確かめていない（これまでどおりの行と、確定して書けた行）
--   'present' 在った。confirmed を 1 にし、作成なら item ID も埋める
--   'absent'  無かった。confirmed は 0 のまま。畳み込みにも未確定の一覧にも
--             出ない
--
-- 2 つの列は対で意味を持つので、組み合わせの全象限を CHECK に書く
-- （.claude/rules/validation-boundaries.md）:
--
--   resolution なし / resolved_at なし → 許す
--   'present'      / あり / confirmed = 1 → 許す（item ID は 0013 の CHECK が見る）
--   'absent'       / あり / confirmed = 0 → 許す
--   それ以外（片方だけ、在ったのに未確定、無かったのに確定） → 禁じる
--
-- 既存の行はどちらも NULL で始まるので、象限の 1 つめに入る。
--
-- **1 つめの列には値の範囲だけを置き、組み合わせは 2 つめの列に置く。** ADD
-- COLUMN の CHECK はその時点で在る列しか参照できない。
--
-- **組み合わせは CASE で書く。** `resolution = 'present' AND ...` を OR で
-- 並べると、resolution が NULL の行で式全体が NULL になり、CHECK は NULL を
-- 通す。時刻だけが入った行が素通りする。
ALTER TABLE sync_items
  ADD COLUMN resolution TEXT NULL
  CHECK (resolution IS NULL OR resolution IN ('present', 'absent'));

ALTER TABLE sync_items
  ADD COLUMN resolved_at TEXT NULL
  CHECK (
    CASE
      WHEN resolution IS NULL THEN resolved_at IS NULL
      WHEN resolution = 'present' THEN resolved_at IS NOT NULL AND confirmed = 1
      WHEN resolution = 'absent' THEN resolved_at IS NOT NULL AND confirmed = 0
      ELSE 0
    END
  );
