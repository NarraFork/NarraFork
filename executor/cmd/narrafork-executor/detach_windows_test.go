//go:build windows

package main

import (
	"bytes"
	"encoding/json"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// launcherEnv makes the test binary act as a NarraFork in a job object: it
// joins a job that stops its members when closed, runs `detach`, and exits.
const launcherEnv = "NARRAFORK_DETACH_TEST_LAUNCH"

// joinKillOnCloseJob puts this process in a new job that stops everything in
// it once its last handle closes (when this process exits).
func joinKillOnCloseJob(flags uint32) error {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return err
	}
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | flags
	if _, err := windows.SetInformationJobObject(job, windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)), uint32(unsafe.Sizeof(info))); err != nil {
		return err
	}
	return windows.AssignProcessToJobObject(job, windows.CurrentProcess())
}

// runLauncher is the helper process: env holds "<flags>|<binary>|<out file>|<args...>".
func runLauncher(spec string) {
	parts := strings.Split(spec, "|")
	flags := uint32(0)
	if parts[0] == "breakaway" {
		flags = windows.JOB_OBJECT_LIMIT_BREAKAWAY_OK
	}
	if err := joinKillOnCloseJob(flags); err != nil {
		os.Stderr.WriteString("join job: " + err.Error())
		os.Exit(3)
	}
	cmd := exec.Command(parts[1], parts[3:]...)
	out, err := cmd.Output()
	if err != nil {
		os.Stderr.WriteString("detach: " + err.Error())
		os.Exit(4)
	}
	_ = os.WriteFile(parts[2], out, 0o600)
	os.Exit(0) // closes the job: whatever is still in it stops
}

func buildExecutor(t *testing.T) string {
	t.Helper()
	binary := filepath.Join(t.TempDir(), "narrafork-executor.exe")
	if out, err := exec.Command("go", "build", "-o", binary, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v %s", err, out)
	}
	return binary
}

func alive(pid int) bool {
	h, err := windows.OpenProcess(windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(h)
	event, err := windows.WaitForSingleObject(h, 0)
	return err == nil && event == uint32(windows.WAIT_TIMEOUT)
}

func terminate(pid int) {
	if h, err := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(pid)); err == nil {
		_ = windows.TerminateProcess(h, 1)
		_ = windows.CloseHandle(h)
	}
}

// launch runs `detach` from a helper process in a kill-on-close job (allowing
// breakaway or not), waits for the helper to exit, and returns what detach
// reported and the executor's listen file.
func launch(t *testing.T, binary, jobFlags string) (detachResult, string) {
	t.Helper()
	dir := t.TempDir()
	token := filepath.Join(dir, "token")
	if err := os.WriteFile(token, []byte("nfl_"+strings.Repeat("a", 43)+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	listenFile := filepath.Join(dir, "listen.json")
	out := filepath.Join(dir, "detach.json")
	args := []string{
		"detach", "--log", filepath.Join(dir, "executor.log"), "--",
		"--listen", "127.0.0.1:0", "--listen-file", listenFile, "--token-file", token,
		"--device", "local", "--state-dir", filepath.Join(dir, "state"), "--cwd", dir,
	}
	helper := exec.Command(os.Args[0], "-test.run=^TestWindowsDetach")
	helper.Env = append(os.Environ(), launcherEnv+"="+strings.Join(append([]string{jobFlags, binary, out}, args...), "|"))
	if output, err := helper.CombinedOutput(); err != nil {
		t.Fatalf("launcher: %v %s", err, output)
	}
	data, err := os.ReadFile(out)
	if err != nil {
		t.Fatal(err)
	}
	var result detachResult
	if err := json.Unmarshal(bytes.TrimSpace(data), &result); err != nil || result.PID <= 0 {
		t.Fatalf("detach printed %q: %v", data, err)
	}
	t.Cleanup(func() { terminate(result.PID) })
	return result, listenFile
}

// waitListening waits for the executor's listen record and checks it answers there.
func waitListening(t *testing.T, listenFile string, pid int) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		var record struct {
			Address string `json:"address"`
			PID     int    `json:"pid"`
		}
		if data, err := os.ReadFile(listenFile); err == nil && json.Unmarshal(data, &record) == nil {
			if record.PID != pid {
				t.Fatalf("listen record %+v is not the detached executor %d", record, pid)
			}
			conn, err := net.DialTimeout("tcp", record.Address, 3*time.Second)
			if err != nil {
				t.Fatalf("dial %s: %v", record.Address, err)
			}
			_ = conn.Close()
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the executor never listened")
}

// Started through detach, the executor leaves its launcher's job: it keeps
// running after that job (and the NarraFork in it) is gone.
func TestWindowsDetachOutlivesTheLaunchersJob(t *testing.T) {
	if spec := os.Getenv(launcherEnv); spec != "" {
		runLauncher(spec)
		return
	}
	binary := buildExecutor(t)
	result, listenFile := launch(t, binary, "breakaway")
	if !result.Breakaway {
		t.Fatalf("detach = %+v, want breakaway", result)
	}
	waitListening(t, listenFile, result.PID)
	time.Sleep(500 * time.Millisecond)
	if !alive(result.PID) {
		t.Fatal("the executor ended with its launcher's job")
	}
}

// A job that does not allow breakaway still gets an executor, inside it.
func TestWindowsDetachInAJobWithoutBreakaway(t *testing.T) {
	if spec := os.Getenv(launcherEnv); spec != "" {
		runLauncher(spec)
		return
	}
	binary := buildExecutor(t)
	result, _ := launch(t, binary, "none")
	if result.Breakaway {
		t.Fatalf("detach = %+v, want no breakaway", result)
	}
}
