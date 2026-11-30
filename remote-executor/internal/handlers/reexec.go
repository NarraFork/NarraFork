package handlers

import (
	"fmt"

	"github.com/narrafork/remote-executor/internal/protocol"
)

// FeatureExecutorReexecV1 advertises executor.reexec (generated from
// shared/executor-protocol).
const FeatureExecutorReexecV1 = protocol.FeatureExecutorReexecV1

// ReexecFunc replaces the executor's program in place: it prepares the handoff
// and returns, and the exec follows once the reply has been sent.
type ReexecFunc func(program, sha256 string) error

// SetReexec enables executor.reexec. Only an executor serving its local
// NarraFork installs it (see cmd/narrafork-executor).
func (h *Handlers) SetReexec(fn ReexecFunc) { h.reexec = fn }

// ExecutorReexec handles executor.reexec.
func (h *Handlers) ExecutorReexec(params map[string]any) (any, error) {
	if h.reexec == nil {
		return nil, fmt.Errorf("this executor cannot replace its program in place")
	}
	var p protocol.ExecutorReexecParams
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	if p.Program == "" || p.Sha256 == "" {
		return nil, fmt.Errorf("program and sha256 are required")
	}
	if err := h.reexec(p.Program, p.Sha256); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}
