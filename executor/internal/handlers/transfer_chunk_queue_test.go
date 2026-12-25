//go:build !windows

package handlers

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func uploadBeginParams(path, id string, content []byte, chunkSize int) map[string]any {
	digest := sha256.Sum256(content)
	return map[string]any{
		"transferId":  id,
		"direction":   "upload",
		"remotePath":  path,
		"fileSize":    float64(len(content)),
		"chunkSize":   float64(chunkSize),
		"totalChunks": float64(len(content) / chunkSize),
		"verify":      "none",
		"contentIdentity": map[string]any{
			"algorithm": "sha256",
			"digest":    hex.EncodeToString(digest[:]),
		},
	}
}

// Complete travels behind the chunk stream on the wire; it must wait for the
// queued writes instead of finalizing ahead of them.
func TestCompleteWaitsForQueuedChunkWrites(t *testing.T) {
	root := t.TempDir()
	dst := filepath.Join(root, "queued-complete.bin")
	const chunkSize = 4
	const total = 64
	content := make([]byte, chunkSize*total)
	for i := range content {
		content[i] = byte(i % 251)
	}
	h := New(NewPathGuard([]string{root}), 10*1024*1024)
	transfers := NewTransfers(h, nopSender{})
	defer transfers.Close()

	if _, err := transfers.Begin(context.Background(), uploadBeginParams(dst, "queued-complete", content, chunkSize)); err != nil {
		t.Fatalf("begin: %v", err)
	}
	for i := 0; i < total; i++ {
		off := i * chunkSize
		transfers.WriteChunk("queued-complete", i, content[off:off+chunkSize])
	}
	result, err := transfers.Complete(context.Background(), map[string]any{"transferId": "queued-complete"})
	if err != nil || result.(map[string]any)["ok"] != true {
		t.Fatalf("complete: %v, %v", result, err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("file mismatch after queued completion: err=%v len=%d", err, len(got))
	}
}

// An abort behind the chunk stream saves the checkpoint the queued writes made.
func TestAbortWaitsForQueuedChunkWrites(t *testing.T) {
	root := t.TempDir()
	dst := filepath.Join(root, "queued-abort.bin")
	const chunkSize = 4
	const total = 20
	content := make([]byte, chunkSize*total)
	h := New(NewPathGuard([]string{root}), 10*1024*1024)
	transfers := NewTransfers(h, nopSender{})
	defer transfers.Close()

	if _, err := transfers.Begin(context.Background(), uploadBeginParams(dst, "queued-abort", content, chunkSize)); err != nil {
		t.Fatalf("begin: %v", err)
	}
	for i := 0; i < total; i++ {
		off := i * chunkSize
		transfers.WriteChunk("queued-abort", i, content[off:off+chunkSize])
	}
	if _, err := transfers.Abort(map[string]any{
		"transferId":      "queued-abort",
		"preservePartial": true,
	}); err != nil {
		t.Fatalf("abort: %v", err)
	}
	res, err := transfers.Begin(context.Background(), uploadBeginParams(dst, "queued-abort-2", content, chunkSize))
	if err != nil {
		t.Fatalf("re-begin: %v", err)
	}
	completed := res.(map[string]any)["completedChunks"].([]int)
	if len(completed) == 0 {
		t.Fatal("abort discarded the queued chunk writes")
	}
}

// A full queue blocks the caller (the connection read loop) until the writer
// catches up; without that bound a slow disk would let upload data pile up in
// memory.
func TestChunkWriteQueueBlocksWhenFull(t *testing.T) {
	root := t.TempDir()
	dst := filepath.Join(root, "queued-backpressure.bin")
	const chunkSize = 4
	const total = chunkWriteQueueDepth + 8
	content := make([]byte, chunkSize*total)
	h := New(NewPathGuard([]string{root}), 10*1024*1024)
	transfers := NewTransfers(h, nopSender{})
	defer transfers.Close()

	if _, err := transfers.Begin(context.Background(), uploadBeginParams(dst, "queued-full", content, chunkSize)); err != nil {
		t.Fatalf("begin: %v", err)
	}
	sess := transfers.get("queued-full")
	// Stand in for a slow disk: the writer is stuck inside the session IO lock.
	sess.recvMu.Lock()
	unlocked := false
	unlock := func() {
		if !unlocked {
			unlocked = true
			sess.recvMu.Unlock()
		}
	}
	defer unlock()

	done := make(chan struct{})
	go func() {
		for i := 0; i < total; i++ {
			off := i * chunkSize
			transfers.WriteChunk("queued-full", i, content[off:off+chunkSize])
		}
		close(done)
	}()
	select {
	case <-done:
		t.Fatal("WriteChunk did not block on a full queue")
	case <-time.After(50 * time.Millisecond):
	}
	unlock()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("queued writes did not resume after the writer unblocked")
	}
	result, err := transfers.Complete(context.Background(), map[string]any{"transferId": "queued-full"})
	if err != nil || result.(map[string]any)["ok"] != true {
		t.Fatalf("complete: %v, %v", result, err)
	}
	got, err := os.ReadFile(dst)
	if err != nil || !bytes.Equal(got, content) {
		t.Fatalf("file mismatch after backpressure: err=%v len=%d", err, len(got))
	}
}
