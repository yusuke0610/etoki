---
paths:
  - "web/src/**/*.css"
  - "web/src/app/theme.ts"
  - "web/src/board/BoardPage.tsx"
  - "web/src/board/BoardMenu.tsx"
  - "web/src/board/layout.ts"
  - "web/src/board/useBoardLayout.ts"
  - "web/e2e/layout.spec.ts"
---

# 配色と画面の置き方

ボタンの格と `etoki-ui` の印は、どの部品を足すときにも要るので `web/CLAUDE.md`
に置いてある。

## 配色（ADR 0055）

- **色は `web/src/app/tokens.css` の変数だけで決める。規則に色を直書きしない。**
  ダークは `:root[data-theme="dark"]` で変数を差し替えるだけなので、直書きが
  1 つでも残るとそこだけ明るいまま残る。変数の名前は色味ではなく役割で付ける。
  **ロゴの SVG だけは例外**（`web/src/app/CLAUDE.md` の「ロゴ」）。
- **余白・文字の大きさ・角丸も同じ場所の変数で決める**（`--space-*` / `--text-*` /
  `--radius-*`）。**段を増やさない。** 近い段が 2 つ並ぶと、揃えそこねたのか
  意図して分けたのかが読めない。刻みと角丸を Excalidraw に合わせてある理由は
  変数の隣のコメント。
- **Excalidraw 自身の配色も `web/src/app/tokens.css` で上書きする**（ADR 0065）。
  守るものが 2 つある。**セレクタを `:root:root .excalidraw` より弱くしない。**
  ライブラリのダークは `.excalidraw.theme--dark` で、擬似クラス 1 つでは特異性が
  並ぶだけなので、**ダークだけ元の色に戻る。** そして **etoki 側のブランドの
  変数には `--color-` を付けない。** `--color-brand-hover` などはライブラリが
  自前で使っていて、同じ名前にすると上書きが自分自身を指す。
- **部品の枠は `--color-control-border`。境界（`--color-border`）と分けて持つ。**
  境界は面の区切りで、部品の輪郭まで同じ薄さにすると地に溶ける。
- **注釈の印（`--color-annotation`）と選択枠（`--color-selection`）は同じ値にする。**
  片方だけ変えると、キャンバスの上で印と選択が別の色になり、合わせた理由が
  その場で消える（ADR 0065）。
- **ブラウザが描く部品の文字色を変えるなら、地も変数で持つ。** 既定の地は
  プラットフォームで違い、Linux の Chromium は `select` にもボタン地を敷く
  （ダークでは中間の灰色）。文字色だけ変えると、手元（macOS）の axe が通っても
  CI（Linux）で AA を切って落ちうる。
- **テーマを持つのは App の `useTheme`（`web/src/app/theme.ts`）だけ。** Excalidraw
  には `theme` として渡し、メニューで切り替えられたら `onChange` から返す。
  BoardPage で持ち直さない。**返すのはキャンバスが前回と違うテーマを言ってきた
  ときだけ。** 渡している `theme` と比べると、OS の設定が変わった直後の古い
  `onChange` を選び直しと取り違える。
- **テーマは未保存の判定（`sceneSignature`）に入れない。** 保存が書かない
  （`sceneJSON` の直列化が落とす）ので、入れると切り替えただけで未保存になる。
- **切り替えの口はキャンバスのメニューの 1 つだけ**（ADR 0055 / 0065）。メニューの
  中身は etoki が組んでいる（`BoardMenu`）ので、**テーマの項目は
  `MainMenu.DefaultItems.ToggleTheme` で並べ直してある。外すと口が消える。**
  `theme` を渡すとライブラリは既定でその項目を隠すので、`UI_OPTIONS` の
  `toggleTheme: true` も外さない。

## 画面の幅と置き方（ADR 0075）

ボードの画面は 3 つの置き方を持つ（並べる・重ねる・スマホ）。**機能は幅で
変えない。** 変わるのは置き方だけ。

- **置き方は `web/src/board/layout.ts` の純関数 1 つで決める。** 境目は
  Excalidraw 0.18.1 がモバイル用 UI に切り替える式と定数の写し。**別の境目を
  足さない。** CSS で幅の条件を書くとき（一覧・ログイン・作成先の選択の
  `@media`）も同じ式にする。
- **Excalidraw を上げたら `web/e2e/layout.spec.ts` の「置き方と Excalidraw の
  判定が揃っている」で確かめる。** 写しが古くなったことに気づけるのはそこだけ
  で、落ちたら `layout.ts` の定数を直す。
- **測るのは注意の帯を除いた枠（`.board-main`）。** 衝突・上限超え・削除の確認
  のような、キャンバスを押し下げる帯を足すなら、この枠の外（上）に置く。
  **スマホの上の帯はこの枠の中に置く。** 置き場所を取り違えると、帯の有無で
  Excalidraw の判定とずれるか、置き方が履歴に依存する。
- **形は CSS が `.board[data-layout]` で決める。** コンポーネントが置き方で
  変えるのは、スマホの上の帯を出すこと・`renderTopRightUI` で何も返さないこと・
  右端の帯を出さないことだけ。`renderTopRightUI` は**引数の `isMobile` ではなく
  etoki の置き方で**出し分ける。
- **パネルの幅は `--side-panel-width` 1 つ。TypeScript に写さない**
  （`useBoardLayout` が変数を読む）。パネルは境界線まで含めた幅にしておく。
  外に 1px 足されると、並べる境目ちょうどで Excalidraw だけがモバイル用 UI になる。
- **スマホで全面に開くパネルと詳細は、上の帯の 1 段目を覆わない**（ADR 0021）。
  閉じた面から焦点を戻す先の候補には、上の帯の「絵解いた」も並べてある
  （`AnnotationDetail`）。全面のパネルを閉じる口を足したら、そこも確かめる。
