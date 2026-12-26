#!/usr/bin/env bash
# PR に付いた CodeRabbit の指摘のうち、まだ決着していないものだけを出す。
#
# comments API から全文を取ると 1 PR で 6 万文字に達するが、その大半は
# 「対応を確認しました」の返信と <details> に畳まれた Analysis chain で、
# 「直す」「理由を返す」を決めるのには使わない（#125）。
#
# 使い方: .claude/skills/pr-review/findings.sh <PR 番号>
set -euo pipefail

pr="${1:?PR 番号を渡す}"
# 読むリポジトリは決め打ちにする（/pr-watch の status.sh と同じ）。gh の既定（GH_REPO や
# 手元の checkout）から引くと、fork の同じ番号の PR を読み、etoki に指摘が残っていても
# 「未解決スレッド 0 件」と出す。
nwo="yusuke0610/etoki"

# レビューが来たかどうかを先に出す。指摘 0 件は「指摘が無い」ではなく
# 「まだ来ていない」でもありうるので、両者を区別できる材料を残す。
# author.login は bot アカウントの状態次第で null になりうるので、test() に
# 渡す前に空文字へ正規化する。そうしないと jq が型エラーで落ち、
# set -euo pipefail によりこの後の処理も止まる（#127）。
gh pr view "$pr" -R "$nwo" --json reviews \
	--jq '[.reviews[] | select((.author.login // "") | test("coderabbit"))]
	      | "CodeRabbit review \(length) 件 / 最新 \(map(.submittedAt) | max // "なし")"'

# スレッドの先頭コメントだけを取る。返信は CodeRabbit の確認応答か、こちらが
# 返した理由で、どちらも決着済みの記録である。解決済みのスレッドも落とす。
# reviewThreads は 1 ページ最大 100 件までしか返さないため、--paginate で全ページを
# 回る。gh は pageInfo.hasNextPage が立っている間、endCursor を $endCursor に
# 渡して次を引く（変数名はこの名前でなければならない）。回さないと 101 件目以降の
# 未解決スレッドを取りこぼす（#127）。--jq はページごとに掛かる。
#
# 絞り込みも --jq で行い、単体の jq を呼ばない。jq は devShell に無く、足すと
# 固定する道具が 1 つ増える（ADR 0002）。
# $owner / $name / $pr / $endCursor は GraphQL の変数で、シェルに展開させてはいけない。
# shellcheck disable=SC2016
query='
query($owner:String!,$name:String!,$pr:Int!,$endCursor:String){
  repository(owner:$owner,name:$name){
    pullRequest(number:$pr){
      reviewThreads(first:100, after:$endCursor){
        pageInfo{ hasNextPage endCursor }
        nodes{ id isResolved path line
               comments(first:1){ nodes{ author{login} body } } }
      }
    }
  }
}'

# author.login の null 正規化は上と同じ理由（#127）。
threads="$(gh api graphql --paginate -f query="$query" \
	-F owner="${nwo%%/*}" -F name="${nwo##*/}" -F pr="$pr" \
	--jq '.data.repository.pullRequest.reviewThreads.nodes[]
	      | select(.isResolved | not)
	      | select((.comments.nodes[0].author.login // "") | test("coderabbit"))
	      | "\n--- \(.path):\(.line // "?")  thread=\(.id) ---\n\(.comments.nodes[0].body)"' |
	perl -0777 -pe '
	    s{<details>.*?</details>}{}gs;
	    s{</?details>|<summary>.*?</summary>}{}gs;
	    s{<!--.*?-->}{}gs;
	    s{\n{3,}}{\n\n}gs;')"

if [ -z "${threads//[[:space:]]/}" ]; then
	echo "未解決スレッド 0 件"
else
	echo "$threads"
fi

# 本文にだけ載る指摘（diff の外、nitpick、Additional comments）。スレッドが無いので
# 上には出ない（#601）。最後の full review の本文から、AI 向けの指示文・実行の情報・
# タグを落として出す。
body="$(gh api --paginate "repos/$nwo/pulls/$pr/reviews?per_page=100" \
	--jq '.[] | select(.user.login == "coderabbitai[bot]") | (.body // "")
	      | select(test("by CodeRabbit for review status -->")) | @base64' |
	tail -n 1 | base64 -d |
	perl -0777 -pe '
	    s{<!-- ai-agent-prompt:start -->.*?<!-- ai-agent-prompt:end -->}{}gs;
	    s{<details>\s*<summary>(?:(?!</summary>).)*Prompt to fix all issues.*}{}gs;
	    s{<h6>.*}{}gs;
	    s{<!--.*?-->|<[^>]+>|&nbsp;}{}gs;
	    s{\n\s*\n+}{\n}gs;')"
if [ -n "${body//[[:space:]]/}" ]; then
	printf '\n=== 最後の full review の本文（決着済みのものも出る） ===\n%s\n' "$body"
fi
