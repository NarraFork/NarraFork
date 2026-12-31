package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// fakeDeviceServer is a minimal NarraFork device endpoint: it accepts every
// executor's hello and lets the test send RPCs on a chosen connection.
type fakeDeviceServer struct {
	mu    sync.Mutex
	conns []*fakeDeviceConn
	added chan struct{}
}

type fakeDeviceConn struct {
	draining bool
	// version is the executor's, from its hello.
	version string
	conn    *websocket.Conn
	mu      sync.Mutex
	next    int
	waiting map[string]chan map[string]any
	closed  chan struct{}
}

func (s *fakeDeviceServer) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(64 << 20)
	ctx := r.Context()
	_, data, err := conn.Read(ctx)
	if err != nil {
		return
	}
	var hello struct {
		Type         string `json:"type"`
		Draining     bool   `json:"draining"`
		AgentVersion string `json:"agentVersion"`
	}
	if json.Unmarshal(data, &hello) != nil || hello.Type != "hello" {
		return
	}
	ack, _ := json.Marshal(map[string]any{"type": "hello_ack", "ok": true, "sessionId": "test"})
	if conn.Write(ctx, websocket.MessageText, ack) != nil {
		return
	}
	c := &fakeDeviceConn{draining: hello.Draining, version: hello.AgentVersion, conn: conn, waiting: map[string]chan map[string]any{}, closed: make(chan struct{})}
	s.mu.Lock()
	s.conns = append(s.conns, c)
	s.mu.Unlock()
	select {
	case s.added <- struct{}{}:
	default:
	}
	defer close(c.closed)
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var frame map[string]any
		if json.Unmarshal(data, &frame) != nil || frame["type"] != "rpc_result" {
			continue
		}
		id, _ := frame["id"].(string)
		c.mu.Lock()
		reply := c.waiting[id]
		delete(c.waiting, id)
		c.mu.Unlock()
		if reply != nil {
			reply <- frame
		}
	}
}

// connection waits for a live connection announcing (or not) that it drains.
func (s *fakeDeviceServer) connection(t *testing.T, draining bool) *fakeDeviceConn {
	t.Helper()
	deadline := time.After(30 * time.Second)
	for {
		s.mu.Lock()
		for i := len(s.conns) - 1; i >= 0; i-- {
			c := s.conns[i]
			select {
			case <-c.closed:
				continue
			default:
			}
			if c.draining == draining {
				s.mu.Unlock()
				return c
			}
		}
		s.mu.Unlock()
		select {
		case <-s.added:
		case <-time.After(100 * time.Millisecond):
		case <-deadline:
			t.Fatalf("no executor connected with draining=%v", draining)
		}
	}
}

// currentHellos counts the connections ever announced as not draining.
func (s *fakeDeviceServer) currentHellos() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, c := range s.conns {
		if !c.draining {
			n++
		}
	}
	return n
}

func (c *fakeDeviceConn) call(t *testing.T, method string, params map[string]any) (map[string]any, string) {
	t.Helper()
	c.mu.Lock()
	c.next++
	id := fmt.Sprintf("r%d", c.next)
	reply := make(chan map[string]any, 1)
	c.waiting[id] = reply
	c.mu.Unlock()
	frame, _ := json.Marshal(map[string]any{"type": "rpc", "id": id, "method": method, "params": params})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.conn.Write(ctx, websocket.MessageText, frame); err != nil {
		t.Fatalf("%s: %v", method, err)
	}
	select {
	case result := <-reply:
		if ok, _ := result["ok"].(bool); !ok {
			msg, _ := result["error"].(string)
			return nil, msg
		}
		out, _ := result["result"].(map[string]any)
		return out, ""
	case <-c.closed:
		t.Fatalf("%s: connection closed", method)
	case <-ctx.Done():
		t.Fatalf("%s: no reply", method)
	}
	return nil, ""
}

func buildSupervisedExecutor(t *testing.T) string {
	t.Helper()
	return buildExecutorVersion(t, "dev")
}

