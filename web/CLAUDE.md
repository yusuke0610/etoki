# web/ の規約

フロントエンドを触るときの約束。パスはリポジトリルートからで書く。

**ここに置くのは、触っているファイルを読んだだけでは気づけないことだけ。**
1 つのファイルで閉じる約束と細かい理由は、そのファイルのコメントとテストが正本。
書き写さない。

## ファイルの置き場所（ADR 0072）

**機能ごとに分け、単体テストは対象の隣に置く。** 種類（コンポーネント・フック・
関数）では分けない。

| ディレクトリ                           | 置くもの                                                 |
| -------------------------------------- | -------------------------------------------------------- |
| `web/src/app/`                         | アプリの殻（`App`）と、画面をまたいで使う道具            |
| `web/src/boards/`                      | ボードの一覧と、新しいボードのダイアログ                 |
| `web/src/board/`                       | 1 枚のボードの画面、そのフック、排他の表、右のパネルの枠 |
| `web/src/board/annotations/`           | 注釈のパネルと詳細、解釈・作成・実行の履歴               |
| `web/src/board/target/`                | 作成先の選択と、GitHub へ辿るリンク                      |
| `web/src/excalidraw/`                  | キャンバスに置くものと、シーンを読む純関数               |
| `web/src/api/` `auth/` `notification/` | 契約の型と呼び出し、ログイン、通知                       |

- **入口と設定が指すファイルは `web/src/` の直下に置く**（`main.tsx` /
  `test-setup.ts` / `index.css`）。
- **`index.ts` で束ねない。** どこから来た名前かを import の行で読めるようにする。
- **2 つの画面が使うものは、先に使い始めた側に置いたままにする。** 置き場所の
  ためだけに共通のディレクトリを作らない。
- **CSS も機能のディレクトリに置き、読む順は `web/src/index.css` の `@import`
  の並びで決める**（ADR 0073）。**コンポーネントから CSS を import しない。**
  並びがカスケードの順なので、規則を別のファイルへ移すと勝ち負けが変わりうる。
  画面をまたぐ規則（`.hint` / `.badge` / `.error` など）は `web/src/app/base.css`。
- **第三者のコードを写したら、そのファイルの先頭にライセンスの表示を置く**
  （ADR 0070。書き方は `.claude/rules/web-toolchain.md`）。

## 下の規約

1 つのディレクトリで閉じる約束はそのディレクトリの `CLAUDE.md` に、画面を
またぐ約束はこのファイルに置く。特定のファイルを触るときだけ要るものは
`paths` で絞った rules にある。

| 場所                                  | 中身                                   |
| ------------------------------------- | -------------------------------------- |
| `web/src/app/CLAUDE.md`               | ロゴ、開いているボードと URL           |
| `web/src/board/CLAUDE.md`             | キャンバスの移動、使い方のダイアログ   |
| `web/src/board/annotations/CLAUDE.md` | 引いた解釈と実行の履歴、更新と取り残し |
| `web/src/board/target/CLAUDE.md`      | GitHub へ辿るリンク                    |
| `web/src/boards/CLAUDE.md`            | ボードの一覧                           |
| `web/src/excalidraw/CLAUDE.md`        | ひな形、表                             |
| `web/src/api/CLAUDE.md`               | 生成物                                 |
| `web/e2e/CLAUDE.md`                   | モックの E2E                           |
| `web/e2e-stack/CLAUDE.md`             | 通しの E2E                             |
| `.claude/rules/styling-layout.md`     | 配色（ADR 0055）、画面の幅と置き方     |
| `.claude/rules/web-toolchain.md`      | ツールチェーン上の非自明な設定と固定   |

## 契約の型

- **`web/src/api/types.ts` の名前を import する。** `components["schemas"][...]`
  を直書きしない。**独自の別名を付けない。** 契約を直したときに追随先を機械的に
  辿れなくなる。

## バックエンドと揃える必要がある約束

片方だけ変えると壊れるもの。理由はルートと `internal/` の `CLAUDE.md` 群、
フロントでの守り方は挙げたファイルのコメントにある。

- **注釈の判定規則とメタデータの形は Go 側と同じにする**
  （`web/src/excalidraw/annotation.ts`）。**メタデータをフロントだけが読める形で
  持たない。**
- **「未保存」の判定（`web/src/excalidraw/dirty.ts`）は `content_hash` と揃えない。**
  署名に入れる基準は「保存が書くかどうか」。
- **保存の基準にする版を進めてよいのは、保存の応答とシーンの読み直しだけ**
  （ADR 0020 / 0092、`useSceneSave`）。改名などの応答の版を入れると、相手の保存を
  黙って上書きする。**409 でも 413 でも、キャンバスの内容は捨てない。**
