package main

import (
	"context"
	"fmt"
	"os"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
)

// このファイルはサーバーを動かす人のための管理用コマンド（migrate）を置く。
// **配線（main.go）とは分けてある。** どこまでが配線かを読み分けさせないため。
// 分けたときの読み手は main.go を写して独自の main を書く利用者だった（#365）。
// その約束は外したが（ADR 0001 の追記）、配線を直すときに管理用のコマンドが
// 混ざらないほうが読みやすいので、分けたままにする。

func migrate(ctx context.Context) error {
	path := dbPath()

	db, err := sqlite.Open(ctx, path)
	if err != nil {
		return err
	}
	defer func() { _ = db.Close() }()

	if err := sqlite.Migrate(ctx, db); err != nil {
		return err
	}

	fmt.Fprintf(os.Stderr, "etoki: migrated %s\n", path)

	return nil
}
