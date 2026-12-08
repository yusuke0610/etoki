# etoki のコンテナイメージ（ADR 0109）。
#
# **ここではビルドしない。** 中身は `make dist` が devShell で作った linux/amd64 の
# 配布物で、それを詰めるだけにしてある。ツールチェーンを flake.nix に限るため
# （ADR 0002）。
#
# **RUN を置かない。** 置くと、組む側がイメージの中でシェルを動かすことになり、
# 手元の CPU が amd64 でないとき（Apple Silicon など）にその CPU の真似（QEMU）が
# 要る。COPY だけなら、どの CPU からでも linux/amd64 のイメージを組める。利用者と
# DB の置き場所は、数字の UID と、持ち主ごと写す空のディレクトリで用意する。
#
# **土台は alpine。** シェルがあるので、起動の前に移行を当てる手順（`etoki migrate`
# のあとに `etoki`）を、基盤の側がシェルで書ける（#472）。
FROM alpine:3.24

COPY dist/linux_amd64/etoki/ /opt/etoki/
COPY --chown=10001:10001 dist/data/ /var/lib/etoki/

# どれも環境変数で上書きできる。コンテナの中ではループバックの外で待ち受けないと
# 外から届かない。**ループバックの外で待ち受けるので、認証と https の公開 URL
# （ETOKI_PUBLIC_URL）を設定しないと起動しない**（ADR 0105 / 0110）。公開 URL は
# 載せる先ごとに違うので、ここでは既定を置かない。
ENV PATH=/opt/etoki:$PATH \
    ETOKI_ADDR=0.0.0.0:8080 \
    ETOKI_DB_PATH=/var/lib/etoki/etoki.db \
    ETOKI_WEB_DIR=/opt/etoki/web

USER 10001:10001
WORKDIR /var/lib/etoki
EXPOSE 8080

# マイグレーションは起動のたびに当てない（ADR 0109）。先に `migrate` を回す。
ENTRYPOINT ["etoki"]
