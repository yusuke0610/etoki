# web/ の規約

フロントエンドを触るときの約束。パスはリポジトリルートからで書く。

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

片方だけ変えると壊れるもの。理由の本文は、注釈の判定規則とメタデータの形が
ルートの `CLAUDE.md`、それ以外が `internal/` の `CLAUDE.md` 群にある。ここに
置くのは、フロントの実装で守ることだけ。

- **注釈の判定規則とメタデータの形は Go 側と同じにする**
  （`web/src/excalidraw/annotation.ts`）。JavaScript に固有の点として、**配列を
  除く**（`typeof === "object"` になる）。**メタデータをフロントだけが読める形で
  持たない。** 種別がサーバーから見えず、プロンプトにも `content_hash` にも載らない。
  - **粒度と種別は別の口で差し替える**（`markAsAnnotation` と
    `setAnnotationKind`）。`markAsAnnotation` は粒度以外のメタデータを残す。
    丸ごと置き換えると粒度を選び直しただけで種別が黙って消える。
  - **「指定なし」はキーごと落とす**（`setAnnotationKind`）。空文字は
    `DiagramKind` に無い値で、契約と形が食い違う。
  - **書き換えたら `version` を上げ、`versionNonce` を振り直す**（#144）。
    振り直さないと「元に戻す」に積まれない。
  - **名前は `AnnotationMeta` に入れず、frame の `name` に書く**
    （`setAnnotationName`、ADR 0079）。`name` は解釈の入力だが `content_hash` には
    入らない（#303）。**名前が変わらなければ書かない。** 書くと未保存になり、
    「元に戻す」にも積まれる。
  - **名前欄は確定したときだけ書く**（Enter か、欄を離れたとき。**変換中の Enter
    では書かない**、`isComposing`）。**「絵解く」は押しても焦点を奪わない**
    （`DetailBand`）。離れた瞬間に案内が出て帯がずれ、押したボタンが逃げる。
    書きかけは押した処理の中で確定してから読む。
- **「未保存」判定（`web/src/excalidraw/dirty.ts`）は `content_hash` と揃えない**
  （理由は `internal/domain/CLAUDE.md`）。**署名に入れる基準は「保存が書くか
  どうか」。** 背景色（`viewBackgroundColor`）は入れ、スクロール位置・選択・
  テーマは入れない（ADR 0045）。**入口ごとに渡す**（`useCanvasAnnotations` の
  `handleChange` / `updateElements` と `useSceneSave` の `save`）。**署名は区切り
  文字で連結せず、JSON の構造で分ける**（取り込んだ値が `|` や `:` を含みうる、
  #119）。**画像は `fileId` も入れる。**
- **保存は「何の上に描いたか」を持ち回る（ADR 0020）。** `BoardDetail.updatedAt`
  を基準として保持し、保存時に `baseUpdatedAt` として送る。**応答で返る版を次の
  基準に差し替える。** 忘れると 2 回目の保存が必ず 409 になる。**改名と作成先の
  表示名の取り直しの応答の版は、基準にしない**（`replaceBoard` が手元の版を
  持ち越す、ADR 0092）。読み込んでいない相手の保存を黙って上書きする。409 は
  状態なので、**編集を捨てて読み直さない。** 版と画像の持ち回りは
  `web/src/board/useSceneSave.test.ts` が押さえる（#379）。
- **貼った画像はシーンと分けて送る（ADR 0074）。** 保存が送るのは画像を抜いた
  シーン（`savedSceneJSON`）と、**サーバーがまだ持っていない画像だけ**
  （`filesToSave`）。持っている画像は、開いたときの `board.files` のキーと
  保存の応答の `fileIds` で知る。**手元で導かない。** 書けなかった回では把握を
  動かさない。
  - **添える画像は何回かのリクエストに分ける**（`saveBatches`、ADR 0120）。
    版と持っている画像は回ごとの応答で進める。**保存済みにする（`markSaved`）のは
    全部の回が通ってから。** 途中で止まり、書けた回が 1 回でもあれば引いた解釈を
    比べずに全部捨てる（`onSaved`、ADR 0123）。`SAVE_BATCH_CHARS` は目安で、
    上限ではない。
  - **画像を運ぶのは開く口（`boardsApi.get`）だけ。** キャンバスを作り直す導線
    （作成先の選択から戻る）では開く口で取り直す。持ち越すと、開いてから貼って
    保存した画像が欠ける。
  - **書き出しは画像込みのまま**（`sceneJSON`、ADR 0045）。