- **`BoardDetail` を返す口は画像を運ばない**（ADR 0074）。キャンバスを作り直す
  導線では、開く口（`boardsApi.get`）で取り直す。
- **大きさの上限はサーバーだけが持つ**（ADR 0038 / 0074）。フロントに数値も、
  上限との比も置かない。届くのは判定の結果（`board.sceneOverLimit`）だけ。
- **解釈の前に保存を挟む**（ADR 0018 / 0077、`useEkidoki`）。**守っているのは UI
  だけ**なので、解釈を始める口を足したらここを通す。待ちを足したら、そのあいだに
  変わる場合を `useEkidoki.test.ts` の「絵解き」と「絵解く」の両方に足す。
- **入力の検証をフロントに重ねない**（`.claude/rules/validation-boundaries.md`）。

## キャンバスへの書き込み

- **見分けさせるための印は、キャンバスに重ねるだけで要素は変えない**（ADR 0036）。
  frame の `name` は解釈の入力。
- **etoki が加える変更は、人の操作として履歴に積む**（#144）。
  `useCanvasAnnotations` の `updateElements` を通す。
- **etoki が置く図形は、詰め替える前に `withCleanStyle` を通す**（ADR 0095、
  `web/src/excalidraw/drawingStyle.ts`）。
- **`<Excalidraw>` に渡すものは、中身が変わったときだけ作り直す**（ADR 0065）。
  子要素と `renderTopRightUI` も対象で、作り直すと**描き直しの輪が閉じずに更新の
  上限で落ちる**（E2E がほぼ全部落ちる）。`useMemo` の**依存にはプリミティブを
  入れる。**

## ボタン

- **格はクラスで決める**（#203）。`primary`（主となる操作）/ `quiet`（控えめ）/
  `danger`、**何も付けなければふつう。** **主となる操作は 1 つの面に 1 つ。赤は
  「消す」操作だけに使う。** `web/e2e/buttonTiers.spec.ts` が固定している。
- **拡張点（右上の島・下の帯）に部品を足したら、その根に `etoki-ui` を付ける。**
  ボタンと入力欄の土台はこの印の下にだけ当たる。

## 未保存のまま離れさせない（ADR 0021）

**自動保存もローカルの下書きも持たない。** 代わりに、失う直前に確認を出す。
**確認の裏で保存しない。**

- **キャンバスが外れる導線は `web/src/app/useBoardNavigation.ts` に集め、通す前に
  `confirmDiscard` を通す。** 足したら `useBoardNavigation.test.ts` に、断ったときと
  割り込まれたときも足す。例外は削除だけ（`DeleteConfirm` が代わりに見せる、
  ADR 0042）。
- **確認とキャンバスを外すことのあいだに `await` を置かない。** 待つあいだの
  描き足しを確認なしで捨てる。取得が要るなら「取ってから訊く」。
- **失うものは未保存のシーンだけではない。** 手直しした下書き（#432）と作成の
  実行中（ADR 0051）も訊く。背景の書きかけは数えない（ADR 0093）。
- 未保存かどうかを決めるのは `useDirtyScene` だけ。受け取った側で判定し直さない。

## 描画に失敗したとき（ADR 0027）

- **`ErrorBoundary` はキャンバスの外側で、パネルやダイアログを 1 枚ずつ包む。
  外側の 1 枚にまとめない**（キャンバスごと外れ、未保存のブレストが消える）。
  **パネルを足したら包みも足す**（`web/e2e/errors.spec.ts`）。
- **境界の外で注釈の一覧に触るなら、壊れていても投げない形にする**
  （`railBadgesOf` / `markLabels`）。
- **例外の中身は画面に出さない。** `web/src/app/logger.ts` で console へ。

## 失敗の見せ方（ADR 0034）

- **分岐は `code` で行う。ステータスや文言で分けない。**
- **文言を持つのは `web/src/api/errorMessage.ts` だけ。** コンポーネントが持つのは
  操作の名前まで。場面によって言い換えるなら、上書きの表を同じモジュールに置く。
- **サーバーの `error` 本文は捨てずに畳む**（`ErrorNotice`）。知らない code の
  ときだけ前に出す。

## 画面全体に出す失敗は通知で（ADR 0058）

**通知は「過ぎ去ってよい失敗」の器。残して読ませる状態は通知にしない。**

