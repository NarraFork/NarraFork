package handlers

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"testing"
	"time"
)

// TestDiagGitSpawnTiming is a temporary measurement, run only with NF_GIT_SPAWN_DIAG=1.
func TestDiagGitSpawnTiming(t *testing.T) {
	if os.Getenv("NF_GIT_SPAWN_DIAG") != "1" {
		t.Skip("diagnostic")
	}
	root := canonicalFixturePath(t, t.TempDir())
	setup := func(args ...string) {
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("setup git %v: %v: %s", args, err, out)
		}
	}
	setupStart := time.Now()
	setup("init", "-b", "main")
	setup("config", "user.name", "Diag")
	setup("config", "user.email", "diag@example.invalid")
	setup("config", "core.autocrlf", "false")
	for dir := 0; dir < 40; dir++ {
		_ = os.MkdirAll(filepath.Join(root, fmt.Sprintf("d%d", dir)), 0o755)
		for file := 0; file < 50; file++ {
			_ = os.WriteFile(filepath.Join(root, fmt.Sprintf("d%d", dir), fmt.Sprintf("f%d.txt", file)), []byte(fmt.Sprintf("line %d/%d\n", dir, file)), 0o600)
		}
	}
	addStart := time.Now()
	setup("add", ".")
	fmt.Printf("DIAG setup: write %v, git add %v\n", addStart.Sub(setupStart), time.Since(addStart))
	setup("commit", "-q", "-m", "tree")
	for file := 0; file < 50; file++ {
		_ = os.WriteFile(filepath.Join(root, fmt.Sprintf("d%d", file%40), fmt.Sprintf("f%d.txt", file)), []byte("edited\n"), 0o600)
	}

	const rounds = 15
	report := func(name string, f func()) {
		times := make([]float64, 0, rounds)
		f() // warm-up
		for i := 0; i < rounds; i++ {
			start := time.Now()
			f()
			times = append(times, float64(time.Since(start).Microseconds())/1000)
		}
		sort.Float64s(times)
		fmt.Printf("DIAG %-44s p50 %8.1f ms  min %8.1f ms\n", name, times[len(times)/2], times[0])
	}
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("DIAG git at %s; PATH has %d bytes\n", gitPath, len(os.Getenv("PATH")))
	spawn := func(program string, env []string, args ...string) func() {
		return func() {
			cmd := exec.Command(program, args...)
			cmd.Dir, cmd.Env = root, env
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%v: %s", err, out)
			}
		}
	}
	workspaceEnv := gitWorkspaceEnv(nil)
	report("LookPath(git)", func() { _, _ = exec.LookPath("git") })
	report("git --version, inherited env", spawn("git", nil, "--version"))
	report("git --version, workspace env", spawn("git", workspaceEnv, "--version"))
	report("abs git --version, workspace env", spawn(gitPath, workspaceEnv, "--version"))
	report("git rev-parse --show-toplevel", spawn("git", workspaceEnv, "rev-parse", "--show-toplevel"))
	report("git rev-parse 4 flags in one", spawn("git", workspaceEnv, "rev-parse", "--is-bare-repository", "--show-toplevel", "--git-common-dir", "--git-dir"))
	report("git status (porcelain, all untracked)", spawn("git", workspaceEnv, "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"))
	g := &workspaceGit{ctx: context.Background(), root: root, remaining: 1 << 20, env: workspaceEnv}
	report("workspaceGit.run rev-parse HEAD", func() { _, _, _ = g.run("rev-parse", "--verify", "--quiet", "HEAD") })
	report("workspaceGit.runStatus", func() { g.remaining = 1 << 20; _, _ = g.runStatus() })
	h := NewWithOptions(NewPathGuard([]string{root}), gitWorkspaceMaxBytes, false)
	report("GitWorkspace probe", func() { gitCall(t, h, root, "probe", nil) })
	report("GitWorkspace status", func() { gitCall(t, h, root, "status", nil) })
	hShell := NewWithOptions(NewPathGuard([]string{root}), gitWorkspaceMaxBytes, true)
	report("GitWorkspace status, disableShell", func() { gitCall(t, hShell, root, "status", nil) })
	report("guard.CheckExisting(root)", func() { _, _ = h.guard.CheckExisting(root) })
}
