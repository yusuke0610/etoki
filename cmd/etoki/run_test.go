package main

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// どのサブコマンドも引数を取らない。余分な引数を捨てて走ると、`migrate --help` の
// ような呼び出しが DB を作って成功で終わる（#600）。
func TestRunRejectsExtraArguments(t *testing.T) {
	cases := map[string][]string{
		"migrate にフラグ": {"migrate", "--help"},
		"migrate に複数":  {"migrate", "--dry-run", "extra"},
		"version に引数":  {"version", "extra"},
	}

	for name, args := range cases {
		t.Run(name, func(t *testing.T) {
			// t.Setenv は並行実行を禁じるので t.Parallel は呼ばない。
			path := filepath.Join(t.TempDir(), "etoki.db")
			t.Setenv("ETOKI_DB_PATH", path)

			err := run(args)
			if err == nil {
				t.Fatalf("run(%q) = nil, want error", args)
			}
			for _, want := range args {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("run(%q) = %q, want it to mention %q", args, err, want)
				}
			}
			if _, err := os.Stat(path); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("Stat(%s) = %v, want not exist", path, err)
			}
		})
	}
}

func TestRunMigrate(t *testing.T) {
	path := filepath.Join(t.TempDir(), "etoki.db")
	t.Setenv("ETOKI_DB_PATH", path)

	if err := run([]string{"migrate"}); err != nil {
		t.Fatalf("run(migrate) = %v", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Errorf("Stat(%s) = %v", path, err)
	}
}

func TestRunVersion(t *testing.T) {
	if err := run([]string{"version"}); err != nil {
		t.Fatalf("run(version) = %v", err)
	}
}
