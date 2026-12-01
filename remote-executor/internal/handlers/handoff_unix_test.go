//go:build linux || darwin

package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/narrafork/remote-executor/internal/session"
)

/*
Handing sessions to a new executor image. A real handoff ends in execve; here
the "new image" is a second manager in the same process, which adopts the same
descriptors and pids (still this process's children). What is checked is what
the exec must preserve: every output byte exactly once, the exit code, and an
exit that happens while the old image is frozen.
*/

func newStoredManager(t *testing.T, dir string) *session.Manager {
	t.Helper()
	st, err := session.NewDiskStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	m := session.NewManager(session.DefaultLimits())
	if err := m.UseStore(st); err != nil {
		t.Fatal(err)
	}
	return m
}

func openSession(t *testing.T, m *session.Manager, root, id, kind, command string, timeout time.Duration) {
	t.Helper()
	h := New(NewPathGuard([]string{root}), 1<<20)
	h.SetSessionManager(m)
	params := map[string]any{"sessionId": id, "kind": kind, "cwd": root}
	if kind == "exec" {
		params["command"] = command
		if timeout > 0 {
			params["timeoutMs"] = float64(timeout.Milliseconds())
		}
	} else {
		params["cmd"] = []any{"/bin/sh", "-c", command}
	}
	if _, err := h.SessionOpen(params); err != nil {
		t.Fatal(err)
	}
}

func attachUntilEnd(t *testing.T, m *session.Manager, id string) (string, session.AttachResult) {
	t.Helper()
	var mu sync.Mutex
	var out strings.Builder
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	result, err := m.Attach(ctx, id, 0, func(ch string, chunk []byte) {
		if ch == session.ChannelData {
			mu.Lock()
			out.Write(chunk)
			mu.Unlock()
		}
	})
	if err != nil {
		t.Fatalf("attach %s: %v", id, err)
	}
	mu.Lock()
	defer mu.Unlock()
	return out.String(), result
}

func numbered(prefix string, n int, eol string) string {
	var b strings.Builder
	for i := 1; i <= n; i++ {
		fmt.Fprintf(&b, "%s%d%s", prefix, i, eol)
	}
	return b.String()
}

