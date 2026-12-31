// Package handlers implements the RPC methods the executor exposes: filesystem
// primitives, glob, grep, command execution, and git diagnostics. Each method
// takes decoded params and returns a JSON-serialisable result or an error.
package handlers

import (
	"fmt"
	"strings"
	"sync"

	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/session"
)

// StreamFunc is invoked by streaming methods (exec) to push output chunks back
// to the server. channel is "stdout" or "stderr".
type StreamFunc func(channel string, chunk []byte)

// Handlers holds executor state (path guard + limits). PTY sessions are scoped
// to one transport connection so a reconnect cannot access or replace an old
// connection's terminals.
type Handlers struct {
	guard        *PathGuard
	maxRpcBytes  int64
	disableShell bool
	editor       *EditorEngine

	ptyMu       sync.Mutex
	ptySessions map[string]*ptySession

	// sessions is process-wide and shared by every connection (unlike
	// ptySessions above, which belongs to one connection).
	sessions *session.Manager
	// peerHolds tells whether the other executor on this device (a draining
	// predecessor, see SetPeerSessions) holds a session id.
	peerHolds func(id string) bool
	// reexec replaces the program in place (executor.reexec); nil when not offered.
	reexec ReexecFunc
	// drain hands new sessions to a successor (executor.drain); nil when not offered.
	drain DrainFunc
	// proxyEnv enables executor.proxyEnv (the local NarraFork only).
	proxyEnv bool
	// upgrader takes a new program from NarraFork (executor.upgrade*); nil when not offered.
	upgrader Upgrader
}

func New(guard *PathGuard, maxRpcBytes int64) *Handlers {
	if maxRpcBytes <= 0 {
		maxRpcBytes = 10 * 1024 * 1024
	}
	return &Handlers{
		guard:       guard,
		maxRpcBytes: maxRpcBytes,
		ptySessions: make(map[string]*ptySession),
	}
}

// NewWithOptions creates a Handlers with additional options.
func NewWithOptions(guard *PathGuard, maxRpcBytes int64, disableShell bool) *Handlers {
	h := New(guard, maxRpcBytes)
	h.disableShell = disableShell
	return h
}

// ConnectionScoped returns a handler set with the same immutable configuration
// and a fresh PTY registry for one transport connection.
func (h *Handlers) ConnectionScoped() *Handlers {
	scoped := NewWithOptions(h.guard, h.maxRpcBytes, h.disableShell)
	scoped.editor = h.editor
	scoped.sessions = h.sessions
	scoped.reexec = h.reexec
	scoped.drain = h.drain
	scoped.proxyEnv = h.proxyEnv
	scoped.upgrader = h.upgrader
	scoped.peerHolds = h.peerHolds
	return scoped
}

// requiredPath checks the decoded path param named key: present (a value of the
// wrong type decodes as "") and free of NUL bytes.
func requiredPath(key, raw string) (string, error) {
	if raw == "" {
		return "", fmt.Errorf("missing %q parameter", key)
	}
	if strings.ContainsRune(raw, 0) {
		return "", fmt.Errorf("invalid %q parameter: path contains NUL byte", key)
	}
	return raw, nil
}

// existingPath validates the decoded path param named key, which must already exist.
func (h *Handlers) existingPath(key, raw string) (string, error) {
	path, err := requiredPath(key, raw)
	if err != nil {
		return "", err
	}
	return h.guard.CheckExisting(path)
}

// createPath validates the decoded path param named key, which the operation may create.
func (h *Handlers) createPath(key, raw string) (string, error) {
	path, err := requiredPath(key, raw)
	if err != nil {
		return "", err
	}
	return h.guard.CheckCreate(path)
}

// decodeParams reads params into a generated params type; see protocol.DecodeParams.
func decodeParams(params map[string]any, out any) protocol.Assigned {
	assigned, err := protocol.DecodeParams(params, out)
	if err != nil {
		// Only a programming error (a non-struct target) gets here.
		panic(err)
	}
	return assigned
}

// intOr reads an optional decoded integer, falling back to def when it was
// absent or not a number.
func intOr(v *int64, def int64) int64 {
	if v == nil {
		return def
	}
	return *v
}
