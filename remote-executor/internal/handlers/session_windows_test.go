//go:build windows

package handlers

import (
	"encoding/base64"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/narrafork/remote-executor/internal/session"
	"golang.org/x/sys/windows"
)

// powershell runs script in a PowerShell without a profile (fast, and the
// runner's profile cannot change the output).
func powershell(script string) []any {
	return []any{"powershell.exe", "-NoLogo", "-NoProfile", "-Command", script}
}

// processGone waits until pid has exited (or no longer exists).
func processGone(t *testing.T, pid int) {
	t.Helper()
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return // already gone
	}
	defer windows.CloseHandle(h)
	event, err := windows.WaitForSingleObject(h, 10_000)
	if err != nil || event != windows.WAIT_OBJECT_0 {
		t.Fatalf("process %d is still running", pid)
	}
}

func writeInput(t *testing.T, h *Handlers, id, text string) {
	t.Helper()
	if _, err := h.SessionWrite(map[string]any{
		"sessionId": id,
		"dataB64":   base64.StdEncoding.EncodeToString([]byte(text)),
	}); err != nil {
		t.Fatal(err)
	}
}

// A terminal session runs on a pseudoconsole: what is typed reaches the shell,
// its output comes back, and its exit code is recorded.
func TestWindowsPtySessionTypesInputAndReportsTheExit(t *testing.T) {
	h, root := newSessionHandlers(t)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-pty-1",
		"cmd":       powershell("$l = Read-Host 'name'; Write-Output ('GOT:' + $l); exit 7"),
		"cwd":       root,
	}); err != nil {
		t.Fatal(err)
	}
	info, err := h.SessionInfo(map[string]any{"sessionId": "win-pty-1"})
	if err != nil || info.(session.Info).Pid == nil {
		t.Fatalf("info = %+v, %v", info, err)
	}
	// Typed only once the shell asks: input that arrives while it is starting may
	// be discarded by its console setup.
	waitForOutput(t, h, "win-pty-1", "name")
	writeInput(t, h, "win-pty-1", "first\r")
	out, result := attachAll(t, h, "win-pty-1", 0)
	if result.ExitCode != 7 || !strings.Contains(out, "GOT:first") {
		t.Fatalf("output %q, %+v", out, result)
	}
}

func TestWindowsPtySessionResizeReachesTheConsole(t *testing.T) {
	h, root := newSessionHandlers(t)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-pty-2",
		"cmd": powershell(
			"Read-Host 'ready' | Out-Null; $s = $Host.UI.RawUI.WindowSize; Write-Output ('SIZE=' + $s.Width + 'x' + $s.Height)",
		),
		"cwd":  root,
		"cols": float64(80),
		"rows": float64(24),
	}); err != nil {
		t.Fatal(err)
	}
	waitForOutput(t, h, "win-pty-2", "ready")
	if _, err := h.SessionResize(map[string]any{
		"sessionId": "win-pty-2", "cols": float64(132), "rows": float64(40),
	}); err != nil {
		t.Fatal(err)
	}
	writeInput(t, h, "win-pty-2", "\r")
	out, result := attachAll(t, h, "win-pty-2", 0)
	if result.ExitCode != 0 || !strings.Contains(out, "SIZE=132x40") {
		t.Fatalf("output %q, %+v", out, result)
	}
}

// Killing a terminal stops what it started too, not only the shell: the job
// holds every descendant, including one in a window of its own.
func TestWindowsPtySessionKillStopsDescendants(t *testing.T) {
	h, root := newSessionHandlers(t)
	pidFile := filepath.Join(root, "child.pid")
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-pty-3",
		"cmd": powershell(
			"$c = Start-Process -PassThru -WindowStyle Hidden ping -ArgumentList '-n','300','127.0.0.1'; " +
				"Set-Content -NoNewline -Path '" + pidFile + "' -Value $c.Id; Start-Sleep 300",
		),
		"cwd": root,
	}); err != nil {
		t.Fatal(err)
	}
	child := readPID(t, pidFile)
	if _, err := h.SessionKill(map[string]any{"sessionId": "win-pty-3"}); err != nil {
		t.Fatal(err)
	}
	processGone(t, child)
	waitUntil(t, func() bool {
		info, err := h.SessionInfo(map[string]any{"sessionId": "win-pty-3"})
		return err == nil && info.(session.Info).State == "exited"
	})
}

func TestWindowsExecSessionCapturesOutputExitCodeAndEnvironment(t *testing.T) {
	h, root := newSessionHandlers(t)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-exec-1",
		"kind":      "exec",
		"command":   "Write-Output ('OUT:' + $env:NF_TEST); [Console]::Error.WriteLine('ERR'); (Get-Location).Path; exit 3",
		"cwd":       root,
		"env":       map[string]any{"NF_TEST": "value"},
	}); err != nil {
		t.Fatal(err)
	}
	out, result := attachAll(t, h, "win-exec-1", 0)
	if result.ExitCode != 3 || result.TimedOut {
		t.Fatalf("exit = %+v (output %q)", result, out)
	}
	for _, want := range []string{"OUT:value", "ERR", filepath.Base(root)} {
		if !strings.Contains(out, want) {
			t.Fatalf("output %q lacks %q", out, want)
		}
	}
	if result.EndSeq != int64(len(out)) {
		t.Fatalf("endSeq %d for %d bytes", result.EndSeq, len(out))
	}
}

