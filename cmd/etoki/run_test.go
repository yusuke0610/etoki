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

			var err error
			stdout, stderr := captureOutput(t, func() { err = run(args) })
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
			if stderr != usage {
				t.Errorf("run(%q) stderr = %q, want usage", args, stderr)
			}
			if stdout != "" {
				t.Errorf("run(%q) stdout = %q, want empty", args, stdout)
			}
		})
	}
}

// captureOutput は f が os.Stdout と os.Stderr に書いた中身を返す。
// プロセス全体の出力先を差し替えるので、並行するテストからは呼ばない。
// パイプではなくファイルで受けるのは、読み手がいなくても書き込みが詰まらないため。
func captureOutput(t *testing.T, f func()) (stdout, stderr string) {
	t.Helper()

	dir := t.TempDir()
	create := func(name string) *os.File {
		file, err := os.Create(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("Create(%s) = %v", name, err)
		}
		t.Cleanup(func() { _ = file.Close() })
		return file
	}
	read := func(file *os.File) string {
		b, err := os.ReadFile(file.Name())
		if err != nil {
			t.Fatalf("ReadFile(%s) = %v", file.Name(), err)
		}
		return string(b)
	}
	outFile, errFile := create("stdout"), create("stderr")

	func() {
		origOut, origErr := os.Stdout, os.Stderr
		defer func() { os.Stdout, os.Stderr = origOut, origErr }()
		os.Stdout, os.Stderr = outFile, errFile
		f()
	}()

	return read(outFile), read(errFile)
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
