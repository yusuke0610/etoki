---
name: sync-prs
description: main が進んだあと、開いている PR のうち取り込みが要るものだけを選び、main（積んだ上の段は下の段の最後の head → main の順）をマージで取り込み、衝突を解き、検査を通してから push する。rebase と force push はしない。「衝突を解消して」「main の変更が各 PR に影響しないか見て」と言われたとき、/land で PR が main に入ったあとに使う。
---

# main への追従

## 1. 取り込みが要る PR だけを選ぶ

```sh
.claude/skills/pr-watch/status.sh   # mergeable と base
git worktree list                   # 別の worktree で開いている枝
```

**遅れているだけなら取り込まない。** 取り込むのは次のどれかだけ。

- 衝突している（`dirty`）
- 積んだ下の段が main に入った（`/land` から渡される）
- main に入ったものを、その PR が使う必要がある

main の修正を CI に拾わせたいだけなら、`/land` の「CI を回し直す」で済む。

**文字の衝突が無くても、main で消えた関数を PR が呼んでいることがある。** これは
マージの前の CI の回し直しが、マージ結果をコンパイルして見つける。

## 2. 取り込む

**rebase と force push はしない。** 他所の手元が追いつけなくなる。別の worktree や
ほかのセッションが作業中の枝は、先にユーザーに訊く。

```sh
git fetch origin main <枝> &&
  git worktree add ../etoki-sync-<番号> <枝> &&
  cd ../etoki-sync-<番号> &&
  git merge --ff-only origin/<枝> &&
  test "$(git rev-parse HEAD)" = "$(git rev-parse origin/<枝>)" &&   # 未 push のコミットが無いか
  git merge origin/main
```

**`&&` でつなぎ、途中で落ちたら止めて訊く。** 続けると、元の作業ツリーや PR と
違うコードに取り込む。

### 積んだ上の段

**下の段の最後の head → main の順に取り込む。** main を直に取り込むと、squash
された下の段の変更が両側にあって衝突する。上の `git merge origin/main` の代わりに:

```sh
git fetch origin refs/pull/<下の段の番号>/head && git merge <下の段の最後の head>
# 衝突したら、解いて git merge --continue してから下へ
if git diff --quiet <下の段の最後の head> origin/main; then
  git merge -s ours origin/main
else
  git merge origin/main
fi
```

`-s ours` は、main が下の段を squash しただけのとき。ふつうに取り込むと、上の段が
下の段の変更を戻した箇所が、衝突なしで元に返る。**一致しなかったときは、その戻しが
起きていないかを差分で読む。** push したあと、base が下の段の枝のままなら main に移す
（`gh api -X PATCH … -f base=main`）。

### 衝突を解く

両方が行を足しただけなら両方残す（表、`docs/adr/README.md`）。ADR の番号が
重なったら、この PR の側を進める。

## 3. 検査して push する

```sh
nix develop --command make setup codegen
nix develop --command make lint test   # UI かハンドラに main の変更が入ったら test-e2e も
git status --short                     # 動いた生成物と直しは、名前を挙げて別のコミットにする
git push origin <枝> && cd <元の作業ツリー> && git worktree remove ../etoki-sync-<番号>
```

push が断られたら、ほかのセッションが先に push している。止めて訊く。

## 4. `/pr-watch` に渡す

head が進んだので、full review の決着を取り直す（軽い PR には要らない）。

- 両方の行を残しただけ → まとめを書き直す
- どちらかの変更を書き換えた → 依頼し直す
