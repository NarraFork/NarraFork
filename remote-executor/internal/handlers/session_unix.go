//go:build !windows

package handlers

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"github.com/narrafork/remote-executor/internal/session"
)

// child is a session's process, reaped by pid: the process may have been
// started by a previous image of this executor (in-place exec), so there is no
// exec.Cmd to wait on.
type child struct {
	pid int

	mu     sync.Mutex
	reaped bool
}

// wait reaps the child. Signals are never sent after this: the pid could then
// name an unrelated process.
func (c *child) wait() syscall.WaitStatus {
	var ws syscall.WaitStatus
	for {
		_, err := syscall.Wait4(c.pid, &ws, 0, nil)
		if !errors.Is(err, syscall.EINTR) {
			break
		}
	}
	c.mu.Lock()
	c.reaped = true
	c.mu.Unlock()
	return ws
}

// PID implements session.PIDReporter.
func (c *child) PID() int { return c.pid }

// signal runs fn while the pid still names the child (unreaped).
func (c *child) signal(fn func(pid int)) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.reaped {
		fn(c.pid)
	}
}

// exitCode is the exit status, or -1 when a signal ended the process (as
// os.ProcessState.ExitCode reports).
func exitCode(ws syscall.WaitStatus) int {
	if ws.Exited() {
		return ws.ExitStatus()
	}
	return -1
}

// startedChild releases Go's handle on a started command: the child is
// reaped by pid (child.wait), never through exec.Cmd.
func startedChild(cmd *exec.Cmd) child {
	pid := cmd.Process.Pid
	_ = cmd.Process.Release()
	return child{pid: pid}
}

// handedProcess describes a session process to a new image.
type handedProcess struct {
	Pid int `json:"pid"`
	FD  int `json:"fd"`
	// DeadlineUnixMs: an exec session's deadline (0: none); DeadlineFired: it
	// already passed and the command was stopped.
	DeadlineUnixMs int64 `json:"deadlineUnixMs,omitempty"`
	DeadlineFired  bool  `json:"deadlineFired,omitempty"`
}

// ptyProcess is a session.Process backed by a Unix PTY. pty.Start makes the
// child a session leader, so its process group id equals its pid.
type ptyProcess struct {
	child
	ptmx *os.File
	out  *fdReader
}

// startPtyProcess starts cmdArgs on a new PTY. No context is attached: the
// process lives until it exits or the session is killed.
func startPtyProcess(cmdArgs []string, cwd string, env []string, cols, rows uint16) (session.Process, error) {
	cmd := exec.Command(cmdArgs[0], cmdArgs[1:]...)
	cmd.Dir = cwd
	cmd.Env = env
	ptmx, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cols, Rows: rows})
	if err != nil {
		return nil, err
	}
	return &ptyProcess{child: startedChild(cmd), ptmx: ptmx, out: newFDReader(ptmx)}, nil
}

func (p *ptyProcess) Read(b []byte) (int, error)  { return p.out.Read(b) }
func (p *ptyProcess) Write(b []byte) (int, error) { return p.ptmx.Write(b) }

func (p *ptyProcess) Resize(cols, rows uint16) error {
	return pty.Setsize(p.ptmx, &pty.Winsize{Cols: cols, Rows: rows})
}

// Kill stops everything the terminal started. An interactive shell with job
// control puts each job in its own process group, so signalling the shell's
// group alone would leave `cmd &` jobs running; the whole PTY session (whose
// id is the shell's pid, since pty.Start makes it a session leader) is stopped.
func (p *ptyProcess) Kill() error {
	p.signal(func(pid int) {
		killPtySession(pid)
		// Best effort: the session kill usually stops the shell already.
		_ = syscall.Kill(pid, syscall.SIGKILL)
	})
	return nil
}

func (p *ptyProcess) Wait() int    { return exitCode(p.wait()) }
func (p *ptyProcess) Close() error { return p.out.Close() }

func (p *ptyProcess) Pause() error { return p.out.Pause() }
func (p *ptyProcess) Resume()      { p.out.Resume() }

func (p *ptyProcess) HandoffProcess() (json.RawMessage, []int, error) {
	fd := p.out.rawFD()
	data, err := json.Marshal(handedProcess{Pid: p.pid, FD: fd})
	return data, []int{fd}, err
}

// execProcess is a session.Process for a shell command without a terminal:
// stdout and stderr share one pipe whose write end only the command holds, so
// output survives this executor's readers falling behind or detaching. The
// command is a session leader (setsid), so Kill reaches everything it started,
// including descendants that moved to another process group.
type execProcess struct {
	child
	out        *fdReader
	deadline   *time.Timer
	deadlineAt time.Time

	stateMu       sync.Mutex
	deadlineFired bool
	signaled      bool
}

// startExecProcess starts cmdArgs with stdin from /dev/null. A positive timeout
// kills the command when it expires, whether or not anyone is attached.
func startExecProcess(cmdArgs []string, cwd string, env []string, timeout time.Duration) (session.Process, error) {
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(cmdArgs[0], cmdArgs[1:]...)
	cmd.Dir = cwd
	cmd.Env = env
	cmd.Stdout = w
	cmd.Stderr = w
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		_ = r.Close()
		_ = w.Close()
		return nil, err
	}
	// Only the command (and what it starts) may hold the write end, so the read
	// side sees end of output once they have all exited or closed it.
	_ = w.Close()
	p := &execProcess{child: startedChild(cmd), out: newFDReader(r)}
	if timeout > 0 {
		p.armDeadline(time.Now().Add(timeout))
	}
	return p, nil
}

