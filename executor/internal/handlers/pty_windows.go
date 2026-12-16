//go:build windows

package handlers

import (
	"context"
	"encoding/base64"
	"fmt"

	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/winproc"
)

// ptySession is a legacy pty.open terminal, owned by one connection.
type ptySession struct {
	proc *winproc.Process
}

// PtyOpen starts a shell on a new pseudoconsole (ConPTY) and streams its output
// back via the stream callback (channel "pty") until the shell exits. It blocks
// until exit, then returns the exit code — mirroring exec.start's long-RPC shape.
func (h *Handlers) PtyOpen(ctx context.Context, params map[string]any, onStream StreamFunc) (any, error) {
	if h.disableShell {
		return nil, fmt.Errorf("shell/PTY execution is disabled on this executor (--disable-shell)")
	}
	ptyID := stringParam(params, "ptyId")
	if ptyID == "" {
		return nil, fmt.Errorf("missing ptyId")
	}
	cwd, err := h.guardedExistingPath(params, "cwd")
	if err != nil {
		return nil, err
	}
	cmdArgs := stringSliceParam(params, "cmd")
	if len(cmdArgs) == 0 {
		cmdArgs = interactiveShell()
	}
	proc, err := winproc.Start(winproc.Options{
		Args:    cmdArgs,
		Dir:     cwd,
		Env:     commandEnv(false, params),
		Console: true,
		Cols:    uint16(intParam(params, "cols", 80)),
		Rows:    uint16(intParam(params, "rows", 24)),
	})
	if err != nil {
		return nil, err
	}

	session := &ptySession{proc: proc}
	h.ptyMu.Lock()
	if h.ptySessions[ptyID] != nil {
		h.ptyMu.Unlock()
		_ = proc.Kill()
		_ = proc.Close()
		proc.Wait()
		return nil, fmt.Errorf("ptyId %q is already open", ptyID)
	}
	h.ptySessions[ptyID] = session
	h.ptyMu.Unlock()
	onStream(protocol.ChannelPtyReady, nil)

	sessionDone := make(chan struct{})
	defer func() {
		close(sessionDone)
		h.ptyMu.Lock()
		if h.ptySessions[ptyID] == session {
			delete(h.ptySessions, ptyID)
		}
		h.ptyMu.Unlock()
		_ = proc.Close()
	}()

	// Kill the terminal when the context is cancelled (server sent rpc_cancel).
	go func() {
		select {
		case <-ctx.Done():
			_ = proc.Kill()
		case <-sessionDone:
		}
	}()

	// The console's output ends once it is closed after the shell exits (Wait).
	exitCode := make(chan int, 1)
	go func() { exitCode <- proc.Wait() }()
	buf := make([]byte, 32*1024)
	for {
		n, readErr := proc.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			onStream(protocol.ChannelPty, chunk)
		}
		if readErr != nil {
			break
		}
	}
	return map[string]any{"exitCode": <-exitCode}, nil
}

// PtyWrite writes bytes to a live terminal's input.
func (h *Handlers) PtyWrite(params map[string]any) (any, error) {
	ptyID := stringParam(params, "ptyId")
	data, err := base64.StdEncoding.DecodeString(stringParam(params, "dataB64"))
	if err != nil {
		return nil, fmt.Errorf("invalid base64: %w", err)
	}
	session := h.ptySession(ptyID)
	if session == nil {
		return nil, fmt.Errorf("unknown ptyId %q", ptyID)
	}
	if _, err := session.proc.Write(data); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// PtyResize changes a live terminal's size.
func (h *Handlers) PtyResize(params map[string]any) (any, error) {
	ptyID := stringParam(params, "ptyId")
	session := h.ptySession(ptyID)
	if session == nil {
		return nil, fmt.Errorf("unknown ptyId %q", ptyID)
	}
	cols := uint16(intParam(params, "cols", 80))
	rows := uint16(intParam(params, "rows", 24))
	if err := session.proc.Resize(cols, rows); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// PtyKill terminates a live terminal and everything it started.
func (h *Handlers) PtyKill(params map[string]any) (any, error) {
	if session := h.ptySession(stringParam(params, "ptyId")); session != nil {
		_ = session.proc.Kill()
	}
	return map[string]any{}, nil
}

func (h *Handlers) ptySession(id string) *ptySession {
	h.ptyMu.Lock()
	defer h.ptyMu.Unlock()
	return h.ptySessions[id]
}

// PtySupported reports whether interactive PTYs are available on this platform.
func PtySupported() bool { return true }
