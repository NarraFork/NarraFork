package handlers

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

// Discarding a staged addition's unstaged edits keeps the staged version and its
// index entry, as the in-process discard does; the file is never deleted.
func TestGitWorkspaceDiscardKeepsStagedAddition(t *testing.T) {
	root, h := newGitFixture(t)
	write := func(name, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("base.txt", "base\n")
	gitTestRun(t, root, "add", "base.txt")
	gitTestRun(t, root, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "base")

	write("notes.md", "draft\n")
	gitTestRun(t, root, "add", "notes.md")
	write("notes.md", "draft\nmore\n")
	write("base.txt", "changed\n")
	write("scratch.txt", "untracked\n")

	// "./" is another spelling of the same file, and must find the staged addition.
	gitCall(t, h, root, "discard", map[string]any{"files": []any{"./notes.md", "base.txt", "scratch.txt"}})

	got, err := os.ReadFile(filepath.Join(root, "notes.md"))
	if err != nil || string(got) != "draft\n" {
		t.Fatalf("staged addition must keep its staged content: %q %v", got, err)
	}
	if got, _ := os.ReadFile(filepath.Join(root, "base.txt")); string(got) != "base\n" {
		t.Fatalf("tracked file must return to HEAD: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "scratch.txt")); !os.IsNotExist(err) {
		t.Fatalf("untracked file must be removed: %v", err)
	}
	if status := gitTestRun(t, root, "status", "--porcelain"); strings.TrimSpace(status) != "A  notes.md" {
		t.Fatalf("status after discard: %q", status)
	}
}

func TestGitFilePathColonAndBackslashFollowThePlatform(t *testing.T) {
	for _, path := range []string{"notes:plan.md", `dir\name.txt`} {
		err := validateGitFilePath(path)
		if runtime.GOOS == "windows" && err == nil {
			t.Fatalf("%q must be refused on Windows", path)
		}
		if runtime.GOOS != "windows" && err != nil {
			t.Fatalf("%q is an ordinary POSIX filename: %v", path, err)
		}
	}
	for _, path := range []string{"", "/abs", "a/../b", ".git/config", "a//b", "a\x00b"} {
		if validateGitFilePath(path) == nil {
			t.Fatalf("%q must be refused", path)
		}
	}
}

func TestGitWorkspaceEnvKeepsOnlyRemoteAccessVariables(t *testing.T) {
	t.Setenv("GIT_SSH_COMMAND", "ssh -i /keys/deploy")
	t.Setenv("GIT_ALLOW_PROTOCOL", "ssh:https")
	t.Setenv("GIT_DIR", "/elsewhere/.git")
	t.Setenv("GIT_INDEX_FILE", "/elsewhere/index")
	t.Setenv("GIT_CONFIG_GLOBAL", "/elsewhere/config")
	t.Setenv("GIT_AUTHOR_NAME", "Ambient")
	env := strings.Join(gitWorkspaceEnv(map[string]string{"GIT_AUTHOR_NAME": "Caller"}), "\n")
	for _, want := range []string{
		"GIT_SSH_COMMAND=ssh -i /keys/deploy",
		"GIT_ALLOW_PROTOCOL=ssh:https",
		"GIT_AUTHOR_NAME=Caller",
		"GIT_TERMINAL_PROMPT=0",
	} {
		if !strings.Contains(env, want) {
			t.Fatalf("missing %q in %s", want, env)
		}
	}
	for _, unwanted := range []string{"GIT_DIR=", "GIT_INDEX_FILE=", "GIT_CONFIG_GLOBAL=", "GIT_AUTHOR_NAME=Ambient"} {
		if strings.Contains(env, unwanted) {
			t.Fatalf("%q must not reach Git: %s", unwanted, env)
		}
	}
}

// A colon in a POSIX filename reaches Git as a literal path, not pathspec magic.
func TestGitWorkspaceStagesAColonFilename(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("a colon is not an ordinary Windows filename character")
	}
	root, h := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(root, ":(glob)x"), []byte("one\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "other.txt"), []byte("two\n"), 0600); err != nil {
		t.Fatal(err)
	}
	gitCall(t, h, root, "stage", map[string]any{"files": []any{":(glob)x"}})
	status := gitTestRun(t, root, "status", "--porcelain")
	if !strings.Contains(status, "A  \":(glob)x\"") && !strings.Contains(status, "A  :(glob)x") {
		t.Fatalf("the colon file must be staged: %q", status)
	}
	if !strings.Contains(status, "?? other.txt") {
		t.Fatalf("nothing else may be staged: %q", status)
	}
}