func buildExecutorVersion(t *testing.T, version string) string {
	t.Helper()
	name := "narrafork-executor"
	if runtime.GOOS == "windows" {
		name += ".exe"
	}
	binary := filepath.Join(t.TempDir(), name)
	if out, err := exec.Command("go", "build", "-ldflags", "-X github.com/narrafork/executor/internal/buildinfo.Version="+version, "-o", binary, ".").CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	return binary
}

func readSupervisorStatus(t *testing.T, path string) (supervisorStatus, bool) {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		return supervisorStatus{}, false
	}
	var status supervisorStatus
	if json.Unmarshal(data, &status) != nil {
		return supervisorStatus{}, false
	}
	return status, true
}

func waitSupervisorStatus(t *testing.T, path, what string, ok func(supervisorStatus) bool) supervisorStatus {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		if status, read := readSupervisorStatus(t, path); read && ok(status) {
			return status
		}
		time.Sleep(100 * time.Millisecond)
	}
	status, _ := readSupervisorStatus(t, path)
	t.Fatalf("timed out waiting for %s; status %+v", what, status)
	return status
}

// An upgrade under supervise: the old executor drains and keeps serving the
// session it holds, on a connection announced as draining; the new executor
// takes new work and answers for that session "held by the previous
// executor"; once it is released the old executor exits and is forgotten.
func TestSupervisedUpgradeKeepsTheOldExecutorsSessions(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs the executor")
	}
	binary := buildSupervisedExecutor(t)
	server := &fakeDeviceServer{added: make(chan struct{}, 1)}
	http := httptest.NewServer(server)
	defer http.Close()

	configDir := t.TempDir()
	stateDir := t.TempDir()
	workDir := t.TempDir()
	tokenFile := filepath.Join(configDir, "device-token")
	if err := os.WriteFile(tokenFile, []byte("rdev_test"), 0o600); err != nil {
		t.Fatal(err)
	}
	configFile := filepath.Join(configDir, "executor.json")
	config, _ := json.Marshal(map[string]any{
		"serverUrl": "ws" + strings.TrimPrefix(http.URL, "http") + "/ws/device",
		"deviceRef": "supervised",
		"stateDir":  stateDir,
	})
	if err := os.WriteFile(configFile, config, 0o600); err != nil {
		t.Fatal(err)
	}
	supervise := exec.Command(binary, "supervise", "--program", binary, "--config", configFile, "--token-file", tokenFile)
	logFile, err := os.Create(filepath.Join(t.TempDir(), "supervise.out"))
	if err != nil {
		t.Fatal(err)
	}
	defer logFile.Close()
	supervise.Stdout, supervise.Stderr = logFile, logFile
	if err := supervise.Start(); err != nil {
		t.Fatal(err)
	}
	statusPath := filepath.Join(configDir, supervisorStatusName)
	stopped := false
	defer func() {
		if !stopped {
			_ = supervise.Process.Kill()
			_ = supervise.Wait()
		}
		// Executors a killed supervisor could not stop.
		if status, ok := readSupervisorStatus(t, statusPath); ok {
			for _, rec := range status.Workers {
				if workerRuns(rec.Pid, rec.Created) {
					if proc, err := os.FindProcess(rec.Pid); err == nil {
						_ = proc.Kill()
					}
				}
			}
		}
		if t.Failed() {
			for _, name := range []string{"supervise.out", supervisorLogName, "executor-0.log", "executor-1.log"} {
				for _, dir := range []string{configDir, filepath.Dir(logFile.Name())} {
					if data, err := os.ReadFile(filepath.Join(dir, name)); err == nil {
						t.Logf("%s:\n%s", name, data)
					}
				}
			}
		}
	}()

	first := server.connection(t, false)
	argv := []string{"sleep", "60"}
	if runtime.GOOS == "windows" {
		argv = []string{"ping", "-n", "60", "127.0.0.1"}
	}
	if _, msg := first.call(t, "session.open", map[string]any{"sessionId": "kept", "kind": "exec", "cmd": argv, "cwd": workDir}); msg != "" {
		t.Fatalf("session.open: %s", msg)
	}
	before := waitSupervisorStatus(t, statusPath, "the first executor", func(s supervisorStatus) bool { return s.Workers["0"].Pid > 0 })

	if err := os.WriteFile(filepath.Join(configDir, upgradeRequestName), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	waitSupervisorStatus(t, statusPath, "the successor", func(s supervisorStatus) bool {
		return s.Current == 1 && s.Workers["1"].Pid > 0 && s.Workers["0"].Pid == before.Workers["0"].Pid
	})
	predecessor := server.connection(t, true)
	successor := server.connection(t, false)

	if _, msg := successor.call(t, "session.info", map[string]any{"sessionId": "kept"}); msg != "session held by the previous executor" {
		t.Fatalf("the successor answered %q for the predecessor's session", msg)
	}
	info, msg := predecessor.call(t, "session.info", map[string]any{"sessionId": "kept"})
	if msg != "" || info["state"] != "running" {
		t.Fatalf("the predecessor answered %v %q", info, msg)
	}
	if _, msg := predecessor.call(t, "session.open", map[string]any{"sessionId": "late", "kind": "exec", "cmd": argv, "cwd": workDir}); msg == "" {
		t.Fatal("a draining executor took a new session")
	}
	if _, msg := successor.call(t, "session.open", map[string]any{"sessionId": "new", "kind": "exec", "cmd": argv, "cwd": workDir}); msg != "" {
		t.Fatalf("the successor refused a new session: %s", msg)
	}

	// The draining executor stops early: the supervisor starts it again to
	// serve what it recorded, and from its first hello it says it drains, so
	// the successor stays the device's connection.
	hellosBefore := server.currentHellos()
	stopped0 := waitSupervisorStatus(t, statusPath, "the predecessor drains", func(s supervisorStatus) bool { return s.Workers["0"].Draining })
	if proc, err := os.FindProcess(stopped0.Workers["0"].Pid); err == nil {
		_ = proc.Kill()
	}
	waitSupervisorStatus(t, statusPath, "the predecessor started again", func(s supervisorStatus) bool {
		w := s.Workers["0"]
		return w.Pid > 0 && w.Pid != stopped0.Workers["0"].Pid
	})
	revived := server.connection(t, true)
	for revived == predecessor {
		time.Sleep(100 * time.Millisecond)
		revived = server.connection(t, true)
	}
	predecessor = revived
	// Even briefly: NarraFork would make such a connection the device's one,
	// replacing the successor's.
	if server.currentHellos() != hellosBefore {
		t.Fatal("the revived predecessor connected as the device's current executor")
	}
	select {
	case <-successor.closed:
		t.Fatal("the successor's connection was replaced")
	default:
	}
	if _, msg := successor.call(t, "session.info", map[string]any{"sessionId": "kept"}); msg != "session held by the previous executor" {
		t.Fatalf("after the revival the successor answered %q", msg)
	}

	// Released: the predecessor exits, and is forgotten.
	if _, msg := predecessor.call(t, "session.kill", map[string]any{"sessionId": "kept", "release": true}); msg != "" {
		t.Fatalf("session.kill: %s", msg)
	}
	waitSupervisorStatus(t, statusPath, "the predecessor to exit", func(s supervisorStatus) bool {
		_, running := s.Workers["0"]
		return !running && s.Workers["1"].Pid > 0
	})
	if _, msg := successor.call(t, "session.info", map[string]any{"sessionId": "kept"}); msg != "session not found" {
		t.Fatalf("a released session must read as gone, got %q", msg)
	}
	_, _ = successor.call(t, "session.kill", map[string]any{"sessionId": "new", "release": true})

	// Stopping the supervisor stops its executor.
	last, _ := readSupervisorStatus(t, statusPath)
	if runtime.GOOS == "windows" {
		_ = supervise.Process.Kill()
	} else {
		_ = supervise.Process.Signal(os.Interrupt)
	}
	_ = supervise.Wait()
	stopped = true
	if runtime.GOOS == "linux" {
		for _, rec := range last.Workers {
			if workerRuns(rec.Pid, rec.Created) {
				t.Fatalf("executor %d outlived its supervisor", rec.Pid)
			}
		}
		if status, _ := readSupervisorStatus(t, statusPath); len(status.Workers) != 0 {
			t.Fatalf("a stopped supervisor still records executors: %+v", status)
		}
	}
}
