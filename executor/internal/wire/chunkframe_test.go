package wire

import (
	"bytes"
	"testing"
)

func TestPrepareChunkFrameMatchesEncode(t *testing.T) {
	payload := []byte{1, 2, 3, 4, 250}
	want, err := EncodeChunkFrame(ChunkFrameHeader{TransferID: "tx", ChunkIndex: 7}, payload)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}
	frame, target, err := PrepareChunkFrame(ChunkFrameHeader{TransferID: "tx", ChunkIndex: 7}, len(payload))
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if len(target) != len(payload) {
		t.Fatalf("payload slice length = %d, want %d", len(target), len(payload))
	}
	copy(target, payload)
	if !bytes.Equal(frame, want) {
		t.Fatal("prepared frame differs from encoded frame")
	}
	header, decoded, ok := DecodeChunkFrame(frame)
	if !ok || header.TransferID != "tx" || header.ChunkIndex != 7 {
		t.Fatalf("decode header = %+v ok=%v", header, ok)
	}
	if !bytes.Equal(decoded, payload) {
		t.Fatalf("decoded payload = %v, want %v", decoded, payload)
	}
}

func TestDecodeChunkFrameRejectsTruncatedHeader(t *testing.T) {
	bad := []byte{FrameMagic, FrameTypeChunk, 100, 0}
	if _, _, ok := DecodeChunkFrame(bad); ok {
		t.Fatal("truncated header accepted")
	}
}