- **シーンと画像の大きさの上限はサーバーだけが持つ（ADR 0038 / 0074）。** フロントに
  同じ判定を置かない。413 が返ったら文言で案内し、**キャンバスの内容は捨てない。**
- **下の帯に出しているのは、いまのボードの大きさ**（`web/src/excalidraw/size.ts`、
  画像込み、ADR 0074）。**上限との比は出さない。** 比も「大きいときだけ出す」も、
  上限をフロントが知ることになる。
  - **保存できるかの判定結果（真偽値）は `board.sceneOverLimit` で届く**
    （ADR 0048）。`useSceneSave` はそれを初期値にし、**保存が成功したら手元だけで
    倒す。** 成功は上限を満たした証拠なので、数値を知らずに追随できる。読み直し
    では倒さない。
- **作成先の固定（`targetLocked`）は、作成の応答が届いたら手元でも立てる**
  （`useBoardNavigation` の `lockTarget`、ADR 0014、#514）。作成の口が 201 を返すのは
  run を記録したときだけなので、判定を持たずに追随できる。失敗の応答では立てない。
  **開く口で取り直さない**（画像を全部運ぶ）。
- **解釈の前に保存を挟む**（ADR 0018 / 0077）。未保存なら、右上の「絵解き」も
  詳細の「絵解く」も保存してから進み、**保存できなかったら進まない**
  （`save` は書けたときだけ true）。**UI 側だけが守っている約束**で、理由は
  `internal/usecase/CLAUDE.md`。
  - **未保存のときだけ保存する。** 保存は入力が変わった絵の引いた解釈と比べられ
    ないものを捨てる（`web/src/board/annotations/CLAUDE.md`）。未保存のときに
    押すと変えた絵のものが消えることは、詳細の本文で言う。
  - **保存だけの口は、未保存のあいだ「未保存」の隣の「保存」と `⌘/Ctrl+S`**
    （ADR 0089）。**幅でも入力の種類でも出し分けない**（ADR 0075）。「保存」は
    ふつうの格。**ショートカットは見える文にしない**（`aria-keyshortcuts`）。
    「保存」と「絵解き」は同じ式（`canSave`）で止まり、押せない理由も 1 つ。
  - **読むのは保存が届いてから。保存と一覧の取り直しを待つあいだに変わったら、
    保存し直してから開く・読む**（ADR 0077）。確かめ直すのは最後の待ちのあと。
    **開く先も読むかどうかも、取り直した保存済みの一覧で決める。キャンバスでは
    決めない**（フレームが画面に無くても一覧に在れば、1 件ならその詳細を開き、
    テキストだけで読む、ADR 0018）。**保存で消えた注釈は読まない**（`listed`）。
    一覧は保存が要らなかったときも取り直し、その戻り値で決める。**取り直せ
    なかったら開かない・読まない。** 履歴に控える粒度は読む時点のキャンバスの値を
    渡す（`InterpretOptions`）。
  - **この順番は `web/src/board/useEkidoki.test.ts` が押さえる**（#378）。待ちを
    足したら、そのあいだに変わる場合を「絵解き」と「絵解く」の両方に足す。
- **入力の検証をフロントに重ねない**（`.claude/rules/validation-boundaries.md`）。

## キャンバスへの書き込み

- **注釈にした frame を見分けさせるのは、キャンバスに重ねるだけで要素は変えない**
  （ADR 0036）。frame の `name` は解釈の入力。
- **etoki がキャンバスに加える変更は、人の操作として履歴に積む**（#144）。
  `updateElements` が `captureUpdate: IMMEDIATELY` を渡す（既定の `EVENTUALLY` だと
  戻すと直前に描いたものが消える）。**取り込みも積む。** 選択だけを変える
  `updateScene` は既定のまま。
- **etoki が置く図形は、詰め替える前に `withCleanStyle` を通す**
  （`roughness: 0` と書体 Nunito、`web/src/excalidraw/drawingStyle.ts`、ADR 0095）。
  人が描くものの既定は `BoardPage` の `initialData` で渡し、シーンには載らない。
  **詰め替えたあとに書体を差し替えない**（字の箱は詰め替えのときに測られる）。
  **文字を持つものを置く口を足すなら、詰め替える前に書体の読み込みを待つ**
  （待つ処理は ADR 0137 で外した。ひな形は一覧で組むので待てない、#416）。
