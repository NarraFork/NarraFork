// Package rpc carries the wire protocol between the NarraFork server and this
// executor (local or on a device). Method names, payloads, stream channels and
// feature names come from package protocol, generated from shared/executor-protocol;
// the connection frames here mirror server/lib/agent/execution/rpc-types.ts by
// hand. Keep those in sync and bump ProtocolVersion on any breaking change.
package rpc

import (
	"encoding/json"
	"strings"

	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/wire"
)

const ProtocolVersion = 1

// Feature names live in package protocol, generated from shared/executor-protocol.

// ── Frame envelope ────────────────────────────────────────────────────────────

// Frame is the common shape used to peek at a message's type before decoding
// it into a concrete frame struct.
type Frame struct {
	Type string `json:"type"`
}

// ── Handshake ───────────────────────────────────────────────────────────────

type AuthInitFrame struct {
	Type          string `json:"type"` // "auth_init"
	AuthVersion   int    `json:"authVersion"`
	DeviceRef     string `json:"deviceRef"`
	ExecutorNonce string `json:"executorNonce"`
}

type AuthChallengeFrame struct {
	Type          string `json:"type"` // "auth_challenge"
	AuthVersion   int    `json:"authVersion"`
	DeviceRef     string `json:"deviceRef"`
	ExecutorNonce string `json:"executorNonce"`
	ServerNonce   string `json:"serverNonce"`
	Proof         string `json:"proof"`
}

type AuthProofFrame struct {
	Type          string `json:"type"` // "auth_proof"
	AuthVersion   int    `json:"authVersion"`
	DeviceRef     string `json:"deviceRef"`
	ExecutorNonce string `json:"executorNonce"`
	ServerNonce   string `json:"serverNonce"`
	Proof         string `json:"proof"`
}

type Platform struct {
	OS             string `json:"os"`
	Arch           string `json:"arch"`
	ShellPath      string `json:"shellPath,omitempty"`
	ShellType      string `json:"shellType,omitempty"`
	ShellLoginWrap bool   `json:"shellLoginWrap,omitempty"`
}

type Capabilities struct {
	Git      bool     `json:"git"`
	Ripgrep  bool     `json:"ripgrep"`
	Pty      bool     `json:"pty"`
	Shell    bool     `json:"shell"`
	Features []string `json:"features,omitempty"`
}

// MarshalJSON keeps the capability rollout additive: every executor built from
// this package advertises canonical fs.stat support, while a legacy hello that
// is merely decoded remains unchanged and continues to lack the feature.
func (c Capabilities) MarshalJSON() ([]byte, error) {
	features := append([]string(nil), c.Features...)
	for _, required := range []string{
		protocol.FeatureFsStatResolvedPathV1,
		protocol.FeatureFsReadAtomicResolvedPathV1,
		protocol.FeatureFsWriteAtomicResolvedPathV1,
		protocol.FeatureGlobBoundedV1,
		protocol.FeatureFsReadBoundedV1,
		protocol.FeatureFsReadOffsetV1,
		protocol.FeatureFsConditionalWriteV1,
		protocol.FeatureFsMkdirExclusiveV1,
		protocol.FeatureGitWorkspaceV1,
		protocol.FeatureGitWorkspaceWatchV1,
		protocol.FeatureGitWorkspaceStatusV1,
		protocol.FeatureGitLineStatsV1,
		protocol.FeatureGitCommitPreviewV1,
		protocol.FeatureGitBranchesV1,
		protocol.FeatureGitBranchSwitchV1,
		protocol.FeatureGitRemoteSyncV1,
		protocol.FeatureEditorRawReadV1,
	} {
		seen := false
		for _, feature := range features {
			if feature == required {
				seen = true
				break
			}
		}
		if !seen {
			features = append(features, required)
		}
	}
	// Never let an arbitrary Features entry advertise unsupported os.Root semantics.
	filtered := features[:0]
	for _, feature := range features {
		if feature != protocol.FeatureFsCreateBoundParentV1 && !strings.HasPrefix(feature, "git.workspace.staging-") {
			filtered = append(filtered, feature)
		}
	}
	features = filtered
	if handlers.BoundParentCreationSupported() {
		features = append(features, protocol.FeatureFsCreateBoundParentV1)
	}
	return json.Marshal(struct {
		Git      bool     `json:"git"`
		Ripgrep  bool     `json:"ripgrep"`
		Pty      bool     `json:"pty"`
		Shell    bool     `json:"shell"`
		Features []string `json:"features,omitempty"`
	}{
		Git:      c.Git,
		Ripgrep:  c.Ripgrep,
		Pty:      c.Pty,
		Shell:    c.Shell,
		Features: features,
	})
}

