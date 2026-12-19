package handlers

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/narrafork/executor/internal/testgit"
)

func gitTestRun(t *testing.T, cwd string, args ...string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := testgit.CommandContext(ctx, args...)
	cmd.Dir = cwd
	cmd.Env = gitWorkspaceEnv(map[string]string{"GIT_AUTHOR_NAME": "Fixture", "GIT_AUTHOR_EMAIL": "fixture@example.test", "GIT_COMMITTER_NAME": "Fixture", "GIT_COMMITTER_EMAIL": "fixture@example.test"})
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("fixture git %v: %s (%v)", args, out, err)
	}
	return strings.TrimSpace(string(out))
}

func gitTestIdentity() map[string]any {
	return map[string]any{"GIT_AUTHOR_NAME": "Acting User", "GIT_AUTHOR_EMAIL": "acting@example.test", "GIT_COMMITTER_NAME": "Acting User", "GIT_COMMITTER_EMAIL": "acting@example.test"}
}

// gitTestIdentityEnv is gitTestIdentity as the string map gitWorkspaceEnv takes.
func gitTestIdentityEnv() map[string]string {
	out := map[string]string{}
	for key, value := range gitTestIdentity() {
		out[key] = value.(string)
	}
	return out
}

func newGitFixture(t *testing.T) (string, *Handlers) {
	t.Helper()
	root := canonicalFixturePath(t, t.TempDir())
	gitTestRun(t, root, "init", "-b", "main")
	return root, NewWithOptions(NewPathGuard([]string{root}), gitWorkspaceMaxBytes, true)
}

func gitCall(t *testing.T, h *Handlers, root, operation string, extra map[string]any) map[string]any {
	t.Helper()
	params := map[string]any{"cwd": root, "expectedRoot": root, "operation": operation}
	for key, value := range extra {
		params[key] = value
	}
	result, err := h.GitWorkspace(context.Background(), params)
	if err != nil {
		t.Fatalf("%s: %v", operation, err)
	}
	return result.(map[string]any)
}