- **戻したあとも「未保存」が残ることがある**（Excalidraw が version を上げて
  書き戻す）。保存させる向きの食い違いなので、署名の側で吸収しない。
- **`<Excalidraw>` に渡すものは、中身が変わったときだけ作り直す**（ADR 0065）。
  子要素（`MainMenu` / `Footer`）と `renderTopRightUI` も対象で、作り直すと
  **描き直しの輪が閉じずに更新の上限で落ちる**（E2E がほぼ全部落ちる）。子要素は
  1 つにまとめて `useMemo` で持つ（`canvasChildren`）。**依存にはプリミティブを
  入れる。**

## ボタン

- **ボタンの格はクラスで決める**（#203）。`primary`（主となる操作）/ `quiet`
  （控えめ）/ `danger`（取り消せない操作）、**何も付けなければふつう。**
  `web/e2e/buttonTiers.spec.ts` が固定している。**主となる操作は 1 つの面に 1 つ。**
  「GitHub に作成する」は取り消せないが主で、**赤は「消す」操作だけに使う。**
- **ボタンと入力欄の土台は etoki の部品にだけ当てる**（印は `etoki-ui`）。素の
  `button` に当てるとライブラリの UI まで変わる。**拡張点（右上の島・下の帯）に
  部品を足したら、その根にも印を付ける。**

## 未保存のまま離れさせない（ADR 0021）

**自動保存もローカルの下書きも持たない。** 代わりに、失う直前に確認を出す。

- `dirty` のあいだ、作成の実行中、手直しした下書きがあるあいだだけ
  `beforeunload` を登録する（`useConfirmLeave`、**渡すのは `BoardPage`**）。
  **作成中を外さない**（ADR 0051）。作成を押す時点ではふつう保存済みなので、
  未保存だけを見ていると何も訊かれない。
- **手直しした下書きも訊く**（#432）。離れる前と、保存の前（**どの絵が変わったかを
  問わず**、ADR 0123）。判定は `draftEdited`（`interpretationDraft.ts`）1 つで、
  `DraftEditor` は手直ししたかだけを上げる（`useEditedDrafts` →
  `onDraftsEditedChange`）。`confirmDiscard` は失うものを言い分ける
  （`discardMessage`）。**保存の確認は保存の入口（`useSceneSave` の `save`）が
  訊く。** 呼ぶ側で包むと、包みを通らない口（通知の「再試行」）から確認なしに
  保存される。
- キャンバスが外れる導線は `web/src/app/useBoardNavigation.ts` にある（一覧へ
  戻る、作成先選択、ログアウト、ブラウザの戻る / 進む）。**通す前に
  `confirmDiscard` を通す。導線を足したらここにも足す。** 「作成先を変更」は
  `dirty` で止め、手直しした下書きのぶんだけ訊く。ボードからボードへ直接移る導線は
  無い（ADR 0064）。**届く順で変わる競合は `useBoardNavigation.test.ts` が
  押さえる。** 導線を足したら、断ったときと割り込まれたときも足す。
  - **戻る / 進むは、捨てないと言われたら見えている場所を積み直して URL を画面に
    合わせる**（ADR 0059）。`history.back()` では何手戻すか決められない。
- **何回かに分けて書く保存が途中で止まったら、保存済みの基準も捨てる**
  （ADR 0120）。全部の回が通る保存まで、どの状態でも未保存にする。
- **ボードの背景の書きかけは `dirty` に数えない**（ADR 0093）。背景はシーンの外。
  書きかけはダイアログを閉じても残し（`usePremise`）、ボードを離れたら捨てる。
- **ボードの削除だけは `confirmDiscard` を通さない**（ADR 0042）。`DeleteConfirm` が
  何が失われるかを見せる。**2 つ重ねないこと。**
- **`confirmDiscard` とキャンバスを外すことのあいだに `await` を置かない。**
  待つあいだの描き足しを確認なしで捨てる。切り替えは「取ってから訊く」、一覧へ戻る
  とログアウトは「訊いてから外して、通信はその後」。未保存かどうかを ref で持つのも
  同じ理由。
- **取り込みの確認は `useBoardTransfer` が出す**（ADR 0045）。**ファイルを読んで
  から訊く。作成済みの絵があれば、未保存でなくても訊く**（#508）。数えるのは訊く
  時点の保存済みの一覧の作成済みと変更あり。未保存の文とは 1 つの確認にまとめる。
