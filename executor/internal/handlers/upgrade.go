package handlers

import (
	"encoding/base64"
	"fmt"

	"github.com/narrafork/executor/internal/protocol"
)

// FeatureExecutorUpgradeV1 advertises executor.upgradeBegin and the methods
// that follow it (generated from shared/executor-protocol).
const FeatureExecutorUpgradeV1 = protocol.FeatureExecutorUpgradeV1

// Upgrader takes the executor's next program from NarraFork and switches to it.
type Upgrader interface {
	// Begin starts receiving a program, or reports what rules an upgrade out.
	Begin(params protocol.ExecutorUpgradeBeginParams) (protocol.ExecutorUpgradeBeginResult, error)
	Chunk(sha256 string, offset int64, data []byte) error
	// Commit checks the received program and switches to it once the reply has
	// been sent; queued means after the previous upgrade's sessions ended.
	Commit(sha256 string, gzip bool) (queued bool, err error)
}

// SetUpgrader enables executor.upgrade*. Not for the local NarraFork's own
// executor, which NarraFork replaces from its own disk (executor.reexec).
func (h *Handlers) SetUpgrader(u Upgrader) { h.upgrader = u }

var errNoUpgrader = fmt.Errorf("this executor is not upgraded over its connection")

// ExecutorUpgradeBegin handles executor.upgradeBegin.
func (h *Handlers) ExecutorUpgradeBegin(params map[string]any) (any, error) {
	if h.upgrader == nil {
		return nil, errNoUpgrader
	}
	var p protocol.ExecutorUpgradeBeginParams
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	return h.upgrader.Begin(p)
}

// ExecutorUpgradeChunk handles executor.upgradeChunk.
func (h *Handlers) ExecutorUpgradeChunk(params map[string]any) (any, error) {
	if h.upgrader == nil {
		return nil, errNoUpgrader
	}
	var p protocol.ExecutorUpgradeChunkParams
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	data, err := base64.StdEncoding.DecodeString(p.DataBase64)
	if err != nil {
		return nil, fmt.Errorf("invalid dataBase64: %w", err)
	}
	if err := h.upgrader.Chunk(p.Sha256, p.Offset, data); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// ExecutorUpgradeCommit handles executor.upgradeCommit.
func (h *Handlers) ExecutorUpgradeCommit(params map[string]any) (any, error) {
	if h.upgrader == nil {
		return nil, errNoUpgrader
	}
	var p protocol.ExecutorUpgradeCommitParams
	if err := protocol.Decode(params, &p); err != nil {
		return nil, err
	}
	queued, err := h.upgrader.Commit(p.Sha256, p.Gzip)
	if err != nil {
		return nil, err
	}
	return protocol.ExecutorUpgradeCommitResult{Queued: queued}, nil
}