// The exact argv and environment are used as given (the local NarraFork's
// background commands): an exact environment still finds the system.
func TestWindowsExecSessionRunsTheExactArgvAndEnvironment(t *testing.T) {
	h, root := newSessionHandlers(t)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-exec-2",
		"kind":      "exec",
		"cmd":       []any{"cmd.exe", "/d", "/c", "echo ARG:%NF_ONLY%& exit /b 4"},
		"exactEnv":  true,
		"env":       map[string]any{"NF_ONLY": "exact", "PATH": `C:\Windows\System32`},
		"cwd":       root,
	}); err != nil {
		t.Fatal(err)
	}
	out, result := attachAll(t, h, "win-exec-2", 0)
	if result.ExitCode != 4 || !strings.Contains(out, "ARG:exact") {
		t.Fatalf("output %q, %+v", out, result)
	}
}

func TestWindowsExecSessionTakesNoInput(t *testing.T) {
	h, root := newSessionHandlers(t)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-exec-3",
		"kind":      "exec",
		"command":   "$l = [Console]::In.ReadLine(); Write-Output ('EOF=' + ($null -eq $l))",
		"cwd":       root,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.SessionWrite(map[string]any{
		"sessionId": "win-exec-3", "dataB64": base64.StdEncoding.EncodeToString([]byte("x\r\n")),
	}); err == nil {
		t.Fatal("writing to an exec session must fail")
	}
	// stdin is NUL: the read sees end of input instead of waiting forever.
	out, result := attachAll(t, h, "win-exec-3", 0)
	if result.ExitCode != 0 || !strings.Contains(out, "EOF=True") {
		t.Fatalf("output %q, %+v", out, result)
	}
}

// The deadline is enforced by the executor and stops the whole job.
func TestWindowsExecSessionDeadlineStopsTheCommandAndItsChildren(t *testing.T) {
	h, root := newSessionHandlers(t)
	pidFile := filepath.Join(root, "child.pid")
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-exec-4",
		"kind":      "exec",
		"command": "$c = Start-Process -PassThru -NoNewWindow ping -ArgumentList '-n','300','127.0.0.1'; " +
			"Set-Content -NoNewline -Path '" + pidFile + "' -Value $c.Id; Start-Sleep 300",
		"cwd":       root,
		"timeoutMs": float64(5000),
	}); err != nil {
		t.Fatal(err)
	}
	child := readPID(t, pidFile)
	_, result := attachAll(t, h, "win-exec-4", 0)
	if !result.TimedOut {
		t.Fatalf("result = %+v", result)
	}
	processGone(t, child)
}

func TestWindowsExecSessionExitBeforeTheDeadlineIsNotATimeout(t *testing.T) {
	h, root := newSessionHandlers(t)
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-exec-5",
		"kind":      "exec",
		"command":   "exit 0",
		"cwd":       root,
		"timeoutMs": float64(60_000),
	}); err != nil {
		t.Fatal(err)
	}
	_, result := attachAll(t, h, "win-exec-5", 0)
	if result.TimedOut || result.ExitCode != 0 {
		t.Fatalf("result = %+v", result)
	}
}

// Killing an exec session stops a descendant holding its output pipe too, so
// the output ends at once instead of after the drain bound.
func TestWindowsExecSessionKillStopsDescendantsHoldingTheOutput(t *testing.T) {
	h, root := newSessionHandlers(t)
	pidFile := filepath.Join(root, "child.pid")
	if _, err := h.SessionOpen(map[string]any{
		"sessionId": "win-exec-6",
		"kind":      "exec",
		"command": "$c = Start-Process -PassThru -NoNewWindow ping -ArgumentList '-n','300','127.0.0.1'; " +
			"Set-Content -NoNewline -Path '" + pidFile + "' -Value $c.Id; Start-Sleep 300",
		"cwd": root,
	}); err != nil {
		t.Fatal(err)
	}
	child := readPID(t, pidFile)
	start := time.Now()
	if _, err := h.SessionKill(map[string]any{"sessionId": "win-exec-6"}); err != nil {
		t.Fatal(err)
	}
	_, result := attachAll(t, h, "win-exec-6", 0)
	processGone(t, child)
	if result.TimedOut {
		t.Fatalf("a kill is not a timeout: %+v", result)
	}
	// The child held the output pipe: the session still ended promptly.
	if time.Since(start) > 8*time.Second {
		t.Fatalf("output ended after %v", time.Since(start))
	}
}