- **確認の裏で保存しない。**
- 未保存かどうかを決めるのは `BoardPage` の `useDirtyScene`。`useBoardNavigation`
  は `onDirtyChange` で受け取るだけで、判定し直さない。

## 描画に失敗したとき（ADR 0027）

- **境界はキャンバスの外側に置く。** 右のパネルのタブの中身
  （`PanelTabContents.tsx`）、注釈の枠（`BoardCanvas.tsx`）、注釈の詳細、ボードの
  背景のダイアログを 1 枚ずつ `ErrorBoundary` で包み、`main.tsx` で `App` を包む。
  **外側の 1 枚にまとめない**（キャンバスごと外れ、未保存のブレストが消える）。
  `web/e2e/errors.spec.ts` が固定している。**パネルを足したら包みも足す。**
  **境界の外で注釈の一覧に触るなら、壊れていても投げない形にする**
  （`railBadgesOf` / `markLabels`）。
- **出口は巻き込んだ範囲で変える。** パネルは「再表示」、外側は「読み込み直す」で、
  **失われていることを先に言う。**
- **例外の中身は画面に出さない**（`logger.ts` で console へ）。イベントハンドラと
  Promise の reject は `logUncaught`（`main.tsx`）が console に残す。

## 失敗の見せ方（ADR 0034）

- **分岐は `code` で行う。ステータスや文言で分けない。** 文字列で照合すると Go の
  エラー文言が事実上の契約になる。
- **文言を持つのは `web/src/api/errorMessage.ts` だけ。** コンポーネントが持つのは
  操作の名前まで。`Record<ErrorCode, string>` なので文言の書き忘れは `tsc` が落とす。
  **場面によって言い換えるなら、上書きの表を同じモジュールに置き、
  `describeFailure` に渡す**（`PROJECT_LIST_MESSAGES`）。
- **サーバーの `error` 本文は既定で畳む**（`ErrorNotice` の `<details>`）。捨て
  ない。**知らない code のときだけ本文を前に出す。** 応答が返らなかったときの
  例外は `<details>` にも入れず console へ。
- `ApiError.code` は `ErrorCode` ではなく `string`（画面より新しいサーバーの code を
  型で締めない）。
- **契約の外から来た応答**（JSON でないか `code` を持たない）**は、413 だけを
  `request_too_large` に読み、ほかは `internal`**（`boards.ts` の `request`、
  ADR 0120）。保存の場面では `SAVE_MESSAGES` で「etoki の手前が断った」と言い、
  再試行を付けない。

## 画面全体に出す失敗は通知で（ADR 0058）

**通知は「過ぎ去ってよい失敗」の器。残して読ませる状態は通知にしない。**

| 出す先                             | もの                                                                                                                     |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 通知（`useNotify()`）              | ログイン状態・ボード一覧・ボードを開く・シーンが読めない・注釈の状態の取得・保存（409 以外）・改名や削除などの操作の失敗 |
| 帯のまま（`.conflict`）            | 保存の衝突（ADR 0020）。失敗ではなく状態                                                                                 |
| 注釈の詳細（`ErrorNotice`）        | 解釈・作成の失敗と部分失敗。どの注釈で起きたかが情報の一部（ADR 0009）                                                   |
| フォームの隣（`RepositoryPicker`） | 入力に対する応答                                                                                                         |

- **成功を通知に重ねない。** 保存の成功は「未保存」の消灯、作成の成功は作成結果の
  一覧で示している。
- **押し直して解けるものにだけ「再試行」を付ける**（409 と 413 には付けない）。
  付けるなら `key` も付け、直ったら `dismissKey` で下げる。
- **通知はフローの外（`position: fixed`）**、**右のパネルや畳んだ帯の上に出さない**
  （#216）。位置は `--side-panel-width` / `--side-panel-rail-width` から引くので、**パネルの
  幅はその変数で変える。**
  `web/e2e/notifications.spec.ts` が重なりを見ている。
- **ボードの画面から出す通知は、ボードを離れたら全部下げる**（#517）。
  `useBoardNotify` が印（`scope`）を付け、`BoardPage` が `dismissBoard` で下げる。
  **key で数え上げて下げない**（key の無い通知が残る）。
- **effect から出す通知には `key` を付ける**（StrictMode で 2 件並ぶ）。
- **Provider の外で `useNotify()` を呼ぶと投げる。** 黙って捨てる既定値は置かない。

