//go:build !windows

package handlers

import (
	"context"
	"encoding/base64"
	"fmt"
	"os"
	"os/exec"

	"github.com/creack/pty"

	"github.com/narrafork/executor/internal/protocol"
)

// ptySession is a legacy pty.open terminal, owned by one connection.
type ptySession struct {
	ptmx *os.File
	cmd  *exec.Cmd
}

// PtyOpen starts a shell attached to a new PTY and streams its output back via
// the stream callback (channel "pty") until the shell exits. It blocks until
// exit, then returns the exit code — mirroring exec.start's long-RPC shape.
func (h *Handlers) PtyOpen(ctx context.Context, params map[string]any, onStream StreamFunc) (any, error) {
	if h.disableShell {
		return nil, fmt.Errorf("shell/PTY execution is disabled on this executor (--disable-shell)")
	}
	var p protocol.PTYOpenParams
	assigned := decodeParams(params, &p)
	ptyID := p.PTYID
	if ptyID == "" {
		return nil, fmt.Errorf("missing ptyId")
	}
	cwd, err := h.existingPath("cwd", p.Cwd)
	if err != nil {
		return nil, err
	}
	cmdArgs := p.Cmd
	if len(cmdArgs) == 0 {
		cmdArgs = interactiveShell()
	}
	cols, rows := ptySize(p.Cols, p.Rows, assigned)

	cmd := exec.CommandContext(ctx, cmdArgs[0], cmdArgs[1:]...)
	cmd.Dir = cwd
	cmd.Env = commandEnv(false, p.Env)

	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		return nil, err
	}

	session := &ptySession{ptmx: ptmx, cmd: cmd}
	h.ptyMu.Lock()
	if h.ptySessions[ptyID] != nil {
		h.ptyMu.Unlock()
		_ = cmd.Process.Kill()
		_ = ptmx.Close()
		_ = cmd.Wait()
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
		_ = ptmx.Close()
	}()

	// Kill the PTY when the context is cancelled (server sent rpc_cancel).
	go func() {
		select {
		case <-ctx.Done():
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			_ = ptmx.Close()
		case <-sessionDone:
		}
	}()

	// Stream output until EOF (shell exit).
	buf := make([]byte, 32*1024)
	for {
		n, readErr := ptmx.Read(buf)
		if n > 0 {
			chunk := make([]byte, n)
			copy(chunk, buf[:n])
			onStream(protocol.ChannelPty, chunk)
		}
		if readErr != nil {
			break
		}
	}

	waitErr := cmd.Wait()
	exitCode := exitCodeFromError(waitErr, cmd)
	return map[string]any{"exitCode": exitCode}, nil
}

// PtyWrite writes bytes to a live PTY's stdin.
func (h *Handlers) PtyWrite(params map[string]any) (any, error) {
	var p protocol.PTYWriteParams
	decodeParams(params, &p)
	ptyID := p.PTYID
	data, err := base64.StdEncoding.DecodeString(p.DataB64)
	if err != nil {
		return nil, fmt.Errorf("invalid base64: %w", err)
	}
	h.ptyMu.Lock()
	session := h.ptySessions[ptyID]
	h.ptyMu.Unlock()
	if session == nil {
		return nil, fmt.Errorf("unknown ptyId %q", ptyID)
	}
	if _, err := session.ptmx.Write(data); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// PtyResize changes a live PTY's window size.
func (h *Handlers) PtyResize(params map[string]any) (any, error) {
	var p protocol.PTYResizeParams
	assigned := decodeParams(params, &p)
	ptyID := p.PTYID
	cols, rows := ptySize(p.Cols, p.Rows, assigned)
	h.ptyMu.Lock()
	session := h.ptySessions[ptyID]
	h.ptyMu.Unlock()
	if session == nil {
		return nil, fmt.Errorf("unknown ptyId %q", ptyID)
	}
	if err := pty.Setsize(session.ptmx, &pty.Winsize{Cols: cols, Rows: rows}); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// PtyKill terminates a live PTY.
func (h *Handlers) PtyKill(params map[string]any) (any, error) {
	var p protocol.PTYKillParams
	decodeParams(params, &p)
	ptyID := p.PTYID
	h.ptyMu.Lock()
	session := h.ptySessions[ptyID]
	h.ptyMu.Unlock()
	if session == nil {
		return map[string]any{}, nil
	}
	if session.cmd.Process != nil {
		_ = session.cmd.Process.Kill()
	}
	_ = session.ptmx.Close()
	return map[string]any{}, nil
}

// PtySupported reports whether interactive PTYs are available on this platform.
func PtySupported() bool { return true }
