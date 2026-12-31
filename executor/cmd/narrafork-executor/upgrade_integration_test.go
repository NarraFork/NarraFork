package main

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/narrafork/executor/internal/session"
)

// upgradeOverConnection sends program the way NarraFork does.
func upgradeOverConnection(t *testing.T, c *fakeDeviceConn, version string, program []byte) map[string]any {
	t.Helper()
	sum := digestOf(program)
	begun, msg := c.call(t, "executor.upgradeBegin", map[string]any{"version": version, "sha256": sum, "size": len(program)})
	if msg != "" || begun["ready"] != true {
		t.Fatalf("upgradeBegin: %v %q", begun, msg)
	}
	var packed bytes.Buffer
	w, _ := gzip.NewWriterLevel(&packed, gzip.BestSpeed)
	_, _ = w.Write(program)
	_ = w.Close()
	const piece = 1 << 20
	for offset := 0; offset < packed.Len(); offset += piece {
		data := packed.Bytes()[offset:min(offset+piece, packed.Len())]
		params := map[string]any{"sha256": sum, "offset": offset, "dataBase64": base64.StdEncoding.EncodeToString(data)}
		if _, msg := c.call(t, "executor.upgradeChunk", params); msg != "" {
			t.Fatalf("upgradeChunk: %s", msg)
		}
	}
	result, msg := c.call(t, "executor.upgradeCommit", map[string]any{"sha256": sum, "gzip": true})
	if msg != "" {
		t.Fatalf("upgradeCommit: %s", msg)
	}
	return result
}