// PathRuleFrame reports one enforced path guard rule to the server.
//
// Reporting only: the server never sends rules back. The executor's own config is
// the authority, and this exists so the UI can show the operator when a saved rule
// set has not been applied on the machine yet.
type PathRuleFrame struct {
	Action string `json:"action"`
	Path   string `json:"path"`
}

type HelloFrame struct {
	Type            string       `json:"type"` // "hello"
	ProtocolVersion int          `json:"protocolVersion"`
	DeviceRef       string       `json:"deviceRef"`
	Token           string       `json:"token,omitempty"`
	AgentVersion    string       `json:"agentVersion"`
	Platform        Platform     `json:"platform"`
	DefaultCwd      string       `json:"defaultCwd,omitempty"`
	Capabilities    Capabilities `json:"capabilities"`
	// PathRules is the ordered guard list in force. Optional and additive, so an
	// older server simply ignores it and no protocol bump is required. Always
	// non-nil when omitted is ambiguous: absent means "not reported", while an
	// empty array means "reported as unrestricted".
	PathRules []PathRuleFrame `json:"pathRules,omitempty"`
	// PathRulesUnrestricted distinguishes "no rules configured" from "did not
	// report", which an empty/omitted array alone cannot express.
	PathRulesUnrestricted bool `json:"pathRulesUnrestricted,omitempty"`
	// Draining: this executor no longer takes new sessions and serves only the
	// ones it holds, while a successor on the same device serves everything
	// else (Windows upgrades, see `supervise`). NarraFork keeps such a
	// connection beside the device's current one rather than replacing it.
	Draining bool `json:"draining,omitempty"`
}

type HelloAckFrame struct {
	Type      string  `json:"type"` // "hello_ack"
	OK        bool    `json:"ok"`
	Error     string  `json:"error,omitempty"`
	SessionID string  `json:"sessionId,omitempty"`
	Limits    *Limits `json:"limits,omitempty"`
}

type Limits struct {
	MaxRpcBytes  int64 `json:"maxRpcBytes"`
	RpcTimeoutMs int64 `json:"rpcTimeoutMs"`
}

// ── RPC frames ────────────────────────────────────────────────────────────────

type RequestFrame struct {
	Type   string         `json:"type"` // "rpc"
	ID     string         `json:"id"`
	Method string         `json:"method"`
	Params map[string]any `json:"params"`
}

type StreamFrame struct {
	Type     string `json:"type"` // "rpc_stream"
	ID       string `json:"id"`
	Channel  string `json:"channel,omitempty"`
	ChunkB64 string `json:"chunkB64"`
}

type ResultFrame struct {
	Type   string `json:"type"` // "rpc_result"
	ID     string `json:"id"`
	OK     bool   `json:"ok"`
	Result any    `json:"result,omitempty"`
	Error  string `json:"error,omitempty"`
}

type CancelFrame struct {
	Type string `json:"type"` // "rpc_cancel"
	ID   string `json:"id"`
}

// ── Binary chunk frame codec (re-exported from the wire leaf package) ───────

const (
	TransferFrameMagic     = wire.FrameMagic
	TransferFrameTypeChunk = wire.FrameTypeChunk
)

// ChunkFrameHeader aliases the wire header type.
type ChunkFrameHeader = wire.ChunkFrameHeader

// EncodeChunkFrame builds a binary chunk frame from a header + raw payload.
func EncodeChunkFrame(header ChunkFrameHeader, payload []byte) ([]byte, error) {
	return wire.EncodeChunkFrame(header, payload)
}

// IsChunkFrame reports whether a binary message is a transfer chunk frame.
func IsChunkFrame(b []byte) bool { return wire.IsChunkFrame(b) }

// DecodeChunkFrame parses a binary chunk frame. Returns ok=false when invalid.
func DecodeChunkFrame(b []byte) (ChunkFrameHeader, []byte, bool) {
	return wire.DecodeChunkFrame(b)
}
