---
name: pr-watch
description: 開いている PR を見回り、full review の枠をどの PR に使うかを決め、依頼し、返信を待って「full review の指摘が決着したか」を判定する。「PR を見回って」「full review を回して」「指摘がなくなるまで回して」と言われたとき、/loop で PR を見回るとき、PR を作ったセッションから見回りを渡されたときに使う。1 本の PR の指摘に答えるのは /pr-review、マージは /land。
---

# PR の見回り

full review を依頼し、終わったら `/pr-review` に渡し、決着したら `/land` に渡す。
**どの PR に full review が要るか（変更の重さ）と、決着の条件の正本は
`CONTRIBUTING.md`「マージ」。** 軽い PR と Dependabot の PR には依頼しない。

## 状態を見る

```sh
.claude/skills/pr-watch/status.sh          # 開いている PR すべて
.claude/skills/pr-watch/status.sh 394 375  # 番号で絞る
```

| 列          | 中身                                                            |
| ----------- | --------------------------------------------------------------- |
| `fr`        | 最後の full review の状態（下）                                 |
| `threads`   | CodeRabbit の未解決スレッドの数。`?` は取れなかった             |
| `mergeable` | `dirty` は衝突                                                  |
| `ci`        | GitHub Actions だけを見る。`未起動` は衝突を疑う（下）          |
| `=>`        | **`full review 決着` が出たものだけが、full review を満たす。** |

## full review の読み方

- **`返信待ち` / `走行中`** — 終わっていない。**0 件と読まない。** 走っている最中を
  0 件と読んでマージし、あとから指摘が付いた（#256）。
- **`枠切れ`** — その依頼では走らない。空いたら依頼し直す。
- **`決着待ち`** — 走り終えた。**指摘が 0 件でもこう出る。** `/pr-review` で中身を
  読み、まとめを書く。括弧の `読んだ` が依頼したときの head と違えば、その full
  review は古い。依頼し直す。
- **`決着済み`** — いまの head を名指ししたまとめがある。**まとめの中身が本当かは
  `status.sh` には分からない。** 直し以外を積んだのにまとめで済ませない。

`@coderabbitai review`（増分）は依頼せず、要約の「Trigger review」も押さない。
full review の代わりにならず、`読んだ` が増分の読んだ head に変わる。

## 依頼する

**枠は org 全体で 1 時間に 1 本。** 走り終えるまで 6〜10 分かかる。マージ順
（`/land` の「表を出す」）の先頭から使う。

依頼してから直すことにならないよう、先に揃える: CI が緑、衝突が無い（あれば
`/sync-prs`）、未解決のスレッドが 0、直すものは push 済み。

```sh
gh api -X POST "repos/yusuke0610/etoki/issues/<番号>/comments" -f body='@coderabbitai full review'
```

終わるまでは `status.sh <番号>` を 1 分ほどの間隔で見る。`/loop` で回すなら、枠を
待つあいだは空く時刻、全部ユーザー待ちなら 30 分おきにする。

## 受け取り口

**枠を取り合うので、見回りは 1 つのセッションにまとめる。** PR を作った
セッションは、番号・積んでいる下の段・衝突しうる PR・ユーザー待ちの判断を渡す。
`/sync-prs` で「依頼し直す」とされた PR は、`決着済み` と出ても依頼し直す。

## CI が走らない

push しても CI が走らないなら、衝突を疑う。衝突していると `pull_request` の
ワークフローは起動しない（#259）。`/sync-prs` に回す。
