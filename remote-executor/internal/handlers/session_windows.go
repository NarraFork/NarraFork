//go:build windows

package handlers

import (
	"encoding/json"
	"fmt"
	"sync"
	"time"

	"github.com/narrafork/remote-executor/internal/session"
	"github.com/narrafork/remote-executor/internal/winproc"
)

// startPtyProcess starts cmdArgs on a new pseudoconsole (ConPTY), in a job of
// its own so Kill reaches everything the terminal started.
func startPtyProcess(cmdArgs []string, cwd string, env []string, cols, rows uint16) (session.Process, error) {
	return winproc.Start(winproc.Options{
		Args:    cmdArgs,
		Dir:     cwd,
		Env:     env,
		Console: true,
		Cols:    cols,
		Rows:    rows,
	})
}

// execProcess is a session.Process for a command without a terminal: stdin is
// NUL, stdout and stderr share one pipe that only the command (and what it
// starts) holds, and its job lets Kill and the deadline stop all of it.
type execProcess struct {
	*winproc.Process
	deadline *time.Timer

	mu            sync.Mutex
	deadlineFired bool
}

// startExecProcess starts cmdArgs. A positive timeout stops the command when
// it expires, whether or not anyone is attached.
func startExecProcess(cmdArgs []string, cwd string, env []string, timeout time.Duration) (session.Process, error) {
	proc, err := winproc.Start(winproc.Options{Args: cmdArgs, Dir: cwd, Env: env})
	if err != nil {
		return nil, err
	}
	p := &execProcess{Process: proc}
	if timeout > 0 {
		p.deadline = time.AfterFunc(timeout, func() {
			p.mu.Lock()
			p.deadlineFired = true
			p.mu.Unlock()
			_ = p.Kill()
		})
	}
	return p, nil
}

func (p *execProcess) Wait() int {
	code := p.Process.Wait()
	if p.deadline != nil {
		p.deadline.Stop()
	}
	return code
}

// TimedOut reports whether the deadline stopped the command
// (session.DeadlineReporter): it fired and stopped the command while it still
// ran, not after it had exited on its own.
func (p *execProcess) TimedOut() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.deadlineFired && p.Terminated()
}

// SessionAdopter is never used on Windows: there is no in-place exec there.
func SessionAdopter() session.Adopter { return windowsAdopter{} }

type windowsAdopter struct{}

func (windowsAdopter) Adopt(string, json.RawMessage) (session.Process, error) {
	return nil, fmt.Errorf("sessions cannot be handed over on windows")
}

func (windowsAdopter) Discard(json.RawMessage) {}

func (windowsAdopter) Abandon(string, json.RawMessage) {}
