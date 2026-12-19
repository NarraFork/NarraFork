package handlers

import (
	"os"
	"strings"
	"testing"
)

func TestExecutorProxyEnv(t *testing.T) {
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
