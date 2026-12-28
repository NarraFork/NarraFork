// Package rpc carries the wire protocol between the NarraFork server and this
// executor (local or on a device). Frames, method names, payloads, stream
// channels and feature names come from package protocol, generated from
// shared/executor-protocol. Bump ProtocolVersion (and DEVICE_PROTOCOL_VERSION in
// server/lib/agent/execution/rpc-types.ts) on any breaking change.
package rpc

import (
	"slices"
	"strings"

	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/wire"
)

const ProtocolVersion = 1

// Feature names live in package protocol, generated from shared/executor-protocol.

// The connection frames, generated from shared/executor-protocol/connection.ts.
type (
	Frame              = protocol.Frame
	AuthInitFrame      = protocol.AuthInitFrame
	AuthChallengeFrame = protocol.AuthChallengeFrame
	AuthProofFrame     = protocol.AuthProofFrame
	Platform           = protocol.Platform
	Capabilities       = protocol.Capabilities
	PathRuleFrame      = protocol.PathRuleFrame
	HelloFrame         = protocol.HelloFrame
	HelloAckFrame      = protocol.HelloAckFrame
	Limits             = protocol.Limits
	RequestFrame       = protocol.RequestFrame
	StreamFrame        = protocol.StreamFrame
	ResultFrame        = protocol.ResultFrame
	CancelFrame        = protocol.CancelFrame
)

// AdvertisedCapabilities is what a hello from this executor reports: c with the
// features every executor built from this package supports, and without any it
// must not claim. The capability rollout stays additive: a legacy hello that is
// merely decoded is left as it is and keeps lacking the new features.
func AdvertisedCapabilities(c Capabilities) Capabilities {
	features := append([]string(nil), c.Features...)
	for _, required := range []string{
		protocol.FeatureFsStatResolvedPathV1,
		protocol.FeatureFsReadAtomicResolvedPathV1,
		protocol.FeatureFsWriteAtomicResolvedPathV1,
		protocol.FeatureGlobBoundedV1,
		protocol.FeatureFsReadBoundedV1,
		protocol.FeatureFsReadOffsetV1,
		protocol.FeatureFsReadLinesV1,
		protocol.FeatureFsReadEncodingV1,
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
		if !slices.Contains(features, required) {
			features = append(features, required)
		}
	}
	// Never let an arbitrary Features entry advertise unsupported os.Root semantics.
	features = slices.DeleteFunc(features, func(feature string) bool {
		return feature == protocol.FeatureFsCreateBoundParentV1 ||
			strings.HasPrefix(feature, "git.workspace.staging-")
	})
	if handlers.BoundParentCreationSupported() {
		features = append(features, protocol.FeatureFsCreateBoundParentV1)
	}
	c.Features = features
	return c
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
// The returned payload aliases b without copying.
func DecodeChunkFrame(b []byte) (ChunkFrameHeader, []byte, bool) {
	return wire.DecodeChunkFrame(b)
}
