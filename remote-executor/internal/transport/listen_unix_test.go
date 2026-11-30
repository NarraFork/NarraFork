//go:build !windows

package transport

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/narrafork/remote-executor/internal/config"
	"github.com/narrafork/remote-executor/internal/handlers"
	"github.com/narrafork/remote-executor/internal/rpc"
)

// shortSocketDir returns a private directory with a short path: sun_path is
// limited to ~104 bytes, which t.TempDir() can exceed on macOS.
func shortSocketDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "nfx")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sockDir := filepath.Join(dir, "run")
	if err := os.Mkdir(sockDir, 0o700); err != nil {
		t.Fatal(err)
	}
	return sockDir
}

func unixServer(t *testing.T, path, token string) *Server {
	t.Helper()
	root := t.TempDir()
	cfg := &config.Config{
		ListenAddr: config.UnixListenPrefix + path,
		DeviceRef:  "local",
		Token:      token,
		AllowRoots: []string{root},
		DefaultCwd: root,
	}
	h := handlers.New(handlers.NewPathGuard(cfg.AllowRoots), 10*1024*1024)
	return NewServer(cfg, rpc.NewDispatcher(h), rpc.Platform{OS: "linux", Arch: "amd64"}, rpc.Capabilities{})
}

// runUntilListening starts the server and waits for the socket, or returns Run's error.
func runUntilListening(t *testing.T, server *Server, path string) (context.CancelFunc, error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- server.Run(ctx) }()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		select {
		case err := <-done:
			cancel()
			return nil, err
		default:
		}
		if conn, err := net.Dial("unix", path); err == nil {
			_ = conn.Close()
			return cancel, nil
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	t.Fatal("unix listener did not start")
	return nil, nil
}

func dialUnix(ctx context.Context, path string) (*websocket.Conn, error) {
	client := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}}
	conn, _, err := websocket.Dial(ctx, "ws://local/ws/device", &websocket.DialOptions{
		HTTPClient:      client,
		CompressionMode: websocket.CompressionDisabled,
	})
	return conn, err
}

func TestUnixSocketDirectModeEndToEnd(t *testing.T) {
	const token = "rdev_unix_test"
	dir := shortSocketDir(t)
	path := filepath.Join(dir, "executor.sock")
	cancel, err := runUntilListening(t, unixServer(t, path, token), path)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()

	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode()&os.ModeSocket == 0 || info.Mode().Perm() != 0o600 {
		t.Fatalf("socket mode %v, want a 0600 socket", info.Mode())
	}

	ctx, done := context.WithTimeout(context.Background(), 10*time.Second)
	defer done()
	conn, err := dialUnix(ctx, path)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()
	conn.SetReadLimit(64 * 1024 * 1024)
	// The same mutual HMAC handshake as TCP direct mode: the socket's permissions
	// are not the only check.
	performDirectHandshake(t, ctx, conn, token)
	if err := writeJSON(ctx, conn, rpc.RequestFrame{Type: "rpc", ID: "p1", Method: "system.ping"}); err != nil {
		t.Fatal(err)
	}
	if res := readResult(t, ctx, conn, "p1"); !res.OK {
		t.Fatalf("system.ping failed: %s", res.Error)
	}

	// Shutdown removes the socket file.
	cancel()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("socket file was not removed on shutdown")
}

func TestUnixSocketRefusesSharedDirectory(t *testing.T) {
	dir := shortSocketDir(t)
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "executor.sock")
	_, err := runUntilListening(t, unixServer(t, path, "rdev_x"), path)
	if err == nil || !strings.Contains(err.Error(), "accessible to other users") {
		t.Fatalf("err = %v", err)
	}
}

func TestUnixSocketCreatesMissingPrivateDirectory(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "sub", "executor.sock")
	cancel, err := runUntilListening(t, unixServer(t, path, "rdev_x"), path)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()
	info, err := os.Stat(filepath.Dir(path))
	if err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode %v, err %v", info.Mode(), err)
	}
}

func TestUnixSocketReplacesStaleSocket(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "executor.sock")
	// A socket file left by an executor that is gone: nobody answers on it.
	stale, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	stale.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = stale.Close()
	cancel, err := runUntilListening(t, unixServer(t, path, "rdev_x"), path)
	if err != nil {
		t.Fatal(err)
	}
	cancel()
}

func TestUnixSocketRefusesLiveSocket(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "executor.sock")
	live, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	go func() {
		for {
			conn, err := live.Accept()
			if err != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	err = unixServer(t, path, "rdev_x").Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "already listening") {
		t.Fatalf("err = %v", err)
	}
}

func TestUnixSocketLeavesLiveDatagramSocket(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "executor.sock")
	// A stream connect to a live datagram socket fails, but not because it is stale.
	live, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: path, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	defer live.Close()
	// Bounded: a server that wrongly takes the path over would serve until cancelled.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err = unixServer(t, path, "rdev_x").Run(ctx)
	if err == nil || !strings.Contains(err.Error(), "refusing to replace") {
		t.Fatalf("err = %v", err)
	}
	// Its owner still receives datagrams at that path.
	sender, err := net.DialUnix("unixgram", nil, &net.UnixAddr{Name: path, Net: "unixgram"})
	if err != nil {
		t.Fatalf("datagram socket is gone: %v", err)
	}
	defer sender.Close()
	if _, err := sender.Write([]byte("still here")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 16)
	_ = live.SetReadDeadline(time.Now().Add(2 * time.Second))
	if n, _, err := live.ReadFromUnix(buf); err != nil || string(buf[:n]) != "still here" {
		t.Fatalf("read %q, %v", buf[:n], err)
	}
}

func TestUnixSocketRefusesNonSocketPath(t *testing.T) {
	path := filepath.Join(shortSocketDir(t), "executor.sock")
	if err := os.WriteFile(path, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}
	err := unixServer(t, path, "rdev_x").Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "not a socket") {
		t.Fatalf("err = %v", err)
	}
	if data, _ := os.ReadFile(path); string(data) != "keep me" {
		t.Fatal("non-socket file was replaced")
	}
}
