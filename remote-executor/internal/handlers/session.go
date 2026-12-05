package handlers

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	"github.com/narrafork/remote-executor/internal/protocol"
	"github.com/narrafork/remote-executor/internal/session"
)

// Session features, generated from shared/executor-protocol.
const (
	// FeatureSessionDurableV1 advertises the session.* methods: PTY sessions owned
	// by the executor process rather than by an RPC or connection, with a
	// sequence-numbered output journal that a new connection can resume from.
	FeatureSessionDurableV1 = protocol.FeatureSessionDurableV1
	// FeatureSessionExecV1 advertises `session.open { kind: "exec" }`: a shell
	// command without a terminal in the same durable session model.
	FeatureSessionExecV1 = protocol.FeatureSessionExecV1
	// FeatureSessionExecExactV1 advertises that exec sessions run `cmd` as the argv
	// and honor `exactEnv`.
	FeatureSessionExecExactV1 = protocol.FeatureSessionExecExactV1
	// FeatureSessionJournalDiskV1 advertises that session output and exit facts
	// are recorded on disk and survive an executor restart.
	FeatureSessionJournalDiskV1 = protocol.FeatureSessionJournalDiskV1
)

var errSessionsUnavailable = errors.New("durable sessions are not available on this executor")

// ErrHeldByPredecessor answers a call for a session the draining executor
// beside this one holds: NarraFork sends it there instead (or waits while that
// executor is not connected). Unlike "session not found", it does not mean the
// session is gone.
var ErrHeldByPredecessor = errors.New("session held by the previous executor")

// SetPeerSessions installs the check for sessions a draining predecessor on
// this device holds (its session records; see `supervise`).
func (h *Handlers) SetPeerSessions(holds func(id string) bool) { h.peerHolds = holds }

// elsewhere turns "not found" into ErrHeldByPredecessor for a session the
// predecessor holds.
func (h *Handlers) elsewhere(id string, err error) error {
	if errors.Is(err, session.ErrNotFound) && h.peerHolds != nil && h.peerHolds(id) {
		return ErrHeldByPredecessor
	}
	return err
}

// SetSessionManager installs the process-wide session manager. It is shared by
// every connection, so a reconnect sees the same sessions.
func (h *Handlers) SetSessionManager(m *session.Manager) { h.sessions = m }

// SessionsEnabled reports whether session.* methods are served.
func (h *Handlers) SessionsEnabled() bool { return h.sessions != nil }

func (h *Handlers) sessionManager() (*session.Manager, error) {
	if h.disableShell {
		return nil, fmt.Errorf("shell/PTY execution is disabled on this executor (--disable-shell)")
	}
	if h.sessions == nil {
		return nil, errSessionsUnavailable
	}
	return h.sessions, nil
}

// sessionParams decodes a request into its generated params type, requiring a sessionId.
func sessionParams[T any](params map[string]any, id func(*T) string) (*T, error) {
	var p T
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	if id(&p) == "" {
		return nil, fmt.Errorf("missing sessionId")
	}
	return &p, nil
}