## 設定していない機能の見せ方（ADR 0030）

- **押す前に見せる。** `GET /api/capabilities` を App が 1 度だけ引き、使えない
  機能は押させずに理由を出す。**ボタンを黙って消さない**（中核思想 3）。
- **文言を新しく書かない。** `web/src/app/capability.ts` が capability →
  `ErrorCode` を引き、文言は `ERROR_MESSAGES` から取る。
- **`capabilities` が null のうちは止めない**（`projectAccess` の `unknown` と同じ）。
- **プロセスの設定とボードの権限を混ぜない。** `capabilities` は etoki の設定、
  `projectAccess` はこのボードの Project に書けるか（ADR 0017）。
- **解釈できない理由は注釈の詳細の帯に出し**、押せないボタンから
  `aria-describedby` で指す（#201）。
- **GitHub が未設定でも「新しいボード」は止めない**（ADR 0090）。作成先を選ばずに
  作り、未選択のボードもキャンバスをそのまま開く。**どちらに倒すかは `App` の
  `choosesTarget` 1 つで決める。** `capabilities` が null のうちは選ぶ側に倒す。

## アクセシビリティ（ADR 0039）

**守るものは 2 つに分かれている。混ぜない。** 押せない理由を本文として出す約束
そのものは `.claude/rules/async-ui.md`。ここは、それを何が確かめるか。

- **判断の規約は `web/e2e/a11y.spec.ts` が見る。** 押せないボタン 1 つずつに手で
  書いてある。**押せないボタンを足したら、そこにも足す。**
- **一時的に押せないだけでも理由は本文で出す**（`title` に残りやすい）。**何と何が
  排他かと文言は `web/src/board/exclusion.ts` の表が正本**（ADR 0060）。**条件を
  組み直さない。** **`blockingReasons` には混ぜない**（下書きだけを見る純関数）。
- **一時的な理由は、消えることまで spec で見る**（道具は `web/e2e/CLAUDE.md`）。
- **理由の要素の `id` は、注釈ごとに出るものなら注釈ごとに分ける。** 詳細は開いた
  注釈の数だけ描いたまま隠すので、同じ `id` が 2 つ並ぶ。
- **形の規約は `eslint-plugin-jsx-a11y`（strict）が見る。** **`eslint-disable` を
  足すなら、外すほうが a11y の悪くなる理由をその行に書く。**
- **描かないと分からないもの（色のコントラスト、`aria-describedby` の指す先）は
  axe が見る**（同じ spec）。`.excalidraw` は除き、etoki が手を入れた部品は包含し
  直している（`web/e2e/helpers/a11y.ts`）。**部品を拡張点に足したら、そこにも
  足す。** **開かないと DOM に出ない領域（ダイアログ・畳んだ詳細・確認など）は、
  開いた状態を 1 つずつ足す。**
- **見えている文字は名前に含める**（WCAG 2.5.3、#311）。**中身の一部だけを
  `aria-label` / `aria-labelledby` で名前にしない。** 名前を短く保ちたいカードは、
  状態や要約をボタンの外に置き、`::after` で押せる範囲を保つ（`BoardCard` /
  `AnnotationPanel`）。読み上げにだけ要る語は visually-hidden で足す。
- **文字色を薄くするときは AA の 4.5:1 を、ライトとダークの両方で切らせない。**
  いまの色と比を書き写さない（色は `tokens.css`、比は axe）。

## 関心をフックに切り出すとき（#146）

- **フックが返す束は `useMemo` で同一性を保つ。** 作り直すと `handleChange` が
  差し替わり続け、**Excalidraw の `onChange` で `Maximum update depth exceeded`
  になる**（`tsc` も eslint も通る）。`useCanvasAnnotations.test.ts` が 2 つを見る
  （#380）: `handleChange` と `updateElements` は state が変わっても同じ関数、束は
  入力が変わらない描き直しで同じもの。**フックを切り出したら、その単体テストでも
  同じ 2 つを見る。**
- **依存配列には束ではなく、束の中の安定した値を置く**
  （`const { schedule } = useSceneSize(api)`）。
- **切り出すと、それまで効いていなかった lint が効き始める。** 出たものは 1 件ずつ
  判断する。導ける値を effect で作っているなら直し、規則の対象外なら**理由をその
  行に書いて外す。外す形に逃げて表示を遅らせない。**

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
