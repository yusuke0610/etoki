# web/src/board/target/ の規約

作成先と、GitHub へ辿るリンクの約束。

上の階層の `web/CLAUDE.md` と `web/src/board/CLAUDE.md` も一緒に読み込まれる。
そこにある約束はここに書かない。パスはリポジトリルートからで書く。

## GitHub へ辿るリンク（ADR 0025 / 0057）

- **URL を組み立てない**（理由は `internal/CLAUDE.md`）。規則は
  `web/src/board/target/projectLink.ts` の純関数 1 つに閉じてある。**番号から
  `/orgs/{owner}/projects/{n}` を組まないこと。** 保存された URL が無いときは
  リポジトリの Projects へ落とす。
- **一覧止まりであることを隠さない。** Project 本体に着地しないときは文言を
  変える。Project へ飛ぶと言って一覧に着地させると、リンクの約束が崩れる。
- **item ごとのリンクは、保存された Project の URL にクエリを足すだけ**
  （`projectItemLink`、ADR 0057）。土台が一覧止まり（`exact: false`）なら
  出さない。識別子が `0` や安全な整数でない行も出さない。**注記は足さない。**
- **リストごとの 1 本も残す。** Project 全体を見にいくのは別の用事。行ごとの
  リンクは同じ文言が並ぶので、アクセシブルな名前にタイトルを含める。