func handOver(t *testing.T, old *session.Manager, dir string) *session.Manager {
	t.Helper()
	state, err := old.PrepareHandoff()
	if err != nil {
		t.Fatal(err)
	}
	// Output keeps arriving while the old image is frozen; it must wait in the kernel.
	time.Sleep(150 * time.Millisecond)
	if err := old.ReleaseStore(); err != nil {
		t.Fatal(err)
	}
	st, err := session.NewDiskStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	next := session.NewManager(session.DefaultLimits())
	if err := next.UseStoreAdopting(st, state, SessionAdopter()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(next.Shutdown)
	return next
}

func TestHandoffKeepsEveryByteAndTheExit(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	old := newStoredManager(t, dir)
	openSession(t, old, root, "term", "pty", `i=1; while [ $i -le 300 ]; do echo line$i; i=$((i+1)); sleep 0.002; done; exit 7`, 0)
	openSession(t, old, root, "cmd", "exec", `i=1; while [ $i -le 300 ]; do echo out$i; i=$((i+1)); sleep 0.002; done; exit 3`, time.Minute)
	time.Sleep(100 * time.Millisecond)

	next := handOver(t, old, dir)
	text, result := attachUntilEnd(t, next, "term")
	if text != numbered("line", 300, "\r\n") || result.ExitCode != 7 || result.Lost {
		t.Fatalf("pty after handoff: exit %+v, output %q", result, text)
	}
	text, result = attachUntilEnd(t, next, "cmd")
	if text != numbered("out", 300, "\n") || result.ExitCode != 3 || result.TimedOut || result.Lost {
		t.Fatalf("exec after handoff: exit %+v, output %q", result, text)
	}
	// Input reaches an adopted terminal.
	openSession(t, next, root, "echo", "pty", `read line; echo got:$line`, 0)
	if _, err := next.Write("echo", []byte("hi\n"), ""); err != nil {
		t.Fatal(err)
	}
	if text, result := attachUntilEnd(t, next, "echo"); !strings.Contains(text, "got:hi") || result.ExitCode != 0 {
		t.Fatalf("new session after handoff: %+v %q", result, text)
	}
}

func TestHandoffExitWhileFrozenIsReapedByTheNewImage(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	old := newStoredManager(t, dir)
	openSession(t, old, root, "quick", "exec", `sleep 0.05; echo done; exit 5`, 0)
	state, err := old.PrepareHandoff()
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(300 * time.Millisecond) // it exits now, unreaped
	if info, _ := old.Info("quick"); info.State != "running" {
		t.Fatalf("the frozen image recorded the exit: %+v", info)
	}
	if err := old.ReleaseStore(); err != nil {
		t.Fatal(err)
	}
	st, err := session.NewDiskStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	next := session.NewManager(session.DefaultLimits())
	if err := next.UseStoreAdopting(st, state, SessionAdopter()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(next.Shutdown)
	text, result := attachUntilEnd(t, next, "quick")
	if text != "done\n" || result.ExitCode != 5 || result.Lost {
		t.Fatalf("exit while frozen: %+v %q", result, text)
	}
}

func TestHandoffCarriesTheExecDeadlineOver(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	old := newStoredManager(t, dir)
	openSession(t, old, root, "slow", "exec", `echo started; sleep 30`, 400*time.Millisecond)
	time.Sleep(100 * time.Millisecond)
	next := handOver(t, old, dir)
	text, result := attachUntilEnd(t, next, "slow")
	if text != "started\n" || !result.TimedOut {
		t.Fatalf("deadline after handoff: %+v %q", result, text)
	}
}

func TestHandoffAbortedResumesTheSessions(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	m := newStoredManager(t, dir)
	t.Cleanup(m.Shutdown)
	openSession(t, m, root, "term", "pty", `i=1; while [ $i -le 100 ]; do echo line$i; i=$((i+1)); sleep 0.002; done; exit 4`, 0)
	time.Sleep(50 * time.Millisecond)
	if _, err := m.PrepareHandoff(); err != nil {
		t.Fatal(err)
	}
	if _, err := m.PrepareHandoff(); err == nil {
		t.Fatal("a second handoff must be refused while one is in progress")
	}
	h := New(NewPathGuard([]string{root}), 1<<20)
	h.SetSessionManager(m)
	if _, err := h.SessionOpen(map[string]any{"sessionId": "late", "kind": "exec", "command": "true", "cwd": root}); err == nil {
		t.Fatal("new sessions must wait for the handoff")
	}
	time.Sleep(100 * time.Millisecond)
	m.AbortHandoff()
	text, result := attachUntilEnd(t, m, "term")
	if text != numbered("line", 100, "\r\n") || result.ExitCode != 4 {
		t.Fatalf("after abort: %+v %q", result, text)
	}
}

// An input applied before the exec, whose reply was lost, is retried with the
// same write id; the new image recognises it and does not type it again.
func TestHandoffKeepsInputRetriesFromRepeating(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	old := newStoredManager(t, dir)
	openSession(t, old, root, "term", "pty", `read a; echo got:$a; read b; echo got:$b`, 0)
	if _, err := old.Write("term", []byte("one\n"), "w1"); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	next := handOver(t, old, dir)
	if duplicate, err := next.Write("term", []byte("one\n"), "w1"); err != nil || !duplicate {
		t.Fatalf("retry after the handoff = %v, %v", duplicate, err)
	}
	if _, err := next.Write("term", []byte("two\n"), "w2"); err != nil {
		t.Fatal(err)
	}
	text, _ := attachUntilEnd(t, next, "term")
	if strings.Count(text, "got:one") != 1 || !strings.Contains(text, "got:two") {
		t.Fatalf("input after the handoff: %q", text)
	}
}

// A handed-over process whose record cannot be read is stopped and reaped, not
// left running out of reach.
func TestHandoffStopsAProcessItCannotAdopt(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	old := newStoredManager(t, dir)
	openSession(t, old, root, "orphan", "exec", `sleep 30`, 0)
	state, err := old.PrepareHandoff()
	if err != nil {
		t.Fatal(err)
	}
	var handed struct{ Pid int }
	if err := json.Unmarshal(state.Sessions[0].Process, &handed); err != nil || handed.Pid <= 0 {
		t.Fatalf("handed process %s: %v", state.Sessions[0].Process, err)
	}
	if err := os.RemoveAll(filepath.Join(dir, "orphan")); err != nil {
		t.Fatal(err)
	}
	if err := old.ReleaseStore(); err != nil {
		t.Fatal(err)
	}
	st, err := session.NewDiskStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	next := session.NewManager(session.DefaultLimits())
	if err := next.UseStoreAdopting(st, state, SessionAdopter()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(next.Shutdown)
	deadline := time.Now().Add(5 * time.Second)
	for syscall.Kill(handed.Pid, 0) == nil {
		if time.Now().After(deadline) {
			t.Fatalf("process %d is still running (or unreaped)", handed.Pid)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// A running session names its process (NarraFork lists a local terminal's
// processes from it); an exited one does not.
func TestHandoffSessionInfoNamesTheRunningProcess(t *testing.T) {
	root, dir := t.TempDir(), t.TempDir()
	m := newStoredManager(t, dir)
	t.Cleanup(m.Shutdown)
	openSession(t, m, root, "term", "pty", `read line`, 0)
	info, err := m.Info("term")
	if err != nil || info.Pid == nil || syscall.Kill(*info.Pid, 0) != nil {
		t.Fatalf("running session info = %+v, %v", info, err)
	}
	if _, err := m.Write("term", []byte("\n"), ""); err != nil {
		t.Fatal(err)
	}
	attachUntilEnd(t, m, "term")
	if info, _ := m.Info("term"); info.Pid != nil {
		t.Fatalf("exited session still names a process: %+v", info)
	}
}
