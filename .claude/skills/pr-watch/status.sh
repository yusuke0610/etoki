#!/usr/bin/env bash
# 開いている PR の、マージの条件に関わる状態を 1 PR 1 行で出す（/pr-watch）。
# GitHub には何も書かない。
#
# 指摘が 0 件だったかは判定しない。決着と言うのは、full review が終わったあとに
# PR の作者が、いまの head を名指ししたまとめを書いたときだけ（ADR 0143）。
#
# 使い方: .claude/skills/pr-watch/status.sh [PR 番号...]（省けば開いている PR 全部）
set -euo pipefail

# 読むリポジトリは決め打ちにする（issues.sh と同じ）。gh の既定（GH_REPO や手元の
# checkout）から引くと、fork の同じ番号の PR を読み、/issue-to-pr がその緑で etoki の
# PR の draft を外しうる。
nwo="yusuke0610/etoki"

# REST で引く。クラウドのセッションでは GraphQL が塞がれている。
if [ "$#" -gt 0 ]; then
	prs=("$@")
else
	list="$(gh api --paginate "repos/$nwo/pulls?state=open&per_page=100" --jq '.[].number')"
	mapfile -t prs < <(sed '/^$/d' <<<"$list" | sort -n)
fi

# CodeRabbit の未解決スレッドの数。GraphQL が塞がれていればプロキシの REST に
# 切り替える（そちらは人のスレッドも数える）。取れなければ「?」。
# $owner などは GraphQL の変数で、シェルに展開させない。
# shellcheck disable=SC2016
threads_query='
query($owner:String!,$name:String!,$pr:Int!,$endCursor:String){
  repository(owner:$owner,name:$name){ pullRequest(number:$pr){
    reviewThreads(first:100, after:$endCursor){
      pageInfo{ hasNextPage endCursor }
      nodes{ isResolved comments(first:1){ nodes{ author{ login } } } } } } } }'
unresolved_threads() {
	# gh は失敗したとき本文を標準出力に出すので、成功したときだけ使う。
	local out
	if out="$(gh api graphql --paginate -f query="$threads_query" \
		-F owner="${nwo%%/*}" -F name="${nwo##*/}" -F pr="$1" \
		--jq '.data.repository.pullRequest.reviewThreads.nodes[]
		      | select(.isResolved | not)
		      | select(.comments.nodes[0].author.login == "coderabbitai") | 1' 2>/dev/null)"; then
		awk 'NF { n++ } END { print n + 0 }' <<<"$out"
	elif out="$(gh api "repos/$nwo/pulls/$1/ccr/review_threads" \
		--jq '[.[] | select(.resolved | not)] | length' 2>/dev/null)"; then
		echo "$out"
	else
		echo "?"
	fi
}