// armDeadline kills the command at `at` (at once if it has passed).
func (p *execProcess) armDeadline(at time.Time) {
	p.deadlineAt = at
	p.deadline = time.AfterFunc(time.Until(at), func() {
		p.stateMu.Lock()
		p.deadlineFired = true
		p.stateMu.Unlock()
		_ = p.Kill()
	})
}

func (p *execProcess) Read(b []byte) (int, error) { return p.out.Read(b) }

func (p *execProcess) Write([]byte) (int, error) {
	return 0, errors.New("exec sessions take no input")
}

func (p *execProcess) Resize(uint16, uint16) error { return nil }

// Kill stops the command's whole session. After the command has been reaped
// its pid may name an unrelated process, so nothing is signalled then.
func (p *execProcess) Kill() error {
	p.signal(func(pid int) {
		killExecSession(pid)
		_ = syscall.Kill(pid, syscall.SIGKILL)
	})
	return nil
}

func (p *execProcess) Wait() int {
	ws := p.wait()
	if p.deadline != nil {
		p.deadline.Stop()
	}
	p.stateMu.Lock()
	// A command that exited on its own just as the deadline fired is not a
	// timeout: only a signal ending it after the deadline counts.
	p.signaled = ws.Signaled()
	p.stateMu.Unlock()
	return exitCode(ws)
}

// TimedOut reports whether the deadline stopped the command (session.DeadlineReporter):
// the deadline fired and the command ended by a signal, not by exiting itself.
func (p *execProcess) TimedOut() bool {
	p.stateMu.Lock()
	defer p.stateMu.Unlock()
	return p.deadlineFired && p.signaled
}

func (p *execProcess) Close() error { return p.out.Close() }

func (p *execProcess) Pause() error { return p.out.Pause() }
func (p *execProcess) Resume()      { p.out.Resume() }

func (p *execProcess) HandoffProcess() (json.RawMessage, []int, error) {
	fd := p.out.rawFD()
	h := handedProcess{Pid: p.pid, FD: fd}
	if !p.deadlineAt.IsZero() {
		h.DeadlineUnixMs = p.deadlineAt.UnixMilli()
		p.stateMu.Lock()
		h.DeadlineFired = p.deadlineFired
		p.stateMu.Unlock()
	}
	data, err := json.Marshal(h)
	return data, []int{fd}, err
}

// sessionAdopter rebuilds handed-over session processes in a new image.
type sessionAdopter struct{}

// SessionAdopter is the session.Adopter for processes started by this package.
func SessionAdopter() session.Adopter { return sessionAdopter{} }

func (sessionAdopter) Adopt(kind string, raw json.RawMessage) (session.Process, error) {
	var h handedProcess
	if err := json.Unmarshal(raw, &h); err != nil {
		return nil, err
	}
	if h.Pid <= 0 || h.FD < 0 {
		return nil, errors.New("invalid handed-over process")
	}
	if kind != "pty" && kind != "exec" {
		return nil, fmt.Errorf("unknown session kind %q", kind)
	}
	// Ours again: children started from now on must not inherit it.
	syscall.CloseOnExec(h.FD)
	file := os.NewFile(uintptr(h.FD), fmt.Sprintf("session-%s", kind))
	if file == nil {
		return nil, errors.New("invalid handed-over descriptor")
	}
	if kind == "pty" {
		return &ptyProcess{child: child{pid: h.Pid}, ptmx: file, out: newFDReader(file)}, nil
	}
	p := &execProcess{child: child{pid: h.Pid}, out: newFDReader(file)}
	if h.DeadlineUnixMs > 0 {
		p.deadlineFired = h.DeadlineFired
		if !h.DeadlineFired {
			p.armDeadline(time.UnixMilli(h.DeadlineUnixMs))
		} else {
			p.deadlineAt = time.UnixMilli(h.DeadlineUnixMs)
		}
	}
	return p, nil
}

func (sessionAdopter) Discard(raw json.RawMessage) {
	var h handedProcess
	if json.Unmarshal(raw, &h) == nil && h.FD >= 0 {
		_ = syscall.Close(h.FD)
	}
}

// Abandon stops a handed-over process that cannot be adopted. It is still this
// process's unreaped child (the previous image froze reaping), so its pid
// cannot name anything else: its whole session is stopped, then it is reaped.
func (sessionAdopter) Abandon(kind string, raw json.RawMessage) {
	var h handedProcess
	if json.Unmarshal(raw, &h) != nil {
		return
	}
	if h.FD >= 0 {
		_ = syscall.Close(h.FD)
	}
	if h.Pid <= 0 {
		return
	}
	if kind == "pty" {
		killPtySession(h.Pid)
	} else {
		killExecSession(h.Pid)
	}
	_ = syscall.Kill(h.Pid, syscall.SIGKILL)
	go (&child{pid: h.Pid}).wait()
}
