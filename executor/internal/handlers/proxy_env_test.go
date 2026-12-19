package handlers

import (
	"os"
	"reflect"
	"runtime"
	"sort"
	"strings"
	"testing"
)

func TestExecutorProxyEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		// Names ignore case there; TestProxyEnvChanges covers how pairs resolve.
		t.Skip("asserts each spelling as its own variable")
	}
	// t.Setenv restores every variable this test touches.
	for _, key := range proxyEnvKeys {
		t.Setenv(key, "")
	}
	t.Setenv("HTTPS_PROXY", "http://old.example:1")
	t.Setenv("PATH", os.Getenv("PATH"))

	h := New(NewPathGuard(nil), 1<<20)
	if _, err := h.ExecutorProxyEnv(map[string]any{"vars": map[string]any{}}); err == nil {
		t.Fatal("a remote executor took proxy settings")
	}
	h.EnableProxyEnv()
	// Each transport connection dispatches to its own handler set, which must
	// keep the method enabled.
	h = h.ConnectionScoped()

	if _, err := h.ExecutorProxyEnv(map[string]any{"vars": map[string]any{
		"https_proxy": "http://proxy.example:8080",
		"NO_PROXY":    "localhost,127.0.0.1",
		"ALL_PROXY":   "",
	}}); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("https_proxy"); got != "http://proxy.example:8080" {
		t.Fatalf("https_proxy = %q", got)
	}
	if got := os.Getenv("NO_PROXY"); got != "localhost,127.0.0.1" {
		t.Fatalf("NO_PROXY = %q", got)
	}
	for _, key := range []string{"HTTPS_PROXY", "ALL_PROXY", "HTTP_PROXY"} {
		if _, set := os.LookupEnv(key); set {
			t.Fatalf("%s should be unset", key)
		}
	}
	// Children of the executor see it: the Git environment is built from os.Environ.
	if env := strings.Join(gitWorkspaceEnv(nil), "\n"); !strings.Contains(env, "https_proxy=http://proxy.example:8080") {
		t.Fatalf("git environment lacks the proxy: %s", env)
	}

	for _, bad := range []map[string]any{
		{"PATH": "/tmp"},
		{"HTTP_PROXY": "http://a\nb"},
	} {
		if _, err := h.ExecutorProxyEnv(map[string]any{"vars": bad}); err == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
	// A refused call changes nothing.
	if got := os.Getenv("https_proxy"); got != "http://proxy.example:8080" {
		t.Fatalf("refused call changed https_proxy to %q", got)
	}
	// Empty clears everything.
	if _, err := h.ExecutorProxyEnv(map[string]any{"vars": map[string]any{}}); err != nil {
		t.Fatal(err)
	}
	for _, key := range proxyEnvKeys {
		if _, set := os.LookupEnv(key); set {
			t.Fatalf("%s should be unset", key)
		}
	}
}

func TestProxyEnvChanges(t *testing.T) {
	keys := func(m map[string]string) []string {
		out := []string{}
		for k := range m {
			out = append(out, k)
		}
		sort.Strings(out)
		return out
	}
	vars := map[string]string{"HTTPS_PROXY": "http://upper:1", "https_proxy": "http://lower:1", "http_proxy": "http://h:1", "NO_PROXY": ""}

	set, unset := proxyEnvChanges(vars, false)
	if !reflect.DeepEqual(set, map[string]string{"HTTPS_PROXY": "http://upper:1", "https_proxy": "http://lower:1", "http_proxy": "http://h:1"}) {
		t.Fatalf("unix set: %v", set)
	}
	sort.Strings(unset)
	if !reflect.DeepEqual(unset, []string{"ALL_PROXY", "HTTP_PROXY", "NO_PROXY", "all_proxy", "no_proxy"}) {
		t.Fatalf("unix unset: %v", unset)
	}

	// Windows: one variable per pair, upper case first, never set and then unset.
	set, unset = proxyEnvChanges(vars, true)
	if !reflect.DeepEqual(set, map[string]string{"HTTPS_PROXY": "http://upper:1", "HTTP_PROXY": "http://h:1"}) {
		t.Fatalf("windows set: %v", set)
	}
	sort.Strings(unset)
	if !reflect.DeepEqual(unset, []string{"ALL_PROXY", "NO_PROXY"}) {
		t.Fatalf("windows unset: %v", unset)
	}
	for _, key := range keys(set) {
		for _, gone := range unset {
			if strings.EqualFold(key, gone) {
				t.Fatalf("%s both set and unset", key)
			}
		}
	}
}