# コメントを「種類 作成 更新 値」の行に落とす。書き手は完全一致で見る（公開の
# リポジトリなので、誰でも似た名前と文面で書ける）。
#   REQ full review の依頼   SET 決着のまとめ（値は 書き手:head）
#   LIM 枠切れ   RUN 走行中   FIN 走り終えた
#   SUM 要約（値は 読んだ commit:指摘 0 件の印）。本文に「rate limited」を含むことが
#       あるので、返信より先に見分ける
# shellcheck disable=SC2016
comments_jq='.[] | .user.login as $who | (.body // "") as $b
	| (if $who == "coderabbitai[bot]" then
	    if ($b | test("summarize by coderabbit\\.ai")) then
	      ["SUM", "\(($b | capture("between [0-9a-f]{40} and (?<h>[0-9a-f]{40})") | .h)
	        // ($b | capture("\"coveredCommitId\":\"(?<h>[0-9a-f]{40})\",\"kind\":\"reviewed\"") | .h)
	        // "?"):\($b | test("recent_review_status_start -->\\s*No actionable comments were generated"))"]
	    elif ($b | test("Full review finished")) then ["FIN", "-"]
	    elif ($b | test("rate limited|review limit is|Action not completed"; "i")) then
	      ["LIM", (($b | capture("available in (?<w>[0-9]+ [a-z]+)") | .w | gsub(" "; "_")) // "?")]
	    elif ($b | test("Full review triggered|Actions? performed"; "i")) then ["RUN", "-"]
	    else empty end
	  elif ($b | test("^\\s*@coderabbitai\\s+full review\\b")) then ["REQ", "-"]
	  elif ($b | test("<!-- etoki:findings-settled[ >-]")) then
	    ["SET", "\($who):\(($b | capture("findings-settled head=(?<h>[0-9a-f]{40}) ") | .h) // "-")"]
	  else empty end) as [$kind, $v]
	| "\($kind) \(.created_at) \(.updated_at) \($v)"'

# 本文に状態の印を持つ review（REV）。スレッドへの返信でも本文の無い review が
# 付くので、印で見る。分けて送られる本文（batch=k/n）は、最後の 1 つだけを数える。
# shellcheck disable=SC2016
reviews_jq='.[] | select(.user.login == "coderabbitai[bot]") | (.body // "") as $b
	| select($b | test("by CodeRabbit for review status -->"))
	| select((($b | capture("batch=(?<k>[0-9]+)/(?<n>[0-9]+)")) // {k: 1, n: 1}) | .k == .n)
	| "REV \(.submitted_at) \(.submitted_at) \(.commit_id // "?")"'

# 返信も review も付かず、要約だけが書き換わって終わることがある（#551 / #587）。
# なので、走り終えたかは FIN・REV・SUM のどれか早いもので見る。
# shellcheck disable=SC2016
review_state() {
	local pr="$1" head="$2" author="$3" rows
	rows="$(gh api --paginate "repos/$nwo/issues/$pr/comments?per_page=100" --jq "$comments_jq" &&
		gh api --paginate "repos/$nwo/pulls/$pr/reviews?per_page=100" --jq "$reviews_jq")" ||
		{ echo "取れなかった(取り直す)"; return; }
	awk -v head="$head" -v author="$author" '
		{ k[NR] = $1; c[NR] = $2; u[NR] = $3; v[NR] = $4 }
		$1 == "REQ" && $2 > req { req = $2 }
		function finish(at, sha) { if (done == "" || at < done) done = at; if (sha != "") read = sha }
		END {
			if (req == "") { print "未依頼"; exit }
			for (i = 1; i <= NR; i++) {
				if (k[i] == "LIM" && c[i] >= req) lim = v[i]
				if (k[i] == "RUN" && c[i] >= req) run = 1
				if (k[i] == "FIN" && c[i] >= req) finish(u[i], "")
				if (k[i] == "REV" && c[i] >= req) finish(c[i], v[i])
				if (k[i] == "SUM" && u[i] >= req) {
					split(v[i], s, ":"); sum = s[1]
					if (s[2] == "true") finish(u[i], s[1])
				}
			}
			if (run) { print "走行中(依頼 " req ")"; exit }
			if (done == "" && lim != "") { gsub(/_/, " ", lim); print "枠切れ(" lim " 後に空く)"; exit }
			if (done == "") { print "返信待ち(依頼 " req ")"; exit }
			if (read == "") read = (sum == "" ? "?" : sum)
			for (i = 1; i <= NR; i++) {
				split(v[i], s, ":")
				if (k[i] == "SET" && s[1] == author && c[i] >= done && c[i] >= set) { set = c[i]; at = s[2] }
			}
			for (i = 1; i <= NR; i++) if (k[i] == "REV" && set != "" && c[i] >= set) late = 1
			info = "終了 " done " / 読んだ " substr(read, 1, 7)
			if (set == "") print "決着待ち(" info ")"
			else if (at != head) print "決着待ち(まとめは " substr(at, 1, 7) " まで)"
			else if (late) print "決着待ち(まとめのあとに review が付いた)"
			else print "決着済み(" info ")"
		}' <<<"$rows"
}

# GitHub Actions の check-run と run だけを見る（CodeRabbit も check-run を付ける）。
# needs で後に回るジョブは check-run が遅れて出るので、run が残っていれば走行中。
# 1 本も無ければ、衝突で起動していないことが多い。
ci_state() {
	local runs pending
	if ! runs="$(gh api --paginate "repos/$nwo/commits/$1/check-runs?per_page=100" \
		--jq '.check_runs[] | select(.app.slug == "github-actions") | "\(.status) \(.conclusion) \(.name)"')" ||
		! pending="$(gh api "repos/$nwo/actions/runs?head_sha=$1&per_page=100" \
			--jq '[.workflow_runs[] | select(.status != "completed")] | length')"; then
		echo "?"
		return
	fi
	awk -v pending="$pending" '
		NF == 0 { next }
		{ n++ }
		$1 != "completed" { run = 1; next }
		$2 !~ /^(success|neutral|skipped)$/ { bad = bad (bad == "" ? "" : ",") $3 ":" $2 }
		END {
			if (bad != "") print "赤(" bad ")"
			else if (run || pending > 0) print "走行中"
			else print (n == 0 ? "未起動" : "緑")
		}' <<<"$runs"
}

for pr in "${prs[@]}"; do
	# 取れない PR があっても、残りの PR は出す。
	info="$(gh api "repos/$nwo/pulls/$pr" \
		--jq '"\(.head.sha) \(.base.ref) \(.mergeable)/\(.mergeable_state) \(.user.login)"')" ||
		{ echo "#$pr 取れなかった(取り直す)"; continue; }
	read -r head base mergeable author <<<"$info"
	fr="$(review_state "$pr" "$head" "$author")"
	threads="$(unresolved_threads "$pr")"
	verdict=""
	[[ "$fr" == "決着済み("* && "$threads" == 0 ]] && verdict="  => full review 決着"
	echo "#$pr head=${head:0:7} fr=$fr threads=$threads mergeable=$mergeable ci=$(ci_state "$head") base=$base$verdict"
done