| 出す先                             | もの                                                                   |
| ---------------------------------- | ---------------------------------------------------------------------- |
| 通知（`useNotify()`）              | 取得・保存（409 以外）・改名や削除などの操作の失敗                     |
| 帯のまま（`.conflict`）            | 保存の衝突（ADR 0020）。失敗ではなく状態                               |
| 注釈の詳細（`ErrorNotice`）        | 解釈・作成の失敗と部分失敗。どの注釈で起きたかが情報の一部（ADR 0009） |
| フォームの隣（`RepositoryPicker`） | 入力に対する応答                                                       |

- **成功を通知に重ねない。** 状態の表示（「未保存」の消灯、作成結果）で示す。
- **「再試行」は押し直して解けるものにだけ付ける**（409 と 413 には付けない）。
  付けるなら `key` も付け、直ったら `dismissKey` で下げる。**effect から出すものにも
  `key` を付ける**（StrictMode で 2 件並ぶ）。
- **ボードの画面からは `useBoardNotify` で出す。** 離れたときにまとめて下がる（#517）。
- **パネルの幅は `--side-panel-width` / `--side-panel-rail-width` で変える。** 通知の
  位置もここから引いていて、直に変えるとパネルに重なる（#216）。

## 設定していない機能の見せ方（ADR 0030）

- **押す前に、押させずに理由を出す。ボタンを黙って消さない**（中核思想 3）。文言は
  `web/src/app/capability.ts` で引き、新しく書かない。
- **`capabilities` が null のうちは止めない。**
- **プロセスの設定（`capabilities`）とボードの権限（`projectAccess`、ADR 0017）を
  混ぜない。**
- **GitHub が未設定でも「新しいボード」は止めない**（ADR 0090）。

## アクセシビリティ（ADR 0039）

押せない理由を本文として出す約束は `.claude/rules/async-ui.md`。ここは、それを
何が確かめるか。

- **押せないボタンを足したら、`web/e2e/a11y.spec.ts` にも足す。** 一時的に押せない
  だけでも理由を本文で出し、消えることまで見る。**開かないと DOM に出ない領域**は
  開いた状態を、**拡張点に足した部品**は `web/e2e/helpers/a11y.ts` の包含を足す。
  足さないと検査に入らない。
- **何と何が排他かと、その文言は `web/src/board/exclusion.ts` の表が正本**
  （ADR 0060）。条件を組み直さない。`blockingReasons` には混ぜない。
- **理由の要素の `id` は注釈ごとに分ける。** 詳細は開いた注釈の数だけ描いたまま
  隠すので、同じ `id` が並ぶ。
- **見えている文字は名前に含める**（WCAG 2.5.3、#311）。中身の一部だけを
  `aria-label` / `aria-labelledby` で名前にしない。
- **`eslint-disable`（jsx-a11y）には、外すほうが a11y の悪くなる理由をその行に書く。**
- **文字色を薄くするときは、ライトとダークの両方で 4.5:1 を切らせない。**

## 関心をフックに切り出すとき（#146）

- **フックが返す束は `useMemo` で同一性を保ち、依存配列には束ではなく中の安定した
  値を置く**（`const { schedule } = useSceneSize(api)`）。崩すと Excalidraw の
  `onChange` で `Maximum update depth exceeded` になるが、`tsc` も eslint も通る。
  **単体テストで同一性を見る**（手本は `useCanvasAnnotations.test.ts`、#380）。
- **切り出すと、効いていなかった lint が効き始める。** 導ける値を effect で作って
  いるなら直し、規則の対象外なら理由をその行に書いて外す。

## 報告にブラウザの実行結果を添える

**UI に触れる修正をしたら、`make test-e2e` を実行し、ブラウザの実行結果の
スクリーンショットを報告に添える。** テストが緑であることと、画面が意図どおりで
あることは別の話。

- 画像は `web/e2e/screenshots.spec.ts` が `web/e2e-output/screenshots/` に書き出す。
- 添えるのは変更が現れている画面だけ。新しい画面や状態を足したなら
  `screenshots.spec.ts` に撮影を 1 つ足す。
- 意図と違う表示になっていたら、それも隠さず添える。落ちたテストの
  スクリーンショットは `web/e2e-output/results/` にある。

## 単体テストの実行

```sh
cd web && bunx vitest run src/excalidraw/annotation.test.ts
cd web && bunx vitest run -t "customData"
cd web && bunx playwright test e2e/interpretation.spec.ts
cd web && bunx playwright test -g "解釈するまで"
# 通しの E2E: 先に make build build-fakeupstream
cd web && bunx playwright test -c playwright.stack.config.ts e2e-stack/save.spec.ts
```

`make` を通らないので **devShell の中で実行する。** **`cd web` も省かない。**
ルートで叩くとルートに `node_modules/` ができ、道具ごとに拾われ方が変わる。
**整形は `make fmt`**（`web/package.json` に prettier は無い）。
