// Package wire holds the binary chunk-frame codec shared by the rpc and
// handlers packages. It is a dependency-free leaf so both can import it without
// creating an import cycle. Mirrors encodeChunkFrame/decodeChunkFrame in
// server/lib/agent/execution/rpc-types.ts.
package wire

import (
	"encoding/json"
	"errors"
)

const (
	FrameMagic     byte = 0x4e // 'N'
	FrameTypeChunk byte = 0x01
)

var ErrHeaderTooLarge = errors.New("chunk frame header too large")

// ChunkFrameHeader is the small JSON header carried in each binary chunk frame.
type ChunkFrameHeader struct {
	TransferID string `json:"transferId"`
	ChunkIndex int    `json:"chunkIndex"`
}

// PrepareChunkFrame builds a binary chunk frame sized for payloadLen bytes of
// payload and returns the frame together with the payload slice inside it.
// Callers that read file bytes straight into that slice copy a chunk once instead
// of twice. Layout: [magic][frameType][headerLen uint16 LE][header JSON][payload].
func PrepareChunkFrame(header ChunkFrameHeader, payloadLen int) (frame, payload []byte, err error) {
	headerBytes, err := json.Marshal(header)
	if err != nil {
		return nil, nil, err
	}
	if len(headerBytes) > 0xffff {
		return nil, nil, ErrHeaderTooLarge
	}
	frame = make([]byte, 4+len(headerBytes)+payloadLen)
	frame[0] = FrameMagic
	frame[1] = FrameTypeChunk
	frame[2] = byte(len(headerBytes))
	frame[3] = byte(len(headerBytes) >> 8)
	copy(frame[4:], headerBytes)
	return frame, frame[4+len(headerBytes):], nil
}

// EncodeChunkFrame builds a binary chunk frame from a header + raw payload.
func EncodeChunkFrame(header ChunkFrameHeader, payload []byte) ([]byte, error) {
	frame, target, err := PrepareChunkFrame(header, len(payload))
	if err != nil {
		return nil, err
	}
	copy(target, payload)
	return frame, nil
}

// IsChunkFrame reports whether a binary message is a transfer chunk frame.
func IsChunkFrame(b []byte) bool {
	return len(b) >= 4 && b[0] == FrameMagic && b[1] == FrameTypeChunk
}

// DecodeChunkFrame parses a binary chunk frame. Returns ok=false when invalid.
// The returned payload aliases b without copying, so callers must not mutate or
// reuse b while retaining payload.
func DecodeChunkFrame(b []byte) (ChunkFrameHeader, []byte, bool) {
	var h ChunkFrameHeader
	if !IsChunkFrame(b) {
		return h, nil, false
	}
	headerLen := int(b[2]) | int(b[3])<<8
	if len(b) < 4+headerLen {
		return h, nil, false
	}
	if err := json.Unmarshal(b[4:4+headerLen], &h); err != nil {
		return h, nil, false
	}
	// The payload aliases the message buffer: websocket Conn.Read allocates a
	// fresh slice per message, so callers may retain it.
	return h, b[4+headerLen:], true
}
