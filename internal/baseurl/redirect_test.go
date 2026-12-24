package baseurl_test

import (
	"io"
	"net/http"
	"strings"
	"testing"

	"github.com/yusuke0610/etoki/internal/baseurl"
)

// redirectOnce は最初のリクエストに to への 307 を返し、2 回目からは 200 を返す。
// 届いたリクエストを順に残す。
type redirectOnce struct {
	to   string
	sent []*http.Request
}

func (rt *redirectOnce) RoundTrip(r *http.Request) (*http.Response, error) {
	rt.sent = append(rt.sent, r)
	if len(rt.sent) == 1 {
		return &http.Response{
			StatusCode: http.StatusTemporaryRedirect,
			Header:     http.Header{"Location": {rt.to}},
			Body:       http.NoBody,
			Request:    r,
		}, nil
	}
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: http.NoBody, Request: r}, nil
}

// 同じホストの http への移動は、net/http が Authorization を落とさない。ほかの
// 検査に頼らず、ここで止まることを見る。
func TestKeepWithinOrigin(t *testing.T) {
	t.Parallel()

	tests := map[string]struct {
		to     string
		follow bool
	}{
		"同じホストの http へ":    {"http://api.example.test/x", false},
		"同じホストの別のポートへ":     {"https://api.example.test:8443/x", false},
		"別のホストへ":           {"https://other.example.test/x", false},
		"サブドメインへ":          {"https://sub.api.example.test/x", false},
		"同じオリジンの別の path へ": {"https://api.example.test/y", true},
	}
	for name, tt := range tests {
		t.Run(name, func(t *testing.T) {
			t.Parallel()

			rt := &redirectOnce{to: tt.to}
			hc := baseurl.KeepWithinOrigin("github", &http.Client{Transport: rt})

			req, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
				"https://api.example.test/x", strings.NewReader("client_secret=s"))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Authorization", "Bearer t")

			resp, err := hc.Do(req)
			if resp != nil {
				_, _ = io.Copy(io.Discard, resp.Body)
				_ = resp.Body.Close()
			}

			if !tt.follow {
				if err == nil || !strings.Contains(err.Error(), "etoki: github endpoint redirected to") {
					t.Errorf("Do() = %v, want リダイレクトを断るエラー", err)
				}
				if len(rt.sent) != 1 {
					t.Fatalf("リダイレクト先へ送っている（%d 回）", len(rt.sent))
				}
				return
			}
			if err != nil {
				t.Fatalf("Do() = %v", err)
			}
			if len(rt.sent) != 2 || rt.sent[1].URL.String() != tt.to {
				t.Fatalf("%d 回送った, want 2 回で %s に着く", len(rt.sent), tt.to)
			}
		})
	}
}

// 同じオリジンの中で回り続けるリダイレクトは打ち切る。CheckRedirect を差すと
// net/http の既定の打ち切りが外れる。
func TestKeepWithinOrigin_StopsLoops(t *testing.T) {
	t.Parallel()

	calls := 0
	hc := baseurl.KeepWithinOrigin("github", &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			calls++
			return &http.Response{
				StatusCode: http.StatusTemporaryRedirect,
				Header:     http.Header{"Location": {"https://api.example.test/x"}},
				Body:       http.NoBody,
				Request:    r,
			}, nil
		}),
	})
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "https://api.example.test/x", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := hc.Do(req)
	if resp != nil {
		_ = resp.Body.Close()
	}
	if err == nil {
		t.Fatal("Do() = nil, want 打ち切りのエラー")
	}
	if calls != 10 {
		t.Errorf("%d 回送った, want 10", calls)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }
