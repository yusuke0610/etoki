package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/adapter/sqlite"
)

// ログの形は text と json だけを受け、未設定はテキスト（ADR 0128）。
//
// **読めない値を既定に倒さない。** 倒すと、基盤では重さもフィールドも拾えない
// まま動き続け、ログを読む段になって初めて気づく。
func TestLogFormat(t *testing.T) {
	cases := map[string]struct {
		env  string
		want string
		err  bool
	}{
		"未設定はテキスト": {env: "", want: logFormatText},
		"text":     {env: "text", want: logFormatText},
		"json":     {env: "json", want: logFormatJSON},
		"大文字は読まない": {env: "JSON", err: true},
		"知らない形":    {env: "structured", err: true},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			// t.Setenv は並行実行を禁じるので t.Parallel は呼ばない。
			t.Setenv(envLogFormat, tc.env)

			got, err := logFormat()
			if tc.err {
				if err == nil {
					t.Fatalf("logFormat() = %q, want error", got)
				}
				if !strings.Contains(err.Error(), envLogFormat) {
					t.Errorf("error = %q, want it to name %s", err, envLogFormat)
				}
				return
			}
			if err != nil {
				t.Fatalf("logFormat() = %v", err)
			}
			if got != tc.want {
				t.Errorf("logFormat() = %q, want %q", got, tc.want)
			}
		})
	}
}

// 失敗した最後の 1 行は、JSON の形を選んでいればログと同じ形の ERROR で出る
// （#501）。設定の誤りで落ちたときこそ、基盤で重さを拾いたい。
//
// 形を読めなかったときは、その誤りをテキストで出す。**JSON に倒して書くと、
// 選んでいない形で書くことになる。**
func TestReportFailure(t *testing.T) {
	failure := errors.New("open db: permission denied")

	t.Run("json は ERROR の 1 行", func(t *testing.T) {
		t.Setenv(envLogFormat, logFormatJSON)

		var buf bytes.Buffer
		reportFailure(&buf, failure)

		lines := strings.Split(strings.TrimSuffix(buf.String(), "\n"), "\n")
		if len(lines) != 1 {
			t.Fatalf("lines = %q, want exactly one", lines)
		}
		var entry map[string]any
		if err := json.Unmarshal([]byte(lines[0]), &entry); err != nil {
			t.Fatalf("decode %q: %v", lines[0], err)
		}
		if entry["level"] != "ERROR" || entry["msg"] != "etoki failed" || entry["error"] != failure.Error() {
			t.Errorf("entry = %v, want level=ERROR msg=%q error=%q", entry, "etoki failed", failure)
		}
	})

	for name, env := range map[string]string{
		"未設定はこれまでどおりのテキスト": "",
		"text もテキスト":       logFormatText,
		"読めない形はテキスト":       "JSON",
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv(envLogFormat, env)

			var buf bytes.Buffer
			reportFailure(&buf, failure)

			if got, want := buf.String(), "etoki: "+failure.Error()+"\n"; got != want {
				t.Errorf("reportFailure wrote %q, want %q", got, want)
			}
		})
	}
}

// マイグレーションの案内は 1 行に収まる（#501）。1 行ずつ読む基盤のログでは、
// 改行で別のエントリに割れ、案内だけが原因から離れて読まれる。
func TestOpenMigratedDB_NotMigratedIsOneLine(t *testing.T) {
	t.Setenv("ETOKI_DB_PATH", filepath.Join(t.TempDir(), "etoki.db"))

	_, _, err := openMigratedDB(t.Context())
	if !errors.Is(err, sqlite.ErrNotMigrated) {
		t.Fatalf("openMigratedDB() = %v, want ErrNotMigrated", err)
	}
	msg := err.Error()
	if strings.ContainsAny(msg, "\r\n") {
		t.Errorf("error spans lines: %q", msg)
	}
	// 1 行にするために打ち手を落としていないこと。
	for _, want := range []string{"etoki migrate", "make migrate"} {
		if !strings.Contains(msg, want) {
			t.Errorf("error = %q, want it to mention %q", msg, want)
		}
	}
}
