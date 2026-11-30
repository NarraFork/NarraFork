//go:build linux || darwin

package handlers

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// processGone: no such process, or a zombie nobody has reaped yet (PID 1 in a
// container may never reap it). Either way it no longer runs.
func processGone(pid int) bool {
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	state := strings.TrimSpace(string(out))
	return err != nil || state == "" || strings.HasPrefix(state, "Z")
}

// Closing a terminal stops a job the shell put in its own process group even
// when it ignores the hangup (`nohup cmd &` with job control), on Linux and on
// macOS (named so the native macOS CI job runs it).
func TestDarwinAndLinuxPtyKillStopsHangupResistantJobs(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	m := newStoredManager(t, dir)
	t.Cleanup(m.Shutdown)
	pidFile := filepath.Join(root, "job.pid")
	openSession(t, m, root, "term", "pty",
		`set -m; nohup sh -c 'trap "" HUP; sleep 300' >/dev/null 2>&1 & echo $! > `+pidFile+`; wait`, 0)
	var job int
	deadline := time.Now().Add(5 * time.Second)
	for job == 0 && time.Now().Before(deadline) {
		raw, _ := os.ReadFile(pidFile)
		job, _ = strconv.Atoi(strings.TrimSpace(string(raw)))
		time.Sleep(20 * time.Millisecond)
	}
	if job == 0 || processGone(job) {
		t.Fatalf("the background job did not start (pid %d)", job)
	}
	if err := m.Kill("term", false); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(5 * time.Second)
	for !processGone(job) {
		if time.Now().After(deadline) {
			t.Fatalf("job %d survived closing its terminal", job)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// With freshEnv the caller's environment replaces the executor's: a variable the
// executor has but the caller no longer sends does not reach the shell.
func TestPtySessionWithFreshEnvGetsOnlyTheCallersEnvironment(t *testing.T) {
	t.Setenv("NF_EXECUTOR_ONLY", "stale")
	root, dir := t.TempDir(), t.TempDir()
	m := newStoredManager(t, dir)
	t.Cleanup(m.Shutdown)
	h := New(NewPathGuard([]string{root}), 1<<20)
	h.SetSessionManager(m)
	for _, fresh := range []bool{false, true} {
		id := "env-" + strconv.FormatBool(fresh)
		if _, err := h.SessionOpen(map[string]any{
			"sessionId": id, "kind": "pty", "cwd": root, "freshEnv": fresh,
			"cmd": []any{"/bin/sh", "-c", `echo "[$NF_EXECUTOR_ONLY][$NF_FROM_CALLER]"`},
			"env": map[string]any{"NF_FROM_CALLER": "sent"},
		}); err != nil {
			t.Fatal(err)
		}
		text, _ := attachUntilEnd(t, m, id)
		want := "[stale][sent]"
		if fresh {
			want = "[][sent]"
		}
		if !strings.Contains(text, want) {
			t.Fatalf("freshEnv %v: %q, want %q", fresh, text, want)
		}
	}
}

// An exec session runs the caller's argv when given one, instead of the login
// shell's -c with command.
func TestExecSessionRunsTheCallersArgv(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	m := newStoredManager(t, dir)
	t.Cleanup(m.Shutdown)
	h := New(NewPathGuard([]string{root}), 1<<20)
	h.SetSessionManager(m)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "argv", "kind": "exec", "cwd": root,
		"cmd": []any{"/bin/sh", "-c", `echo "argv:$0" "$1"`, "named", "second"},
	}); err != nil {
		t.Fatal(err)
	}
	if text, result := attachUntilEnd(t, m, "argv"); text != "argv:named second\n" || result.ExitCode != 0 {
		t.Fatalf("argv exec = %+v %q", result, text)
	}
	if _, err := h.SessionOpen(map[string]any{"sessionId": "none", "kind": "exec", "cwd": root}); err == nil {
		t.Fatal("an exec session without cmd or command must be refused")
	}
}

func TestExecSessionWithExactEnvGetsNothingTheCallerLeftOut(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	m := newStoredManager(t, dir)
	t.Cleanup(m.Shutdown)
	h := New(NewPathGuard([]string{root}), 1<<20)
	h.SetSessionManager(m)
	t.Setenv("LANG", "executor-lang")
	for id, fresh := range map[string]bool{"exact": false, "exact-fresh": true} {
		if _, err := h.SessionOpen(map[string]any{
			"sessionId": id, "kind": "exec", "cwd": root,
			"cmd":      []any{"/usr/bin/env"},
			"env":      map[string]any{"ONLY": "from-caller"},
			"freshEnv": fresh, "exactEnv": true,
		}); err != nil {
			t.Fatal(err)
		}
		if text, result := attachUntilEnd(t, m, id); text != "ONLY=from-caller\n" || result.ExitCode != 0 {
			t.Fatalf("exactEnv (freshEnv %v) = %+v %q", fresh, result, text)
		}
	}
}