func TestGitWorkspaceLifecycle(t *testing.T) {
	root, h := newGitFixture(t)
	name := "hello\tthere.txt"
	if runtime.GOOS == "windows" {
		// Win32 rejects tab characters in filenames; retain real whitespace
		// and Unicode path coverage without skipping any lifecycle operations.
		name = "hello 空格 there.txt"
	}
	write := func(path, content string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, path), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	probe := gitCall(t, h, root, "probe", nil)
	if probe["state"] != "ready" || probe["rootPath"] != root || probe["branch"] != "main" {
		t.Fatalf("probe: %v", probe)
	}
	gitCall(t, h, root, "status", nil)
	write(name, "initial\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "unstage", map[string]any{"all": true})
	if gitTestRun(t, root, "ls-files") != "" {
		t.Fatal("unborn unstage left index entries")
	}
	gitCall(t, h, root, "stage", map[string]any{"files": []any{name}})
	commit := gitCall(t, h, root, "commit", map[string]any{"message": "initial", "identity": gitTestIdentity()})
	first := strings.TrimSpace(commit["stdout"].(string))
	if len(first) != 40 {
		t.Fatalf("commit sha: %v", commit)
	}
	if got := gitTestRun(t, root, "show", "-s", "--format=%an <%ae> %cn <%ce>"); got != "Acting User <acting@example.test> Acting User <acting@example.test>" {
		t.Fatalf("identity: %s", got)
	}
	write(name, "initial\nsecond\n")
	if diff := gitCall(t, h, root, "diff", map[string]any{"files": []any{name}})["stdout"].(string); !strings.Contains(diff, "+second") {
		t.Fatalf("diff %q", diff)
	}
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	if diff := gitCall(t, h, root, "diff", map[string]any{"files": []any{name}, "staged": true})["stdout"].(string); !strings.Contains(diff, "+second") {
		t.Fatalf("staged diff %q", diff)
	}
	gitCall(t, h, root, "unstage", map[string]any{"files": []any{name}})
	gitCall(t, h, root, "stashPush", map[string]any{"message": "shelved", "identity": gitTestIdentity()})
	if !strings.Contains(gitCall(t, h, root, "stashList", nil)["stdout"].(string), "shelved") {
		t.Fatal("stash missing")
	}
	gitCall(t, h, root, "stashPop", nil)
	gitCall(t, h, root, "stashPush", map[string]any{"identity": gitTestIdentity()})
	gitCall(t, h, root, "stashDrop", map[string]any{"index": 0})
	write(name, "changed\n")
	write("new.txt", "new\n")
	if full := gitCall(t, h, root, "fullDiff", nil)["stdout"].(string); !strings.Contains(full, "+new") {
		t.Fatalf("full diff omitted untracked: %q", full)
	}
	gitCall(t, h, root, "discard", map[string]any{"files": []any{"new.txt"}})
	if _, err := os.Stat(filepath.Join(root, "new.txt")); !os.IsNotExist(err) {
		t.Fatal("untracked discard failed")
	}
	gitCall(t, h, root, "discard", map[string]any{"all": true})
	if got := gitTestRun(t, root, "status", "--porcelain"); got != "" {
		t.Fatalf("discard: %s", got)
	}
	write(name, "third\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "second", "identity": gitTestIdentity()})
	log := gitCall(t, h, root, "log", map[string]any{"limit": 1, "skip": 1})["stdout"].(string)
	if !strings.HasPrefix(log, first) {
		t.Fatalf("history pagination: %q", log)
	}
	// Format must stay in lockstep with server getLog: %H%x00%h%x00%s%x00%an%x00%aI%x00%P
	// skip=1 is the root commit "initial" → parents segment present but empty.
	rootFields := strings.Split(strings.SplitN(log, "\n", 2)[0], "\x00")
	if len(rootFields) < 6 {
		t.Fatalf("log format missing parents segment (want 6 fields, got %d): %q", len(rootFields), rootFields)
	}
	if rootFields[5] != "" {
		t.Fatalf("root commit parents field: got %q want empty", rootFields[5])
	}
	// Newest commit has exactly one parent: the first commit.
	headLog := gitCall(t, h, root, "log", map[string]any{"limit": 1, "skip": 0})["stdout"].(string)
	headFields := strings.Split(strings.SplitN(headLog, "\n", 2)[0], "\x00")
	if len(headFields) < 6 {
		t.Fatalf("head log format missing parents segment: %q", headFields)
	}
	if headFields[5] != first {
		t.Fatalf("head log parents field: got %q want %q", headFields[5], first)
	}
	gitCall(t, h, root, "reset", map[string]any{"mode": "soft", "target": first})
	gitCall(t, h, root, "reset", map[string]any{"mode": "hard", "target": first})
	if got := gitTestRun(t, root, "status", "--porcelain"); got != "" {
		t.Fatalf("reset: %s", got)
	}
}

func TestGitWorkspaceDeletedParentDirectories(t *testing.T) {
	for _, removed := range []string{"dir", "dir/nested"} {
		t.Run(removed, func(t *testing.T) {
			root, h := newGitFixture(t)
			path := "dir/nested/file.txt"
			absolute := filepath.Join(root, filepath.FromSlash(path))
			if err := os.MkdirAll(filepath.Dir(absolute), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(absolute, []byte("tracked content\n"), 0600); err != nil {
				t.Fatal(err)
			}
			gitTestRun(t, root, "add", "--", path)
			gitTestRun(t, root, "commit", "-m", "tracked nested file")
			files := map[string]any{"files": []any{path}}
			for _, staged := range []bool{false, true} {
				if err := os.RemoveAll(filepath.Join(root, filepath.FromSlash(removed))); err != nil {
					t.Fatal(err)
				}
				diff := gitCall(t, h, root, "diff", files)["stdout"].(string)
				if !strings.Contains(diff, "deleted file mode") || !strings.Contains(diff, "-tracked content") {
					t.Fatalf("deleted file diff: %q", diff)
				}
				if staged {
					gitCall(t, h, root, "stage", files)
					if got := gitTestRun(t, root, "diff", "--cached", "--name-status"); got != "D\t"+path {
						t.Fatalf("staged deletion: %q", got)
					}
					diff = gitCall(t, h, root, "diff", map[string]any{"files": []any{path}, "staged": true})["stdout"].(string)
					if !strings.Contains(diff, "deleted file mode") {
						t.Fatalf("staged deleted file diff: %q", diff)
					}
				}
				gitCall(t, h, root, "discard", files)
				content, err := os.ReadFile(absolute)
				if err != nil || string(content) != "tracked content\n" {
					t.Fatalf("restore deleted directory: %q, %v", content, err)
				}
				if got := gitTestRun(t, root, "status", "--porcelain"); got != "" {
					t.Fatalf("discard left changes: %q", got)
				}
			}
		})
	}
}

func TestGitWorkspaceMissingParentSecurity(t *testing.T) {
	root, h := newGitFixture(t)
	paths := []string{"../missing/file", "missing/../../outside", "missing/../file", "missing/.git/config", "missing/.GIT/config"}
	if runtime.GOOS != "windows" {
		for _, link := range []struct{ name, target string }{
			{"outside-link", t.TempDir()},
			{"inside-link", root},
			{"dangling-link", filepath.Join(t.TempDir(), "absent")},
		} {
			if err := os.Symlink(link.target, filepath.Join(root, link.name)); err != nil {
				t.Fatal(err)
			}
			paths = append(paths, link.name+"/missing/file")
		}
	}
	for _, operation := range []string{"diff", "stage", "discard"} {
		for _, path := range paths {
			t.Run(operation+"/"+path, func(t *testing.T) {
				_, err := h.GitWorkspace(context.Background(), map[string]any{
					"operation": operation, "cwd": root, "expectedRoot": root, "files": []any{path},
				})
				if err == nil || (!strings.Contains(err.Error(), "unsafe relative Git file path") && !strings.Contains(err.Error(), "traverse symbolic links")) {
					t.Fatalf("unsafe missing-parent path was not rejected by validation: %v", err)
				}
			})
		}
	}
}

func TestGitWorkspaceProbeAndSecurity(t *testing.T) {
	root, h := newGitFixture(t)
	sub := filepath.Join(root, "sub")
	if err := os.Mkdir(sub, 0700); err != nil {
		t.Fatal(err)
	}
	if got := gitCall(t, h, sub, "probe", nil)["rootPath"]; got != root {
		t.Fatalf("subdirectory root: %v", got)
	}
	restricted := New(NewPathGuard([]string{sub}), gitWorkspaceMaxBytes)
	if state := gitCall(t, restricted, sub, "probe", nil)["state"]; state != "access_denied" {
		t.Fatalf("root scope expanded: %v", state)
	}
	denied := New(NewPathGuardWithRules([]PathRule{{Action: RuleAllow, Path: root}, {Action: RuleDeny, Path: sub}}), gitWorkspaceMaxBytes)
	if state := gitCall(t, denied, root, "probe", nil)["state"]; state != "access_denied" {
		t.Fatalf("deny hole ignored: %v", state)
	}
	if runtime.GOOS != "windows" {
		outsideFile := filepath.Join(t.TempDir(), "outside-file")
		if err := os.WriteFile(outsideFile, []byte("link target\n"), 0600); err != nil {
			t.Fatal(err)
		}
		finalLink := filepath.Join(root, "final-link")
		if err := os.Symlink(outsideFile, finalLink); err != nil {
			t.Fatal(err)
		}
		gitCall(t, h, root, "stage", map[string]any{"files": []any{"final-link"}})
		staged := gitTestRun(t, root, "ls-files", "--stage", "--", "final-link")
		if !strings.HasPrefix(staged, "120000 ") {
			t.Fatalf("final symlink was not staged as link entry: %q", staged)
		}
		outsideDir := filepath.Join(t.TempDir(), "outside-dir")
		if err := os.Mkdir(outsideDir, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outsideDir, filepath.Join(root, "final-dir-link")); err != nil {
			t.Fatal(err)
		}
		gitCall(t, h, root, "stage", map[string]any{"files": []any{"final-dir-link"}})
		stagedDirLink := gitTestRun(t, root, "ls-files", "--stage", "--", "final-dir-link")
		if !strings.HasPrefix(stagedDirLink, "120000 ") {
			t.Fatalf("directory symlink was treated as directory: %q", stagedDirLink)
		}
		middleTarget := filepath.Join(root, "middle-target")
		if err := os.Mkdir(middleTarget, 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(middleTarget, "file"), []byte("inside\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(middleTarget, filepath.Join(root, "middle")); err != nil {
			t.Fatal(err)
		}
		if _, err := h.GitWorkspace(context.Background(), map[string]any{"operation": "stage", "cwd": root, "expectedRoot": root, "files": []any{"middle/file"}}); err == nil || !strings.Contains(err.Error(), "traverse symbolic links") {
			t.Fatalf("intermediate symlink accepted: %v", err)
		}
	}
	for _, path := range []string{"../outside", "/etc/passwd", "C:/private", "\\\\server\\share", ":(glob)**", "sub/../file", ".git/config", "a\x00b"} {
		_, err := h.GitWorkspace(context.Background(), map[string]any{"operation": "stage", "cwd": root, "expectedRoot": root, "files": []any{path}})
		if err == nil {
			t.Errorf("unsafe path accepted: %q", path)
		}
	}
	for _, operation := range []string{"commit", "stashPush"} {
		_, err := h.GitWorkspace(context.Background(), map[string]any{"operation": operation, "cwd": root, "expectedRoot": root, "message": "test"})
		if err == nil || !strings.Contains(err.Error(), "identity") {
			t.Errorf("identity missing: %v", err)
		}
	}
	_, err := h.GitWorkspace(context.Background(), map[string]any{"operation": "stage", "cwd": root, "expectedRoot": sub, "all": true})
	if err == nil || !strings.Contains(err.Error(), "changed") {
		t.Fatalf("stale root accepted: %v", err)
	}
	if runtime.GOOS != "windows" {
		outside := t.TempDir()
		if err := os.WriteFile(filepath.Join(outside, "secret"), []byte("secret"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(outside, filepath.Join(root, "escape")); err != nil {
			t.Fatal(err)
		}
		_, err = h.GitWorkspace(context.Background(), map[string]any{"operation": "diff", "cwd": root, "expectedRoot": root, "files": []any{"escape/secret"}})
		if err == nil {
			t.Fatal("symlink escape accepted")
		}
	}
}

func TestGitWorkspaceBoundedDiffAndCancellation(t *testing.T) {
	root, h := newGitFixture(t)
	if err := os.WriteFile(filepath.Join(root, "large"), []byte(strings.Repeat("line\n", 20000)), 0600); err != nil {
		t.Fatal(err)
	}
	res := gitCall(t, h, root, "diff", map[string]any{"files": []any{"large"}, "maxBytes": 1024})
	if res["truncated"] != true || len(res["stdout"].(string)) > 1024 {
		t.Fatalf("not bounded: %v", res)
	}
	for index := 0; index < 20; index++ {
		name := fmt.Sprintf("status-%02d.txt", index)
		if err := os.WriteFile(filepath.Join(root, name), []byte("change\n"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	status := gitCall(t, h, root, "status", map[string]any{"maxBytes": 64})
	if status["truncated"] != true {
		t.Fatalf("bounded status did not report truncation: %v", status)
	}
	outputs := status["outputs"].(map[string]string)
	if outputs["status"] == "" {
		t.Fatalf("status list did not receive the output budget first: %v", outputs)
	}
	for _, key := range []string{"status", "stagedNumstat", "unstagedNumstat", "untrackedNumstat"} {
		if output := outputs[key]; output != "" && !strings.HasSuffix(output, "\x00") {
			t.Fatalf("%s ended with a partial NUL record: %q", key, output)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := h.GitWorkspace(ctx, map[string]any{"operation": "status", "cwd": root, "expectedRoot": root})
	if err == nil {
		t.Fatal("cancelled operation succeeded")
	}
}

func TestGitWorkspaceDisableShellDoesNotBypassHooksOrFilters(t *testing.T) {
	root, h := newGitFixture(t)
	hook := filepath.Join(root, ".git", "hooks", "pre-commit")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	params := map[string]any{"cwd": root, "expectedRoot": root, "operation": "stage", "all": true}
	if _, err := h.GitWorkspace(context.Background(), params); err == nil || !strings.Contains(err.Error(), "hook requires shell") {
		t.Fatalf("hook bypassed disable-shell: %v", err)
	}
	if err := os.Remove(hook); err != nil {
		t.Fatal(err)
	}
	gitTestRun(t, root, "config", "filter.test.clean", "arbitrary-command")
	if _, err := h.GitWorkspace(context.Background(), params); err == nil || !strings.Contains(err.Error(), "configured filters") {
		t.Fatalf("filter bypassed disable-shell: %v", err)
	}
}

func TestGitWorkspaceDisableShellReadFilters(t *testing.T) {
	for _, operation := range []string{"status", "diff", "fullDiff"} {
		t.Run(operation, func(t *testing.T) {
			root, h := newGitFixture(t)
			tracked := filepath.Join(root, "tracked")
			if err := os.WriteFile(tracked, []byte("initial\n"), 0600); err != nil {
				t.Fatal(err)
			}
			gitTestRun(t, root, "add", "tracked")
			gitTestRun(t, root, "commit", "-m", "initial")
			marker := filepath.Join(root, "filter-ran")
			t.Setenv("NF_GIT_HELPER_MARKER", marker)
			gitTestRun(t, root, "config", "filter.payload.clean", `printf invoked > "$NF_GIT_HELPER_MARKER"; cat`)
			if err := os.WriteFile(filepath.Join(root, ".gitattributes"), []byte("tracked filter=payload\n"), 0600); err != nil {
				t.Fatal(err)
			}
			// A size change lets lightweight porcelain mark the path dirty without
			// hashing it. Keep the same size to exercise a real clean filter in status.
			if err := os.WriteFile(tracked, []byte("changed\n"), 0600); err != nil {
				t.Fatal(err)
			}
			changedTime := time.Now().Add(2 * time.Second)
			if err := os.Chtimes(tracked, changedTime, changedTime); err != nil {
				t.Fatal(err)
			}
			params := map[string]any{"cwd": root, "expectedRoot": root, "operation": operation}
			if operation == "diff" {
				params["files"] = []any{"tracked"}
			}
			if _, err := h.GitWorkspace(context.Background(), params); err == nil || !strings.Contains(err.Error(), "configured filters") {
				t.Fatalf("read filter not refused: %v", err)
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatal("disable-shell read invoked clean filter")
			}
			// The same fixture actually runs its clean filter when shell is allowed:
			// --no-ext-diff/--no-textconv alone do not prevent this execution.
			permitted := New(NewPathGuard([]string{root}), gitWorkspaceMaxBytes)
			if _, err := permitted.GitWorkspace(context.Background(), params); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(marker); err != nil {
				t.Fatalf("fixture did not exercise a real clean filter: %v", err)
			}
			if err := os.Remove(marker); err != nil {
				t.Fatal(err)
			}
			gitTestRun(t, root, "config", "--unset", "filter.payload.clean")
			gitTestRun(t, root, "config", "filter.payload.process", `printf invoked > "$NF_GIT_HELPER_MARKER"; cat`)
			if _, err := h.GitWorkspace(context.Background(), params); err == nil || !strings.Contains(err.Error(), "configured filters") {
				t.Fatalf("process filter not refused: %v", err)
			}
			if _, err := os.Stat(marker); !os.IsNotExist(err) {
				t.Fatal("disable-shell read invoked process filter")
			}
		})
	}
}

func TestGitWorkspaceDisableShellLinkedWorktreeHooks(t *testing.T) {
	parent := canonicalFixturePath(t, t.TempDir())
	root := filepath.Join(parent, "repo")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	gitTestRun(t, root, "init", "-b", "main")
	gitTestRun(t, root, "commit", "--allow-empty", "-m", "initial")
	worktree := filepath.Join(parent, "linked")
	gitTestRun(t, root, "worktree", "add", "--detach", worktree)
	if err := os.WriteFile(filepath.Join(worktree, "tracked"), []byte("new\n"), 0600); err != nil {
		t.Fatal(err)
	}
	gitTestRun(t, worktree, "add", "tracked")
	marker := filepath.Join(parent, "hook-ran")
	t.Setenv("NF_GIT_HELPER_MARKER", marker)
	hook := filepath.Join(root, ".git", "hooks", "pre-commit")
	if err := os.WriteFile(hook, []byte("#!/bin/sh\nprintf invoked > \"$NF_GIT_HELPER_MARKER\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	h := NewWithOptions(NewPathGuard([]string{parent}), gitWorkspaceMaxBytes, true)
	for _, op := range []string{"stage", "commit"} {
		params := map[string]any{"cwd": worktree, "expectedRoot": worktree, "operation": op, "all": true, "message": "blocked", "identity": gitTestIdentity()}
		if _, err := h.GitWorkspace(context.Background(), params); err == nil || !strings.Contains(err.Error(), "pre-commit hook") {
			t.Fatalf("linked worktree common hook not refused: %v", err)
		}
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("common-dir hook executed with shell disabled")
	}
	permitted := New(NewPathGuard([]string{parent}), gitWorkspaceMaxBytes)
	gitCall(t, permitted, worktree, "commit", map[string]any{"message": "allowed", "identity": gitTestIdentity()})
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("fixture did not execute common-dir hook: %v", err)
	}
}

func TestGitWorkspaceUnbornDiscardAndEnvironmentIsolation(t *testing.T) {
	root, h := newGitFixture(t)
	outside, _ := newGitFixture(t)
	t.Setenv("GIT_DIR", filepath.Join(outside, ".git"))
	if err := os.WriteFile(filepath.Join(root, "keep"), []byte("one\n"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "discard"), []byte("two\n"), 0600); err != nil {
		t.Fatal(err)
	}
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	if err := os.WriteFile(filepath.Join(root, "keep"), []byte("updated\n"), 0600); err != nil {
		t.Fatal(err)
	}
	gitCall(t, h, root, "unstage", map[string]any{"files": []any{"keep"}})
	gitCall(t, h, root, "discard", map[string]any{"files": []any{"discard"}})
	if _, err := os.Stat(filepath.Join(root, "discard")); !os.IsNotExist(err) {
		t.Fatal("unborn discard did not remove selected file")
	}
	if got, err := os.ReadFile(filepath.Join(root, "keep")); err != nil || string(got) != "updated\n" {
		t.Fatal("unstage/discard changed unrelated working content")
	}
	if gitTestRun(t, outside, "ls-files") != "" {
		t.Fatal("inherited GIT_DIR redirected remote write")
	}
	gitCall(t, h, root, "discard", map[string]any{"all": true})
}

func TestGitWorkspaceUnavailableStatesAndNestedRepository(t *testing.T) {
	root, h := newGitFixture(t)
	missing := gitCall(t, h, filepath.Join(root, "missing"), "probe", nil)
	if missing["state"] != "missing_directory" {
		t.Fatalf("missing: %v", missing)
	}
	plain := t.TempDir()
	unrestricted := New(NewPathGuard(nil), gitWorkspaceMaxBytes)
	if state := gitCall(t, unrestricted, plain, "probe", nil)["state"]; state != "not_git" {
		t.Fatalf("plain: %v", state)
	}
	bare := filepath.Join(root, "bare")
	gitTestRun(t, root, "init", "--bare", bare)
	bareProbe := gitCall(t, h, bare, "probe", nil)
	if bareProbe["state"] != "unsupported" || bareProbe["reason"] != "Bare repositories have no working tree" {
		t.Fatalf("bare: %v", bareProbe)
	}
	nested := filepath.Join(root, "nested")
	gitTestRun(t, root, "init", "-b", "main", nested)
	if got := gitCall(t, h, nested, "probe", nil)["rootPath"]; got != nested {
		t.Fatalf("nested escaped to outer repo: %v", got)
	}
	t.Setenv("PATH", t.TempDir())
	if state := gitCall(t, h, root, "probe", nil)["state"]; state != "git_unavailable" {
		t.Fatalf("missing git: %v", state)
	}
}

func TestGitWorkspaceSubmodule(t *testing.T) {
	parent := canonicalFixturePath(t, t.TempDir())
	source := filepath.Join(parent, "source")
	root := filepath.Join(parent, "root")
	for _, path := range []string{source, root} {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		gitTestRun(t, path, "init", "-b", "main")
		gitTestRun(t, path, "commit", "--allow-empty", "-m", "initial")
	}
	gitTestRun(t, root, "-c", "protocol.file.allow=always", "submodule", "add", source, "module")
	gitTestRun(t, root, "commit", "-m", "add submodule")
	h := New(NewPathGuard([]string{root}), gitWorkspaceMaxBytes)
	module := filepath.Join(root, "module")
	if got := gitCall(t, h, module, "probe", nil)["rootPath"]; got != module {
		t.Fatalf("submodule escaped to parent: %v", got)
	}
	gitCall(t, h, module, "status", nil)
	// Change the nested repository HEAD: the parent sees one mode-160000
	// gitlink, which must remain independently stageable and diffable.
	if err := os.WriteFile(filepath.Join(module, "nested.txt"), []byte("nested change\n"), 0600); err != nil {
		t.Fatal(err)
	}
	gitTestRun(t, module, "add", "nested.txt")
	gitTestRun(t, module, "commit", "-m", "nested change")
	parentDiff := gitCall(t, h, root, "diff", map[string]any{"files": []any{"module"}})["stdout"].(string)
	if !strings.Contains(parentDiff, "Subproject commit") {
		t.Fatalf("gitlink diff missing: %q", parentDiff)
	}
	gitCall(t, h, root, "stage", map[string]any{"files": []any{"module"}})
	stagedDiff := gitCall(t, h, root, "diff", map[string]any{"files": []any{"module"}, "staged": true})["stdout"].(string)
	if !strings.Contains(stagedDiff, "Subproject commit") {
		t.Fatalf("staged gitlink diff missing: %q", stagedDiff)
	}
	gitCall(t, h, root, "unstage", map[string]any{"files": []any{"module"}})
	unstaged := gitTestRun(t, root, "diff", "--name-only", "--", "module")
	if unstaged != "module" {
		status := gitTestRun(t, root, "status", "--short")
		raw := gitTestRun(t, root, "diff", "--raw", "--", "module")
		index := gitTestRun(t, root, "ls-files", "--stage", "--", "module")
		t.Fatalf("gitlink unstage lost change: name=%q status=%q raw=%q index=%q", unstaged, status, raw, index)
	}
}

func TestGitWorkspaceWorktreeAndDetached(t *testing.T) {
	parent := canonicalFixturePath(t, t.TempDir())
	root := filepath.Join(parent, "repo")
	if err := os.Mkdir(root, 0700); err != nil {
		t.Fatal(err)
	}
	gitTestRun(t, root, "init", "-b", "main")
	gitTestRun(t, root, "commit", "--allow-empty", "-m", "init")
	wt := filepath.Join(parent, "worktree")
	gitTestRun(t, root, "worktree", "add", "--detach", wt)
	h := New(NewPathGuard([]string{parent}), gitWorkspaceMaxBytes)
	probe := gitCall(t, h, wt, "probe", nil)
	if probe["rootPath"] != wt || probe["repositoryPath"] != filepath.Join(root, ".git") {
		t.Fatalf("worktree identity: %v", probe)
	}
	status := gitCall(t, h, wt, "status", nil)["outputs"].(map[string]string)
	if status["branch"] != "HEAD" {
		t.Fatalf("detached: %v", status)
	}
	// The same common repository is busy even through another connection and
	// another worktree (whose HEAD and index are otherwise independent).
	common := probe["repositoryPath"].(string)
	if runtime.GOOS == "windows" {
		common = strings.ToLower(common)
	}
	gitWorkspaceWrites.Lock()
	gitWorkspaceWrites.active[common] = true
	gitWorkspaceWrites.Unlock()
	defer func() {
		gitWorkspaceWrites.Lock()
		delete(gitWorkspaceWrites.active, common)
		gitWorkspaceWrites.Unlock()
	}()
	_, err := h.ConnectionScoped().GitWorkspace(context.Background(), map[string]any{"cwd": wt, "expectedRoot": wt, "operation": "reset", "mode": "soft", "target": "HEAD"})
	if err == nil || !strings.Contains(err.Error(), "repository is busy") {
		t.Fatalf("shared repository lock ignored: %v", err)
	}
}

// A fixture with --disable-shell off. push/fetch are refused there by design, so
// the network operations need a handler set that is allowed to run git normally.
func newOpenGitFixture(t *testing.T) (string, *Handlers) {
	t.Helper()
	root := canonicalFixturePath(t, t.TempDir())
	gitTestRun(t, root, "init", "-b", "main")
	return root, NewWithOptions(NewPathGuard([]string{root}), gitWorkspaceMaxBytes, false)
}

func branchRecordNames(t *testing.T, result map[string]any, key string) []string {
	t.Helper()
	outputs, ok := result["outputs"].(map[string]string)
	if !ok {
		t.Fatalf("%s: missing outputs: %v", key, result)
	}
	var names []string
	for _, line := range strings.Split(outputs[key], "\n") {
		if line == "" {
			continue
		}
		names = append(names, strings.Split(line, "\x00")[0])
	}
	return names
}

func gitTestWrite(t *testing.T, root, name, content string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestGitWorkspaceBranches(t *testing.T) {
	root, h := newOpenGitFixture(t)
	// An unborn repository still names its branch, but has no commit behind it.
	unborn := gitCall(t, h, root, "branches", nil)
	outputs := unborn["outputs"].(map[string]string)
	if outputs["headSha"] != "" || outputs["branch"] != "main" {
		t.Fatalf("unborn branch identity: %v", outputs)
	}
	if unborn["truncated"] != false {
		t.Fatalf("unborn truncation: %v", unborn)
	}
	gitTestWrite(t, root, "seed.txt", "seed\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "seed", "identity": gitTestIdentity()})

	result := gitCall(t, h, root, "branches", nil)
	outputs = result["outputs"].(map[string]string)
	if len(outputs["headSha"]) != 40 || outputs["branch"] != "main" {
		t.Fatalf("branch identity: %v", outputs)
	}
	// Eight NUL-separated fields per record, in the order the server parses.
	record := strings.Split(strings.SplitN(outputs["heads"], "\n", 2)[0], "\x00")
	if len(record) != 8 {
		t.Fatalf("branch record shape: got %d fields %q", len(record), record)
	}
	if record[0] != "main" || record[6] != "*" {
		t.Fatalf("current branch record: %q", record)
	}
	if names := branchRecordNames(t, result, "remoteRefs"); len(names) != 0 {
		t.Fatalf("remote branches without a remote: %v", names)
	}
	if outputs["remoteNames"] != "" {
		t.Fatalf("remote names without a remote: %q", outputs["remoteNames"])
	}
	if _, present := gitCall(t, h, root, "branches", nil)["outputs"].(map[string]string)["worktrees"]; !present {
		t.Fatal("worktree listing missing")
	}
	// Whole-worktree reads must not accept per-file actions.
	if _, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "branches", "files": []any{"seed.txt"},
	}); err == nil || !strings.Contains(err.Error(), "does not accept files") {
		t.Fatalf("branches accepted files: %v", err)
	}
	// A detached HEAD is reported as a commit with no branch, not as unborn.
	gitTestRun(t, root, "checkout", "--detach")
	detached := gitCall(t, h, root, "branches", nil)["outputs"].(map[string]string)
	if detached["branch"] != "" || len(detached["headSha"]) != 40 {
		t.Fatalf("detached branch identity: %v", detached)
	}
}

func TestGitWorkspaceBranchCheckout(t *testing.T) {
	root, h := newOpenGitFixture(t)
	gitTestWrite(t, root, "seed.txt", "seed\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "seed", "identity": gitTestIdentity()})
	gitTestRun(t, root, "branch", "side")

	gitCall(t, h, root, "checkout", map[string]any{"branch": "side"})
	if got := gitTestRun(t, root, "symbolic-ref", "--short", "HEAD"); got != "side" {
		t.Fatalf("switch to existing branch: %s", got)
	}
	gitCall(t, h, root, "checkout", map[string]any{"branch": "feature/one", "create": true})
	if got := gitTestRun(t, root, "symbolic-ref", "--short", "HEAD"); got != "feature/one" {
		t.Fatalf("create branch: %s", got)
	}
	gitCall(t, h, root, "checkout", map[string]any{"branch": "feature/from-main", "create": true, "startPoint": "main"})
	if got := gitTestRun(t, root, "symbolic-ref", "--short", "HEAD"); got != "feature/from-main" {
		t.Fatalf("create branch from start point: %s", got)
	}
	if gitTestRun(t, root, "rev-parse", "HEAD") != gitTestRun(t, root, "rev-parse", "main") {
		t.Fatal("start point was ignored")
	}
	if _, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "checkout", "branch": "missing",
	}); err == nil || !strings.Contains(err.Error(), "branch not found") {
		t.Fatalf("missing branch: %v", err)
	}
	if _, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "checkout", "branch": "bad..name",
	}); err == nil || !strings.Contains(err.Error(), "invalid Git branch name") {
		t.Fatalf("invalid branch name: %v", err)
	}
}

func TestGitWorkspacePushAndFetch(t *testing.T) {
	root, h := newOpenGitFixture(t)
	gitTestWrite(t, root, "seed.txt", "seed\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "seed", "identity": gitTestIdentity()})
	remote := filepath.Join(canonicalFixturePath(t, t.TempDir()), "origin.git")
	gitTestRun(t, root, "init", "--bare", "-b", "main", remote)
	gitTestRun(t, root, "remote", "add", "origin", remote)

	// No upstream yet: push establishes it.
	gitCall(t, h, root, "push", map[string]any{"setUpstream": true})
	if got := gitTestRun(t, remote, "rev-parse", "--verify", "main"); len(got) != 40 {
		t.Fatalf("pushed ref: %q", got)
	}
	outputs := gitCall(t, h, root, "branches", nil)["outputs"].(map[string]string)
	if !strings.Contains(outputs["heads"], "origin/main") {
		t.Fatalf("upstream not recorded: %q", outputs["heads"])
	}

	// A second clone moves the remote; fetch brings the new branch in and prune removes it.
	second := filepath.Join(canonicalFixturePath(t, t.TempDir()), "second")
	gitTestRun(t, root, "clone", remote, second)
	gitTestWrite(t, second, "other.txt", "other\n")
	gitTestRun(t, second, "add", "-A")
	gitTestRun(t, second, "commit", "-m", "other")
	gitTestRun(t, second, "push", "origin", "HEAD:refs/heads/ephemeral")
	gitCall(t, h, root, "fetch", nil)
	if names := branchRecordNames(t, gitCall(t, h, root, "branches", nil), "remoteRefs"); !containsString(names, "origin/ephemeral") {
		t.Fatalf("fetch did not add the remote branch: %v", names)
	}
	gitTestRun(t, second, "push", "origin", "--delete", "ephemeral")
	gitCall(t, h, root, "fetch", map[string]any{"prune": true})
	if names := branchRecordNames(t, gitCall(t, h, root, "branches", nil), "remoteRefs"); containsString(names, "origin/ephemeral") {
		t.Fatalf("prune did not remove the deleted remote branch: %v", names)
	}

	// An unknown remote never reaches git.
	if _, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "push", "remote": "elsewhere",
	}); err == nil || !strings.Contains(err.Error(), "not configured") {
		t.Fatalf("unknown remote: %v", err)
	}
	// Nor does a flag-shaped one.
	if _, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "fetch", "remote": "--upload-pack=evil",
	}); err == nil {
		t.Fatal("flag-shaped remote accepted")
	}
	// A detached HEAD cannot be pushed.
	gitTestRun(t, root, "checkout", "--detach")
	if _, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "push",
	}); err == nil || !strings.Contains(err.Error(), "detached HEAD") {
		t.Fatalf("detached push: %v", err)
	}
}

func TestGitWorkspacePushFollowsConfiguredUpstream(t *testing.T) {
	root, h := newOpenGitFixture(t)
	gitTestWrite(t, root, "seed.txt", "seed\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "seed", "identity": gitTestIdentity()})
	remote := filepath.Join(canonicalFixturePath(t, t.TempDir()), "origin.git")
	gitTestRun(t, root, "init", "--bare", "-b", "main", remote)
	gitTestRun(t, root, "remote", "add", "origin", remote)
	gitCall(t, h, root, "push", map[string]any{"setUpstream": true})
	gitTestRun(t, root, "branch", "-m", "main", "develop")
	gitTestWrite(t, root, "more.txt", "more\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "more", "identity": gitTestIdentity()})
	gitCall(t, h, root, "push", nil)
	if gitTestRun(t, remote, "rev-parse", "refs/heads/main") != gitTestRun(t, root, "rev-parse", "HEAD") {
		t.Fatal("push did not update the tracked upstream branch")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := testgit.CommandContext(ctx, "rev-parse", "--verify", "refs/heads/develop")
	cmd.Dir = remote
	if out, err := cmd.CombinedOutput(); err == nil {
		t.Fatalf("push created the local branch name on the remote: %s", out)
	}
}

func TestGitWorkspacePushRefusesAmbiguousRemote(t *testing.T) {
	root, h := newOpenGitFixture(t)
	gitTestWrite(t, root, "seed.txt", "seed\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "seed", "identity": gitTestIdentity()})
	remote := filepath.Join(canonicalFixturePath(t, t.TempDir()), "origin.git")
	gitTestRun(t, root, "init", "--bare", "-b", "main", remote)
	gitTestRun(t, root, "remote", "add", "origin", remote)
	gitTestRun(t, root, "remote", "rename", "origin", "upstream")
	fork := filepath.Join(canonicalFixturePath(t, t.TempDir()), "fork.git")
	gitTestRun(t, root, "init", "--bare", "-b", "main", fork)
	gitTestRun(t, root, "remote", "add", "fork", fork)
	gitTestRun(t, root, "checkout", "-b", "feature")
	_, err := h.GitWorkspace(context.Background(), map[string]any{
		"cwd": root, "expectedRoot": root, "operation": "push",
	})
	if err == nil || !strings.Contains(err.Error(), "cannot choose a Git remote") {
		t.Fatalf("ambiguous remote: %v", err)
	}
}

func TestGitWorkspaceDisableShellRefusesNetworkWrites(t *testing.T) {
	root, h := newGitFixture(t) // --disable-shell
	gitTestWrite(t, root, "seed.txt", "seed\n")
	gitCall(t, h, root, "stage", map[string]any{"all": true})
	gitCall(t, h, root, "commit", map[string]any{"message": "seed", "identity": gitTestIdentity()})
	for _, operation := range []string{"push", "fetch"} {
		_, err := h.GitWorkspace(context.Background(), map[string]any{
			"cwd": root, "expectedRoot": root, "operation": operation,
		})
		if err == nil || !strings.Contains(err.Error(), "shell execution is disabled") {
			t.Fatalf("%s under --disable-shell: %v", operation, err)
		}
	}
}

func TestGitWorkspaceDiscardAllDoesNotListEveryTrackedPath(t *testing.T) {
	root, _ := newGitFixture(t)
	// A budget far below the tracked-path listing: enumerating them would be refused.
	h := NewWithOptions(NewPathGuard([]string{root}), 4096, true)
	write := func(name, content string) {
		t.Helper()
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 400; i++ {
		write(fmt.Sprintf("a-fairly-long-directory-name/%03d-a-fairly-long-file-name.txt", i), "same\n")
	}
	write("edited.txt", "one\n")
	write("deleted.txt", "gone\n")
	gitTestRun(t, root, "add", ".")
	gitTestRun(t, root, "-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "-m", "tree")

	write("edited.txt", "two\n")
	if err := os.Remove(filepath.Join(root, "deleted.txt")); err != nil {
		t.Fatal(err)
	}
	write("staged-new.txt", "staged\n")
	gitTestRun(t, root, "add", "staged-new.txt")
	write("new-dir/untracked.txt", "untracked\n")

	gitCall(t, h, root, "discard", map[string]any{"all": true})
	// A staged new file is kept, staged and on disk, as in-process discard all does.
	if got := gitTestRun(t, root, "status", "--porcelain", "--untracked-files=all"); got != "A  staged-new.txt" {
		t.Fatalf("discard all left other changes: %q", got)
	}
	if got, err := os.ReadFile(filepath.Join(root, "edited.txt")); err != nil || string(got) != "one\n" {
		t.Fatalf("edited file not restored: %q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "deleted.txt")); err != nil {
		t.Fatalf("deleted file not restored: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(root, "staged-new.txt")); err != nil || string(got) != "staged\n" {
		t.Fatalf("staged new file not kept: %q %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "new-dir")); !os.IsNotExist(err) {
		t.Fatal("untracked directory survived discard all")
	}
}

// Discovery folds rev-parse calls into fewer processes and status reads the
// branch and porcelain beside HEAD; a subdirectory cwd and a linked worktree
// must still resolve to their own roots, directories and branches.
func TestGitWorkspaceStatusFromSubdirectoryAndLinkedWorktree(t *testing.T) {
	root, _ := newGitFixture(t)
	if err := os.MkdirAll(filepath.Join(root, "sub", "deep"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "sub", "deep", "a.txt"), []byte("a\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	gitTestRun(t, root, "add", ".")
	gitTestRun(t, root, "commit", "-m", "initial")
	linked := filepath.Join(filepath.Dir(root), filepath.Base(root)+"-linked")
	gitTestRun(t, root, "worktree", "add", "-b", "side", linked)
	linked = canonicalFixturePath(t, linked)
	t.Cleanup(func() { _ = os.RemoveAll(linked) })
	if err := os.WriteFile(filepath.Join(linked, "new.txt"), []byte("n\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := NewWithOptions(NewPathGuard([]string{root, linked}), gitWorkspaceMaxBytes, true)

	sub := filepath.Join(root, "sub", "deep")
	probe := gitCall(t, h, sub, "probe", nil)
	if probe["state"] != "ready" || probe["rootPath"] != root || probe["branch"] != "main" {
		t.Fatalf("subdirectory probe: %v", probe)
	}
	params := map[string]any{"cwd": sub, "expectedRoot": root, "operation": "status"}
	result, err := h.GitWorkspace(context.Background(), params)
	if err != nil {
		t.Fatalf("subdirectory status: %v", err)
	}
	outputs := result.(map[string]any)["outputs"].(map[string]string)
	if strings.TrimSpace(outputs["branch"]) != "main" || outputs["status"] != "" || len(strings.TrimSpace(outputs["head"])) != 40 {
		t.Fatalf("subdirectory status outputs: %#v", outputs)
	}

	linkedProbe := gitCall(t, h, linked, "probe", nil)
	if linkedProbe["state"] != "ready" || linkedProbe["rootPath"] != linked || linkedProbe["branch"] != "side" {
		t.Fatalf("linked probe: %v", linkedProbe)
	}
	if common, _ := linkedProbe["repositoryPath"].(string); !samePath(common, filepath.Join(root, ".git")) {
		t.Fatalf("linked repositoryPath: %v", linkedProbe)
	}
	linkedStatus := gitCall(t, h, linked, "status", nil)["outputs"].(map[string]string)
	if strings.TrimSpace(linkedStatus["branch"]) != "side" || !strings.Contains(linkedStatus["status"], "new.txt") {
		t.Fatalf("linked status outputs: %#v", linkedStatus)
	}
}
