# internal/ の規約

バックエンド側を触るときの約束。

## 3 状態判定のデータフロー

これが etoki の中心。複数ファイルにまたがるので全体像を把握しておく。

```text
boards.scene （SQLite に保存された Excalidraw シーン JSON）
   ↓ domain.ParseScene
Scene.Annotations()           … customData.etoki を持つ frame 要素
   ↓ Scene.AnnotationHash(a)    … 子のテキスト（frameId と containerId の両方を辿る）
   ↓                              と、人がつないだ矢印のつながり（結び先の要素 ID）
   ↓ domain.ComputeContentHash  … 正規化して SHA-256（粒度と図の種別も入力）
現在のハッシュ
   ↕ 比較（domain.DecideState）
sync_runs の最新 run の content_hash
   ↓
uncreated / created / changed
```

判定は**保存済みシーンが基準**。UI は未保存の変更があることを表示する。

複数のパッケージにまたがる約束はここか、対象を `paths` で名指しした rules に、
1 つのパッケージで閉じるものはそのディレクトリに置く。

| 場所                                | 中身                                                    |
| ----------------------------------- | ------------------------------------------------------- |
| `internal/domain/CLAUDE.md`         | `content_hash` の入力、解釈の結果の検査（epic / issue） |
| `internal/usecase/CLAUDE.md`        | 一覧の件数、解釈の入力、LLM の上限、作成先              |
| `internal/httpapi/CLAUDE.md`        | Gin ハンドラ、境界の DTO とエラー、Origin 検証          |
| `internal/adapter/github/CLAUDE.md` | GitHub アダプタのページングなど、API を叩く側の縁       |
| `.claude/rules/run-records.md`      | 実行の記録（`sync_runs` / `sync_items`）                |
| `.claude/rules/llm-calls.md`        | LLM の呼び出しの失敗と、解釈の結果の制約                |

## シーンと画像の保存

- **シーンの保存は版を照合する（ADR 0020）。** `baseUpdatedAt` がいまの
  `updated_at` と違えば 409。**照合は `UPDATE` と同じ 1 文に置く**（読んでから
  比べると、隙間に入った保存を上書きする）。**書けた保存では版を必ず進める**
  （時計が動かなければ基準の 1ns 後）。版の食い違い（`port.ErrConflict`）と
  触れないボード（`port.ErrNotFound`）を混ぜない。
- **版（`updated_at`）を進めるのはシーンの保存だけ**（ADR 0092）。`UpdateName` /
  `UpdateTarget` / `UpdateTargetDisplay` は進めない。進めると別のタブの次の保存が
  理由なく 409 になる。**口に更新時刻の引数を戻さない。**
- **貼った画像はシーンとは別に持つ（ADR 0074）。** シーンには要素の `fileId`
  だけが残り、実体は `board_files`。**画像を読むのはボードを開く口
  （`FindWithFiles` / `BoardService.Open`）だけで、シーンと同じトランザクション
  で読む。**
  - **保存はシーンと画像を 1 つのトランザクションで書く**（`UpdateScene`）。
    照合はシーンの UPDATE 1 文のままで、負けた保存は画像にも触れない。**画像を
    書く口を別に作らない。**
  - **参照から外れた画像は保存で消す**（規則はルートの `CLAUDE.md`）。送ってきた
    のに参照されていない画像は 400、参照しているのにどこにも無い画像は弾かない。
    画面は 1 回の保存を何回かに分けて送る（ADR 0120）ので、**それを弾くように
    変えない**（`TestSaveScene_FillsFilesAcrossSaves`）。
  - **何を持っているかはサーバーが返す**（応答の `fileIds`）。
- **シーンと画像にはバイト数の上限がある（ADR 0038 / 0074）。** 縮小も切り捨ても
  せずに 413。シーンは `usecase.MaxSceneBytes`、画像は保存後に残る合計を
  `usecase.MaxBoardFileBytes` で見る。**上限を持つのはこの 2 つだけ。** ハンドラの
  `maxSceneBody` / `maxSaveBody` は読み込みの歯止めで、当たっても同じ 413 に写す。
  - **`BoardDetail.sceneOverLimit` は真偽値だけを返す**（ADR 0048）。上限の数値は
    境界に出さない。413 と同じ `SceneExceedsLimit` / `FilesExceedLimit` を呼ぶ。

## GitHub へのリンク

- **URL は組み立てず、GitHub が返した `ProjectV2.url` を運ぶ**（ADR 0025）。owner が
  user か org かを etoki は知らない。**番号から組み立てない。** 空文字は「知らない」で、
  フロントがリポジトリの Projects へ落とす。**item ごとのリンクはこの URL に
  `sync_items.item_database_id` をクエリで添えるだけ**（ADR 0057）。作成時にしか
  取れないので詰め替えで写し忘れない。畳み込みではこの列だけ `MAX` を採る。

## ボードの権限（ADR 0017 / 0107 / 0124）

**ボードは所有者で絞らない**（ADR 0124）。残る権限は「その Project に書けるか」
だけで、決めるのは GitHub。

- **GitHub 側の権限を etoki の DB に複製しない。** 効いている判定の手前に、ずれる
  判定を置くだけになる。
- **`projectAccess`（`GET /api/boards/{id}/access`）は表示用。判定に使わない。**
  確かめられなかったら `unknown`（中核思想 3）。
- **利用者で分けるものを足さない**（ADR 0124）。広げるなら ADR 0108 から見直す。
- **判定の入口は `usecase.boardGuard.access` に 1 本化してある。** ボードに触る
  ユースケースが `boards.Find` を直に呼ばない（`internal/usecase/access_test.go`）。
  `sync_runs` を二重に引き当てない。
- **login を持つのは最後にその login でログインした 1 人だけ**（ADR 0053）。
  `UpsertUser` が同じ login（大文字小文字を無視）を他の行から外し、一意索引でも
  守る。外すのは止めない（改名で空いた login を取った人が弾かれる）。**行は消さない。**
- **ボードの削除は run があっても拒まない**（ADR 0042）。代わりに**失われるものを
  先に返す口を分けてある**（`BoardService.Deletion`）。件数は `ListItemsByBoard` の
  畳み込みから採り、**届いたか分からない書き込みは別に数える**
  （`unconfirmedWriteCount`）。**削除はボード単位のロックの中で行う**（作成の途中で
  消すと記録の無い draft issue が残る）。消える範囲は Go に書かず、スキーマの
  `ON DELETE CASCADE` が決める。
- **ボードの作成には作成先が要る**（ADR 0014 / 0017）。候補は
  `minPermissionLevel: WRITE` で絞ってあり、PAT の権限で決まる（ADR 0106）。
  **例外は GitHub を組み立てていない構成だけ**（ADR 0090）。判定は
  `BoardService.Create` に置き、`etoki.New` が `usecase.WithoutRequiredTarget` を
  渡すかで倒す。**ハンドラや画面で判定し直さない。** 作成時に GitHub へ問い合わせて
  確かめはしない。
