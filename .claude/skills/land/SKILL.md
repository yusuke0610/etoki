---
name: land
description: 開いている PR がマージの条件を満たすかを判定し、マージ順と base の表を出し、ユーザーの確認を取ってから squash でマージし、main に入ったかと後続（積んだ上の段・bun install・CI の回し直し）まで見る。Dependabot の PR の判断も含む。「マージできるものはマージして」「マージしてよいか確かめて」「マージした」と言われたときに使う。
---

# マージ（着地）

条件の正本は `CONTRIBUTING.md`「マージ」。ここは判定と実行の順番。

「マージしてよいか確かめて」なら 2 まで。「マージした」と言われたら、4 の
「入ったか」と 5 を見る。

## 1. 条件を判定する

```sh
.claude/skills/pr-watch/status.sh
gh api --paginate "repos/yusuke0610/etoki/pulls/<番号>/files?per_page=100" \
  --jq '.[] | .filename, (.previous_filename // empty)'   # 重さはいちばん重いファイルで決める
```

- 重さに応じた review。ふつうと重いは `=> full review 決着`。軽いは CI だけ
- **重い PR は Claude がマージしない。** 条件を満たしたら表に載せて渡す
- base が `main`、衝突が無い、CI が緑
- 人が立てた未解決のスレッドが無い（`threads` は CodeRabbit のものだけ）
- **CI が、いまの main とのマージ結果で走っている。** main が進んでも CI は走り直さず、
  古い緑が残る。遅れていたら 5 の「CI を回し直す」

## 2. 表を出す

| 順  | PR  | 重さ   | base    | head    | 状態                 | 先に入れるもの            |
| --- | --- | ------ | ------- | ------- | -------------------- | ------------------------- |
| 1   | #A  | 軽い   | main    | `<sha>` | 条件を満たす         | -                         |
| 2   | #B  | ふつう | main    | `<sha>` | 条件を満たす         | #A（#A が足す関数を呼ぶ） |
| 3   | #E  | 重い   | main    | `<sha>` | ユーザーがマージする | -                         |
| -   | #C  | ふつう | #B の枝 | `<sha>` | まだマージしない     | #B（積み）                |

**止めている PR も載せる。** 外した PR が先にマージされ、main のテストがコンパイル
できなくなった（#373）。「先に入れるもの」には、積みと、片方が足す・消す名前を
もう片方が使う依存を書く。

## 3. 確認を取る

**表を見せて、ユーザーの確認を取ってからマージする。** 「マージして」と言われて
いても、どれをどの順で入れるかは表で確かめる。

## 4. マージする

**1 本ずつ squash で入れる。** 直前に `status.sh <番号>` を取り直し、head か条件が
表と違っていたら、確認からやり直す。

```sh
gh api -X PUT "repos/yusuke0610/etoki/pulls/<番号>/merge" -f merge_method=squash -f sha=<表の head の 40 桁>
gh api "repos/yusuke0610/etoki/pulls/<番号>" --jq '"\(.merged) \(.base.ref) \(.merge_commit_sha)"'
git fetch origin main && git branch -r --contains <merge_commit_sha>   # origin/main が出ること
```

- **「マージ済み」でも main に入ったとは限らない。** 積んだ PR は base の枝に入る
  （#218）。
- 必須の check を理由に断られたら、迂回せずユーザーに見せる（ADR 0133）。
- マージしたら `status.sh` を取り直し、指摘が増えていたら知らせる。
- 次の PR は、いまの main で CI を回し直してから判定する。

## 5. 後続を片付ける

- **積んだ上の段**は `/sync-prs` に渡す。入れた PR の番号と最後の head を添える。
  枝が消えると上の段の base は main に変わり、積みだったことが見えなくなる。
- **`web/bun.lock` が動いたら**、手元で `make setup` が要るとユーザーに知らせる。

### CI を回し直す

**re-run ではなく close → reopen する。** CI はマージ結果で走り、re-run は古い
マージ結果のまま走る。head は変わらないので、full review の決着は残る。

1. `merge_commit_sha` の親が、いまの main かを見る（GitHub は遅れて作り直す）。

   ```sh
   gh api "repos/yusuke0610/etoki/pulls/<番号>" --jq .merge_commit_sha
   gh api "repos/yusuke0610/etoki/commits/<上の SHA>" --jq '.parents[].sha'   # $(…) で埋めると許可を訊かれる
   ```

2. close と reopen を 1 つのコマンドで続ける。別々に打つと、2 つめの許可が下りない
   ときに閉じたまま残る。**`open` と出たことを必ず確かめる。** 閉じたまま残ると、
   一覧に出ない。

   ```sh
   gh api -X PATCH "repos/yusuke0610/etoki/pulls/<番号>" -f state=closed --jq .state &&
     gh api -X PATCH "repos/yusuke0610/etoki/pulls/<番号>" -f state=open --jq .state
   ```

3. reopen より後に始まった check-run が全部終わるまで待つ。それまでは古い緑が見える。

## Dependabot の PR

人が出した web の依存だけの PR も同じ。full review は依頼せず（飛ばされる）、CI と
変更履歴で判断する。main が進んでいたら、Update branch で取り込む（#424）。

| 中身                                     | 見るもの                                                              |
| ---------------------------------------- | --------------------------------------------------------------------- |
| 生成器（`openapi-typescript`）が上がった | codegen drift で落ちる。その枝で `make codegen` を回して push         |
| Go の更新                                | devShell の Go より新しい版を要求するなら、nixpkgs を上げるまで止める |
| major の更新                             | 破壊的変更と、etoki が使っている API                                  |
| `@playwright/test`                       | 出てこないはず。設定の漏れ（`.claude/rules/web-toolchain.md`）        |