// versionConnected waits for a live connection from that version that takes work.
func (s *fakeDeviceServer) versionConnected(t *testing.T, version string) *fakeDeviceConn {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if c := s.connection(t, false); c.version == version {
			return c
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("no executor %s connected", version)
	return nil
}

// nextConnected waits for another connection than previous, from that version.
func (s *fakeDeviceServer) nextConnected(t *testing.T, previous *fakeDeviceConn, version string) *fakeDeviceConn {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if c := s.versionConnected(t, version); c != previous {
			return c
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("no executor %s connected again", version)
	return nil
}

func deviceConfig(t *testing.T, serverURL, dir, stateDir string) []string {
	t.Helper()
	tokenFile, configFile := filepath.Join(dir, "device-token"), filepath.Join(dir, "executor.json")
	config, _ := json.Marshal(map[string]any{
		"serverUrl": "ws" + strings.TrimPrefix(serverURL, "http") + "/ws/device",
		"deviceRef": "upgraded",
		"stateDir":  stateDir,
	})
	if err := os.WriteFile(tokenFile, []byte("rdev_test"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(configFile, config, 0o600); err != nil {
		t.Fatal(err)
	}
	return []string{"--config", configFile, "--token-file", tokenFile}
}

func readProgram(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// The program arrives over the connection and takes over in place: same
// process, running session kept, the installed file untouched (a system
// service cannot write it). A restart runs the upgrade again; once another
// program is installed, that one.
func TestUpgradeOverTheConnectionInPlace(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the executor")
	}
	if !session.HandoffSupported {
		t.Skip("no exec in place here")
	}
	old, next, newest := buildExecutorVersion(t, "1.0.0"), buildExecutorVersion(t, "2.0.0"), buildExecutorVersion(t, "3.0.0")
	installDir := t.TempDir()
	installed := filepath.Join(installDir, "narrafork-executor")
	oldProgram := readProgram(t, old)
	if err := os.WriteFile(installed, oldProgram, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(installDir, 0o555); err != nil {
		t.Fatal(err)
	}
	defer os.Chmod(installDir, 0o755)
	server := &fakeDeviceServer{added: make(chan struct{}, 1)}
	http := httptest.NewServer(server)
	defer http.Close()
	workDir := t.TempDir()
	args := deviceConfig(t, http.URL, t.TempDir(), t.TempDir())

	var output bytes.Buffer
	start := func() *exec.Cmd {
		t.Helper()
		cmd := exec.Command(installed, args...)
		cmd.Stdout, cmd.Stderr = &output, &output
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		return cmd
	}
	stop := func(cmd *exec.Cmd) {
		_ = cmd.Process.Signal(os.Interrupt)
		_ = cmd.Wait()
	}
	running := start()
	defer func() {
		_ = running.Process.Kill()
		_ = running.Wait()
		if t.Failed() {
			t.Logf("executor output:\n%s", output.String())
		}
	}()

	first := server.versionConnected(t, "1.0.0")
	open := map[string]any{"sessionId": "kept", "kind": "exec", "command": "sleep 60", "cwd": workDir}
	if _, msg := first.call(t, "session.open", open); msg != "" {
		t.Fatalf("session.open: %s", msg)
	}
	upgradeOverConnection(t, first, "2.0.0", readProgram(t, next))
	second := server.versionConnected(t, "2.0.0")
	info, msg := second.call(t, "session.info", map[string]any{"sessionId": "kept"})
	if msg != "" || info["state"] != "running" {
		t.Fatalf("the running session was not kept: %v %q", info, msg)
	}
	if !bytes.Equal(readProgram(t, installed), oldProgram) {
		t.Fatal("the installed program was changed")
	}
	// What a session starts must not take itself for a stored upgrade.
	if _, msg := second.call(t, "session.open", map[string]any{
		"sessionId": "env", "kind": "exec", "cwd": workDir, "command": `test -z "$` + installedProgramEnv + `"`,
	}); msg != "" {
		t.Fatalf("session.open: %s", msg)
	}
	for exited := false; !exited; time.Sleep(50 * time.Millisecond) {
		info, _ := second.call(t, "session.info", map[string]any{"sessionId": "env"})
		if exited = info["state"] == "exited"; exited && info["exitCode"] != float64(0) {
			t.Fatalf("%s leaked into a session", installedProgramEnv)
		}
	}

	// The service restarts: it starts the installed program.
	stop(running)
	running = start()
	server.versionConnected(t, "2.0.0")

	// An operator installs another program.
	stop(running)
	_ = os.Chmod(installDir, 0o755)
	if err := os.WriteFile(installed, readProgram(t, newest), 0o755); err != nil {
		t.Fatal(err)
	}
	running = start()
	server.versionConnected(t, "3.0.0")
}

// startSupervise runs program under supervise, and returns how to stop it and
// its executors.
func startSupervise(t *testing.T, program, configDir string, args []string) (stop func()) {
	t.Helper()
	supervise := exec.Command(program, append([]string{"supervise", "--program", program}, args...)...)
	if err := supervise.Start(); err != nil {
		t.Fatal(err)
	}
	statusPath := filepath.Join(configDir, supervisorStatusName)
	return func() {
		_ = supervise.Process.Kill()
		_ = supervise.Wait()
		if status, ok := readSupervisorStatus(t, statusPath); ok {
			for _, rec := range status.Workers {
				if proc, err := os.FindProcess(rec.Pid); err == nil && workerRuns(rec.Pid, rec.Created) {
					_ = proc.Kill()
				}
			}
		}
		if t.Failed() {
			for _, name := range []string{supervisorLogName, "executor-0.log", "executor-1.log"} {
				if data, err := os.ReadFile(filepath.Join(configDir, name)); err == nil {
					t.Logf("%s:\n%s", name, data)
				}
			}
		}
	}
}

// Under supervise (Windows) the program takes the installed one's place and the
// supervisor hands over: the old executor keeps its session until it ends.
func TestUpgradeOverTheConnectionUnderSupervise(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the executor")
	}
	old, next := buildExecutorVersion(t, "1.0.0"), buildExecutorVersion(t, "2.0.0")
	server := &fakeDeviceServer{added: make(chan struct{}, 1)}
	http := httptest.NewServer(server)
	defer http.Close()
	configDir := t.TempDir()
	args := deviceConfig(t, http.URL, configDir, t.TempDir())
	defer startSupervise(t, old, configDir, args)()

	first := server.versionConnected(t, "1.0.0")
	argv := []string{"sleep", "60"}
	if runtime.GOOS == "windows" {
		argv = []string{"ping", "-n", "60", "127.0.0.1"}
	}
	if _, msg := first.call(t, "session.open", map[string]any{"sessionId": "kept", "kind": "exec", "cmd": argv, "cwd": configDir}); msg != "" {
		t.Fatalf("session.open: %s", msg)
	}
	nextProgram := readProgram(t, next)
	if result := upgradeOverConnection(t, first, "2.0.0", nextProgram); result["queued"] != false {
		t.Fatalf("upgradeCommit = %v, want queued false", result)
	}
	successor := server.versionConnected(t, "2.0.0")
	predecessor := server.connection(t, true)
	info, msg := predecessor.call(t, "session.info", map[string]any{"sessionId": "kept"})
	if predecessor.version != "1.0.0" || msg != "" || info["state"] != "running" {
		t.Fatalf("the predecessor %s answered %v %q", predecessor.version, info, msg)
	}
	if !bytes.Equal(readProgram(t, old), nextProgram) {
		t.Fatal("the program the supervisor starts was not replaced")
	}
	// Its session still runs: the next upgrade has to wait.
	if result := upgradeOverConnection(t, successor, "2.0.0", nextProgram); result["queued"] != true {
		t.Fatalf("upgradeCommit = %v, want queued true", result)
	}
}

// failingProgram passes the checks an executor makes before it switches, and
// then fails as soon as it is started.
func failingProgram(t *testing.T) []byte {
	t.Helper()
	dir := t.TempDir()
	source := filepath.Join(dir, "main.go")
	if err := os.WriteFile(source, []byte(`package main

import "os"

func main() {
	if len(os.Args) == 2 && (os.Args[1] == "--handoff-version" || os.Args[1] == "--supervise-version") {
		os.Stdout.WriteString("1\n")
		return
	}
	os.Exit(2)
}
`), 0o600); err != nil {
		t.Fatal(err)
	}
	program := filepath.Join(dir, "failing.exe")
	if out, err := exec.Command("go", "build", "-o", program, source).CombinedOutput(); err != nil {
		t.Fatalf("building the failing program: %v\n%s", err, out)
	}
	return readProgram(t, program)
}

// A new program that stops at once is given up after a few service restarts,
// and the device is back with the one it ran before.
func TestFailingUpgradeOverTheConnectionIsUndone(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the executor")
	}
	if !session.HandoffSupported {
		t.Skip("no exec in place here")
	}
	installed := buildExecutorVersion(t, "1.0.0")
	server := &fakeDeviceServer{added: make(chan struct{}, 1)}
	http := httptest.NewServer(server)
	defer http.Close()
	args := deviceConfig(t, http.URL, t.TempDir(), t.TempDir())

	var output bytes.Buffer
	run := func() *exec.Cmd {
		t.Helper()
		cmd := exec.Command(installed, args...)
		cmd.Stdout, cmd.Stderr = &output, &output
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		return cmd
	}
	service := run()
	defer func() {
		_ = service.Process.Kill()
		_ = service.Wait()
		if t.Failed() {
			t.Logf("executor output:\n%s", output.String())
		}
	}()
	first := server.versionConnected(t, "1.0.0")
	upgradeOverConnection(t, first, "2.0.0", failingProgram(t))
	for n := range maxUnsettledStarts {
		if err := service.Wait(); err == nil || service.ProcessState.ExitCode() != 2 {
			t.Fatalf("start %d of the failing program ended with %v", n+1, err)
		}
		service = run()
	}
	server.nextConnected(t, first, "1.0.0")
}

// The supervisor puts the program back that the failing one replaced.
func TestFailingUpgradeUnderSuperviseIsUndone(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the executor")
	}
	program := buildExecutorVersion(t, "1.0.0")
	original := readProgram(t, program)
	server := &fakeDeviceServer{added: make(chan struct{}, 1)}
	http := httptest.NewServer(server)
	defer http.Close()
	configDir := t.TempDir()
	stop := startSupervise(t, program, configDir, deviceConfig(t, http.URL, configDir, t.TempDir()))
	defer stop()

	first := server.versionConnected(t, "1.0.0")
	upgradeOverConnection(t, first, "2.0.0", failingProgram(t))
	server.nextConnected(t, first, "1.0.0")
	if !bytes.Equal(readProgram(t, program), original) {
		t.Fatal("the program the supervisor starts is not the one from before the upgrade")
	}
}
