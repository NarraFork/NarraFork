// Package rpc defines the wire protocol between the NarraFork server and this
// executor (local or on a device). It mirrors server/lib/agent/execution/rpc-types.ts exactly.
// Keep the two in sync and bump ProtocolVersion on any breaking change.
package rpc

import (
	"encoding/json"
	"strings"

	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/wire"
)

const ProtocolVersion = 1

// FeatureFsStatResolvedPathV1 means fs.stat returns the canonical path approved
// by PathGuard. It is negotiated independently of the protocol version so old
// executors can remain connected for tools that do not need canonical paths.
const FeatureFsStatResolvedPathV1 = "fs.stat.resolved-path.v1"

// FeatureFsReadAtomicResolvedPathV1 means fs.read accepts expectedResolvedPath
// and verifies the opened file still has that canonical identity before reading.
const FeatureFsReadAtomicResolvedPathV1 = "fs.read.atomic-resolved-path.v1"

// FeatureFsWriteAtomicResolvedPathV1 means fs.write verifies expectedResolvedPath
// immediately before writing to the canonical create/existing path.
const FeatureFsWriteAtomicResolvedPathV1 = "fs.write.atomic-resolved-path.v1"

// FeatureGlobBoundedV1 guarantees cancellation/deadline checks during enumeration
// (including unmatched entries) and count/byte caps before collecting results.
const FeatureGlobBoundedV1 = "glob.bounded.v1"

// FeatureFsReadBoundedV1 means fs.read enforces cancellation/deadlines between
// bounded chunks and revalidates canonical identity and file size before returning.
const FeatureFsReadBoundedV1 = "fs.read.bounded.v1"

// Positional bounded reads; callers must negotiate this before sending offset.
const FeatureFsReadOffsetV1 = "fs.read.offset.v1"

// Executor-serialized check-and-replace; not an OS-level CAS against external writers.
const FeatureFsConditionalWriteV1 = "fs.write.conditional.v1"

// Atomic final-directory mkdir and exclusive initial file creation.
const FeatureFsMkdirExclusiveV1 = "fs.mkdir.exclusive.v1"

// Stronger additive capability: exclusive mkdir/write bind canonical parent
// directory handles, rather than re-traversing a checked full pathname.
const FeatureFsCreateBoundParentV1 = "fs.create.bound-parent.v1"

// FeatureGitWorkspaceV1 covers structured, bounded, cancellable full Git management.
const FeatureGitWorkspaceV1 = "git.workspace.v1"

// FeatureGitWorkspaceWatchV1 adds bounded metadata-only workspace fingerprints.
const FeatureGitWorkspaceWatchV1 = "git.workspace.watch.v1"

// FeatureGitWorkspaceStatusV1 guarantees status-only scanning, no line statistics,
// and early termination at the byte budget or 10000 complete logical records.
const FeatureGitWorkspaceStatusV1 = "git.workspace.status.v1"

// FeatureGitLineStatsV1 adds the independent, bounded lineStats read operation.
const FeatureGitLineStatsV1 = "git.workspace.line-stats.v1"

// FeatureGitCommitPreviewV1 adds read-only git.workspace operations commitDetail
// and commitDiff. They read only the object database, never the working tree.
// Preview maxBytes includes metadata and JSON escaping. CommitDiff reports
// outputs.fileStatus=ok/not_found/too_large/invalid; outputs.found=0 is reserved
// for missing commits. Historical file names must be UTF-8.
const FeatureGitCommitPreviewV1 = "git.workspace.commit-preview.v1"

// FeatureGitBranchesV1 adds the read-only `branches` operation. It returns the raw
// for-each-ref and worktree listings in outputs under the keys the server's parser
// already knows, so a server that predates branch management simply never asks.
// Older executors lack it and are refused per operation, not per workspace.
const FeatureGitBranchesV1 = "git.workspace.branches.v1"

// FeatureGitBranchSwitchV1 adds the `checkout` write operation: switch to a local
// branch, create one from a start point, or check out a remote branch with
// --track. It runs under the same repository write lock as the other mutations.
const FeatureGitBranchSwitchV1 = "git.workspace.branch-switch.v1"

// FeatureGitRemoteSyncV1 adds the `push` and `fetch` write operations. Both talk to
// a configured remote, so an executor started with --disable-shell refuses them:
// credential helpers and pre-push hooks are external programs. There is no force
// variant — a non-fast-forward is reported to the user, never overridden.
const FeatureGitRemoteSyncV1 = "git.workspace.remote-sync.v1"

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
		FeatureFsStatResolvedPathV1,
		FeatureFsReadAtomicResolvedPathV1,
		FeatureFsWriteAtomicResolvedPathV1,
		FeatureGlobBoundedV1,
		FeatureFsReadBoundedV1,
		FeatureFsReadOffsetV1,
		FeatureFsConditionalWriteV1,
		FeatureFsMkdirExclusiveV1,
		FeatureGitWorkspaceV1,
		FeatureGitWorkspaceWatchV1,
		FeatureGitWorkspaceStatusV1,
		FeatureGitLineStatsV1,
		FeatureGitCommitPreviewV1,
		FeatureGitBranchesV1,
		FeatureGitBranchSwitchV1,
		FeatureGitRemoteSyncV1,
		FeatureEditorRawReadV1,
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
		if feature != FeatureFsCreateBoundParentV1 && !strings.HasPrefix(feature, "git.workspace.staging-") {
			filtered = append(filtered, feature)
		}
	}
	features = filtered
	if handlers.BoundParentCreationSupported() {
		features = append(features, FeatureFsCreateBoundParentV1)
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