// SessionOpen starts a PTY session and returns as soon as it is running. Unlike
// pty.open, the process is not tied to this request or its connection.
func (h *Handlers) SessionOpen(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionOpenParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	if p.Kind != "" && p.Kind != "pty" && p.Kind != "exec" {
		return nil, fmt.Errorf("unsupported session kind %q", p.Kind)
	}
	// Opened by the predecessor already (a retried open whose reply was lost):
	// starting it here as well would run it twice.
	if h.peerHolds != nil && h.peerHolds(p.SessionID) {
		return nil, ErrHeldByPredecessor
	}
	// The working directory is resolved only once the id is reserved (in the start
	// functions below): resolving it can block (a slow mount), and a stop that
	// arrives meanwhile must find the session starting, not "not found", or the
	// command would start after its owner gave it up.
	if p.Kind == "exec" {
		// The caller's own argv (the local NarraFork runs its shell exactly as it
		// would itself), or the command through the login shell's -c.
		argv := p.Cmd
		if len(argv) == 0 {
			if p.Command == "" {
				return nil, fmt.Errorf("missing command")
			}
			shell, shellArgs := loginShell(p.Command)
			argv = append([]string{shell}, shellArgs...)
		}
		env := commandEnvWith(p.FreshEnv, p.ExactEnv, p.Env)
		// The executor enforces the deadline itself, so it holds while NarraFork is
		// away; 0 means no deadline.
		timeout := time.Duration(valueOr(p.TimeoutMs, 0)) * time.Millisecond
		info, err := m.Open(p.SessionID, "exec", func() (session.Process, error) {
			cwd, err := resolveSessionCwd(h, p.Cwd)
			if err != nil {
				return nil, err
			}
			return startExecProcess(argv, cwd, env, timeout)
		})
		return openReporting(p, info, err)
	}
	cmdArgs := p.Cmd
	if len(cmdArgs) == 0 {
		cmdArgs = interactiveShell()
	}
	cols := uint16(valueOr(p.Cols, 80))
	rows := uint16(valueOr(p.Rows, 24))
	// freshEnv: the caller sends the whole environment (the local NarraFork, whose
	// own may have changed since it started this executor), not changes to ours.
	env := commandEnvWith(p.FreshEnv, p.ExactEnv, p.Env)
	info, err := m.Open(p.SessionID, "pty", func() (session.Process, error) {
		cwd, err := resolveSessionCwd(h, p.Cwd)
		if err != nil {
			return nil, err
		}
		return startPtyProcess(cmdArgs, cwd, env, cols, rows)
	})
	return openReporting(p, info, err)
}

// openReporting answers "still starting" only to callers that asked for it
// (reportStarting); an older NarraFork knows only "already exists", which it
// adopts and later cleans up like any session it owns.
func openReporting(p *protocol.SessionOpenParams, info session.Info, err error) (any, error) {
	if errors.Is(err, session.ErrStarting) && !p.ReportStarting {
		return nil, session.ErrExists
	}
	if err != nil {
		return nil, err
	}
	return info, nil
}

// resolveSessionCwd checks a session's working directory against the path guard;
// a variable so tests can hold it.
var resolveSessionCwd = func(h *Handlers, cwd string) (string, error) {
	return h.guardedExistingPath(map[string]any{"cwd": cwd}, "cwd")
}

func valueOr(v *int64, def int64) int64 {
	if v == nil {
		return def
	}
	return *v
}

// SessionAttach streams a session's output from params.since until it exits.
// Cancelling the request (or losing the connection) only detaches.
func (h *Handlers) SessionAttach(ctx context.Context, params map[string]any, onStream StreamFunc) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionAttachParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	result, err := m.Attach(ctx, p.SessionID, p.Since, func(channel string, chunk []byte) {
		onStream(channel, chunk)
	})
	return result, h.elsewhere(p.SessionID, err)
}

// SessionWrite sends input; a repeated writeId is acknowledged without writing.
func (h *Handlers) SessionWrite(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionWriteParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(p.DataB64)
	if err != nil {
		return nil, fmt.Errorf("invalid base64: %w", err)
	}
	duplicate, err := m.Write(p.SessionID, data, p.WriteID)
	if err != nil {
		return nil, h.elsewhere(p.SessionID, err)
	}
	return protocol.SessionWriteResult{Duplicate: duplicate}, nil
}

func (h *Handlers) SessionResize(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionResizeParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	cols, rows := p.Cols, p.Rows
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	return map[string]any{}, h.elsewhere(p.SessionID, m.Resize(p.SessionID, uint16(cols), uint16(rows)))
}

func (h *Handlers) SessionKill(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionKillParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	return map[string]any{}, h.elsewhere(p.SessionID, m.Kill(p.SessionID, p.Release))
}

func (h *Handlers) SessionInfo(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionIDParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	info, err := m.Info(p.SessionID)
	if err != nil {
		return nil, h.elsewhere(p.SessionID, err)
	}
	return info, nil
}

func (h *Handlers) SessionList(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	return protocol.SessionListResult{Sessions: m.List()}, nil
}

func (h *Handlers) SessionRelease(params map[string]any) (any, error) {
	m, err := h.sessionManager()
	if err != nil {
		return nil, err
	}
	p, err := sessionParams(params, func(p *protocol.SessionIDParams) string { return p.SessionID })
	if err != nil {
		return nil, err
	}
	return map[string]any{}, h.elsewhere(p.SessionID, m.Release(p.SessionID))
}
