#!/usr/bin/env bash
# 本物の LLM に絵解きさせ、モデルと effort の組ごとに質・待ち時間・使った量を
# 控える（#505）。呼ぶのは Makefile の measure-llm だけ。
#
# **本物の LLM を呼んで課金される。** CI にも make test にも入れない。組ごとに
# etoki を一時 DB で立て直し、web/e2e-measure/ の手順で 4 枚を REPEAT 回ずつ
# 絵解き、最後に表にまとめる。
#
# 受け取るもの（Makefile が渡す。置き場所とポートの正本は Makefile に残す）:
#   BIN_DIR    etoki のバイナリがあるディレクトリ
#   WEB_DIST   ビルド済みの画面（ETOKI_WEB_DIR に渡す）
#   WEB_DIR    Playwright を回すディレクトリ
#   ETOKI_ADDR etoki を立てるアドレス（host:port）
#   OUT_DIR    結果の置き場所
#   MODELS     空白区切りのモデル ID
#   EFFORTS    空白区切りの effort。default は送らない（モデルの既定）
#   REPEAT     1 枚を何回絵解くか
# LLM の向き先と鍵は ETOKI_LLM_BASE_URL / ETOKI_LLM_API_KEY をそのまま継ぐ。
set -uo pipefail

: "${BIN_DIR:?BIN_DIR が要る}" "${WEB_DIST:?WEB_DIST が要る}" "${WEB_DIR:?WEB_DIR が要る}"
: "${ETOKI_ADDR:?ETOKI_ADDR が要る}" "${OUT_DIR:?OUT_DIR が要る}"
: "${MODELS:?MODELS が要る}" "${EFFORTS:?EFFORTS が要る}" "${REPEAT:?REPEAT が要る}"

# 鍵が無いまま Anthropic に向けると、全部の回が 401 で終わる。先に止める。
if [ -z "${ETOKI_LLM_API_KEY:-}" ] && [ -z "${ETOKI_LLM_BASE_URL:-}" ]; then
	echo "measure-llm: ETOKI_LLM_API_KEY が要ります（手元の LLM なら ETOKI_LLM_BASE_URL）" >&2
	exit 1
fi

for f in "$BIN_DIR/etoki" "$WEB_DIST/index.html"; do
	if [ ! -e "$f" ]; then
		echo "measure-llm: $f がありません。make build を先に実行してください" >&2
		exit 1
	fi
done

# host:port に何かが応答しているか（scripts/fake-stack.sh と同じ）。
responds() {
	local host="${1%:*}" port="${1##*:}"
	(exec 3<>"/dev/tcp/${host:-127.0.0.1}/$port") 2>/dev/null
}

# **既に何かが応答しているポートには立てない**（fake-stack.sh と同じ理由）。
# 立てずに進むと、別の etoki に繋いで別のモデルの結果を控える。
if responds "$ETOKI_ADDR"; then
	echo "measure-llm: $ETOKI_ADDR は使用中です。止めるか、ETOKI_ADDR で別のアドレスを渡してください" >&2
	exit 1
fi

if ! mkdir -p "$OUT_DIR" || ! tmp=$(mktemp -d) || [ -z "$tmp" ]; then
	echo "measure-llm: 結果の置き場所か一時ディレクトリを作れませんでした" >&2
	exit 1
fi
# Playwright は WEB_DIR で回すので、渡すパスは絶対にしておく。
OUT_DIR=$(cd "$OUT_DIR" && pwd) || exit 1
results="$OUT_DIR/results.jsonl"
# 空にできないまま進むと、本物の LLM を呼んで課金したあとの追記で初めて落ちる。
if ! : >"$results"; then
	echo "measure-llm: $results を書けません" >&2
	rm -rf "$tmp"
	exit 1
fi

etoki_pid=""
# trap からだけ呼ぶので、shellcheck には呼び出しが見えない。
# shellcheck disable=SC2329
cleanup() {
	status=$?
	trap - EXIT INT TERM
	if [ -n "$etoki_pid" ]; then
		kill "$etoki_pid" 2>/dev/null || :
		wait "$etoki_pid" 2>/dev/null || :
	fi
	rm -rf "$tmp"
	exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

failed=0
run=0
for model in $MODELS; do
	for effort in $EFFORTS; do
		run=$((run + 1))
		label="$model-$effort"
		# **ファイルの名前に組の名前を使わない。** モデル ID は `/` を含みうる
		# （`org/model`）。名前は連番にし、組との対応はここで出す。
		log="$OUT_DIR/run-$run.log"
		db="$tmp/run-$run.db"
		echo "measure-llm: $label（ログは $log）"

		ETOKI_DB_PATH="$db" "$BIN_DIR/etoki" migrate || exit 1

		effort_env=(-u ETOKI_LLM_EFFORT)
		if [ "$effort" != default ]; then effort_env=(ETOKI_LLM_EFFORT="$effort"); fi

		# **継いだ環境変数のうち、測るものと食い違うものは外す。**
		# - GitHub と認証: 解釈は GitHub に何も書かないが、App を設定していると
		#   ログインを求められ、画面を通せない。作成先も選ばずにボードを作る
		#   （ADR 0090）。
		# - 回数の上限: 測っている途中で断られると、その回が測れない。
		env -u ETOKI_GITHUB_TOKEN -u ETOKI_GITHUB_BASE_URL \
			-u ETOKI_GITHUB_APP_CLIENT_ID -u ETOKI_GITHUB_APP_CLIENT_SECRET \
			-u ETOKI_ALLOWED_GITHUB_USER_ID -u ETOKI_PUBLIC_URL \
			-u ETOKI_LLM_RATE_LIMIT -u ETOKI_LLM_RATE_WINDOW -u ETOKI_LLM_THINKING \
			"${effort_env[@]}" \
			ETOKI_ADDR="$ETOKI_ADDR" \
			ETOKI_DB_PATH="$db" \
			ETOKI_WEB_DIR="$WEB_DIST" \
			ETOKI_LLM_MODEL="$model" \
			"$BIN_DIR/etoki" 2>"$log" &
		etoki_pid=$!

		ready=0
		for _ in $(seq 300); do
			if ! kill -0 "$etoki_pid" 2>/dev/null; then break; fi
			if responds "$ETOKI_ADDR"; then
				ready=1
				break
			fi
			sleep 0.1
		done
		if [ "$ready" != 1 ]; then
			echo "measure-llm: $label の etoki が起動しませんでした（$log を見てください）" >&2
			exit 1
		fi

		if ! (cd "$WEB_DIR" &&
			MEASURE_URL="http://$ETOKI_ADDR" MEASURE_LOG="$log" \
				MEASURE_OUT="$results" MEASURE_LABEL="$label" \
				bunx playwright test -c playwright.measure.config.ts --repeat-each="$REPEAT"); then
			# 測れなかった回があっても、ほかの組は続ける。
			failed=1
		fi

		kill "$etoki_pid" 2>/dev/null || :
		wait "$etoki_pid" 2>/dev/null || :
		etoki_pid=""
	done
done

(cd "$WEB_DIR" && bun e2e-measure/report.ts "$results") >"$OUT_DIR/report.md" || exit 1
echo "measure-llm: $OUT_DIR/report.md と $results に控えました"
exit "$failed"
