//go:build windows

package winproc

import (
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// blockStrings decodes an environment block back into its entries.
func blockStrings(p *uint16) []string {
	var out []string
	var entry []uint16
	for i := 0; ; i++ {
		c := *(*uint16)(unsafe.Add(unsafe.Pointer(p), i*2))
		if c != 0 {
			entry = append(entry, c)
			continue
		}
		if len(entry) == 0 {
			return out
		}
		runes := make([]rune, len(entry))
		for j, u := range entry {
			runes[j] = rune(u)
		}
		out = append(out, string(runes))
		entry = entry[:0]
	}
}

func TestWindowsEnvironmentBlockDedupesNamesCaseInsensitively(t *testing.T) {
	block, err := environmentBlock([]string{"Path=a", "FOO=1", "PATH=b", "=C:=C:\\work", "foo=2"})
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Join(blockStrings(block), "|")
	for _, want := range []string{"PATH=b", "foo=2", "=C:=C:\\work"} {
		if !strings.Contains(got, want) {
			t.Fatalf("block %q lacks %q", got, want)
		}
	}
	for _, gone := range []string{"Path=a", "FOO=1"} {
		if strings.Contains(got, gone) {
			t.Fatalf("block %q keeps the overridden %q", got, gone)
		}
	}
	// Programs fail without SYSTEMROOT; it is kept even when the caller left it out.
	if !strings.Contains(strings.ToUpper(got), "SYSTEMROOT=") {
		t.Fatalf("block %q lacks SYSTEMROOT", got)
	}
}

func TestWindowsEnvironmentBlockRejectsNUL(t *testing.T) {
	if _, err := environmentBlock([]string{"A=b\x00c"}); err == nil {
		t.Fatal("a NUL inside a variable must be refused")
	}
}

func TestWindowsCloseEndsAReadBlockedOnAHeldPipe(t *testing.T) {
	p, err := Start(Options{Args: []string{"powershell.exe", "-NoProfile", "-Command", "Start-Sleep 300"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = p.Kill()
		p.Wait()
	}()
	read := make(chan error, 1)
	go func() {
		_, err := p.Read(make([]byte, 16))
		read <- err
	}()
	_ = p.Close()
	if err := <-read; err != io.EOF {
		t.Fatalf("read after close = %v", err)
	}
	// The pipe read itself was cancelled: the reading goroutine closed the pipe
	// although the process still holds the write end.
	select {
	case <-p.output.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the pipe reader still waits on the process")
	}
	if !running(t, p.PID()) {
		t.Fatal("closing the output stopped the process")
	}
}

func TestWindowsReadAfterCloseIsEOFOnceThePipeReadWasCancelled(t *testing.T) {
	p, err := Start(Options{Args: []string{"powershell.exe", "-NoProfile", "-Command", "Start-Sleep 300"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = p.Kill()
		p.Wait()
	}()
	_ = p.Close()
	select {
	case <-p.output.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the pipe reader still waits on the process")
	}
	// The goroutine ended on the cancelled read, so both the closed chunks and
	// done are ready: Read must still report the Close, not the cancellation.
	for i := 0; i < 100; i++ {
		if _, err := p.Read(make([]byte, 16)); err != io.EOF {
			t.Fatalf("read %d after close = %v", i, err)
		}
	}
}

// running reports whether pid is still running.
func running(t *testing.T, pid int) bool {
	t.Helper()
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	event, err := windows.WaitForSingleObject(h, 0)
	return err == nil && event == uint32(windows.WAIT_TIMEOUT)
}

// stopped waits until pid has exited.
func stopped(t *testing.T, pid int) {
	t.Helper()
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return // already gone
	}
	defer windows.CloseHandle(h)
	if event, err := windows.WaitForSingleObject(h, 10_000); err != nil || event != windows.WAIT_OBJECT_0 {
		t.Fatalf("process %d is still running", pid)
	}
}

func readPID(t *testing.T, path string) int {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if data, err := os.ReadFile(path); err == nil {
			if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
				return pid
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("no pid in %s", path)
	return 0
}

// holderEnv makes the test binary hold a running process instead of testing.
const holderEnv = "WINPROC_TEST_HOLDER_PID_FILE"

// An executor that ends abruptly takes what it was running with it: nothing is
// left running that a restarted executor could not reach.
func TestWindowsAbruptHolderExitStopsTheRunningProcess(t *testing.T) {
	if pidFile := os.Getenv(holderEnv); pidFile != "" {
		p, err := Start(Options{Args: []string{"ping.exe", "-n", "300", "127.0.0.1"}})
		if err != nil {
			os.Exit(2)
		}
		tmp := pidFile + ".tmp"
		_ = os.WriteFile(tmp, []byte(strconv.Itoa(p.PID())), 0o600)
		_ = os.Rename(tmp, pidFile)
		time.Sleep(5 * time.Minute)
		os.Exit(0)
	}
	pidFile := filepath.Join(t.TempDir(), "child.pid")
	holder := exec.Command(os.Args[0], "-test.run=^TestWindowsAbruptHolderExitStopsTheRunningProcess$")
	holder.Env = append(os.Environ(), holderEnv+"="+pidFile)
	if err := holder.Start(); err != nil {
		t.Fatal(err)
	}
	child := readPID(t, pidFile)
	if !running(t, child) {
		t.Fatal("the held process is not running")
	}
	_ = holder.Process.Kill() // TerminateProcess: the holder runs no code of its own
	_ = holder.Wait()
	stopped(t, child)
}

// What a command leaves running after it exits on its own is not stopped when
// its job is released.
func TestWindowsNaturalExitLeavesDescendantsRunning(t *testing.T) {
	p, err := Start(Options{Args: []string{
		"powershell.exe", "-NoLogo", "-NoProfile", "-Command",
		"$c = Start-Process -PassThru -NoNewWindow ping -ArgumentList '-n','300','127.0.0.1'; " +
			"[Console]::Out.WriteLine('CHILD=' + $c.Id + ';')",
	}, Env: os.Environ()})
	if err != nil {
		t.Fatal(err)
	}
	// The child writes to the same output, so read until the shell's line.
	lines := make(chan string, 1)
	go func() {
		var out []byte
		buf := make([]byte, 4096)
		for {
			n, err := p.Read(buf)
			out = append(out, buf[:n]...)
			if i := strings.Index(string(out), "CHILD="); i >= 0 && strings.Contains(string(out[i:]), ";") {
				lines <- string(out[i:])
				return
			}
			if err != nil {
				lines <- "output ended: " + string(out)
				return
			}
		}
	}()
	var line string
	select {
	case line = <-lines:
	case <-time.After(30 * time.Second):
		t.Fatal("no child pid in the output")
	}
	child, err := strconv.Atoi(strings.TrimPrefix(line[:strings.Index(line+";", ";")], "CHILD="))
	if err != nil {
		t.Fatalf("output %q: %v", line, err)
	}
	if code := p.Wait(); code != 0 {
		t.Fatalf("exit code = %d", code)
	}
	_ = p.Close()
	time.Sleep(500 * time.Millisecond)
	alive := running(t, child)
	if h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(child)); err == nil {
		_ = windows.TerminateProcess(h, 1)
		_ = windows.CloseHandle(h)
	}
	if !alive {
		t.Fatal("the descendant was stopped when the job was released")
	}
}

func TestWindowsKillAfterExitStopsNothing(t *testing.T) {
	p, err := Start(Options{Args: []string{"cmd.exe", "/d", "/c", "exit 5"}})
	if err != nil {
		t.Fatal(err)
	}
	if code := p.Wait(); code != 5 {
		t.Fatalf("exit code = %d", code)
	}
	if err := p.Kill(); err != nil || p.Terminated() {
		t.Fatalf("kill after exit: %v, terminated %v", err, p.Terminated())
	}
	_ = p.Close()
}
