//go:build !windows

package handlers

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/narrafork/executor/internal/wire"
)

// recordingSender captures download chunk frames and lets a test wait for them.
type recordingSender struct {
	mu     sync.Mutex
	chunks map[int][]byte
}

func newRecordingSender() *recordingSender {
	return &recordingSender{chunks: map[int][]byte{}}
}

func (s *recordingSender) SendBinary(frame []byte) error {
	header, payload, ok := wire.DecodeChunkFrame(frame)
	if !ok {
		return nil
	}
	s.mu.Lock()
	if _, exists := s.chunks[header.ChunkIndex]; !exists {
		s.chunks[header.ChunkIndex] = append([]byte(nil), payload...)
	}
	s.mu.Unlock()
	return nil
}

func (s *recordingSender) BufferedAmount() int { return 0 }

func (s *recordingSender) count() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.chunks)
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("condition not reached within %s", timeout)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestDownloadSenderStopsAtAckWindow(t *testing.T) {
	root := t.TempDir()
	const chunkSize = 512
	totalChunks := downloadAckWindow * 2
	content := make([]byte, chunkSize*totalChunks)
	for i := range content {
		content[i] = byte(i % 251)
	}
	src := filepath.Join(root, "window-src.bin")
	if err := os.WriteFile(src, content, 0o644); err != nil {
		t.Fatalf("write source: %v", err)
	}

	sender := newRecordingSender()
	h := New(NewPathGuard([]string{root}), 10*1024*1024)
	transfers := NewTransfers(h, sender)
	defer transfers.Close()

	if _, err := transfers.Begin(context.Background(), map[string]any{
		"transferId":  "ack-window",
		"direction":   "download",
		"remotePath":  src,
		"fileSize":    float64(len(content)),
		"chunkSize":   float64(chunkSize),
		"totalChunks": float64(totalChunks),
		"mtimeMs":     float64(0),
		"verify":      "none",
	}); err != nil {
		t.Fatalf("begin: %v", err)
	}

	waitFor(t, 5*time.Second, func() bool { return sender.count() >= downloadAckWindow })
	time.Sleep(100 * time.Millisecond)
	if got := sender.count(); got != downloadAckWindow {
		t.Fatalf("sent %d chunks before any ack, want the window %d", got, downloadAckWindow)
	}

	// Acks are what open the window: acking the first batch lets the rest flow.
	first := make([]any, 0, downloadAckWindow)
	for i := 0; i < downloadAckWindow; i++ {
		first = append(first, float64(i))
	}
	if _, err := transfers.Ack(map[string]any{
		"transferId":   "ack-window",
		"chunkIndices": first,
	}); err != nil {
		t.Fatalf("ack: %v", err)
	}
	waitFor(t, 5*time.Second, func() bool { return sender.count() >= totalChunks })

	sender.mu.Lock()
	defer sender.mu.Unlock()
	for i := 0; i < totalChunks; i++ {
		offset := i * chunkSize
		if !bytes.Equal(sender.chunks[i], content[offset:offset+chunkSize]) {
			t.Fatalf("chunk %d payload mismatch", i)
		}
	}
}

func TestDownloadSenderWindowSkipsResumedChunks(t *testing.T) {
	root := t.TempDir()
	const chunkSize = 512
	const resumed = 10
	totalChunks := downloadAckWindow + resumed
	content := make([]byte, chunkSize*totalChunks)
	for i := range content {
		content[i] = byte(i * 3)
	}
	src := filepath.Join(root, "resume-src.bin")
	if err := os.WriteFile(src, content, 0o644); err != nil {
		t.Fatalf("write source: %v", err)
	}
	completed := make([]any, 0, resumed)
	for i := 0; i < resumed; i++ {
		completed = append(completed, float64(i))
	}

	sender := newRecordingSender()
	h := New(NewPathGuard([]string{root}), 10*1024*1024)
	transfers := NewTransfers(h, sender)
	defer transfers.Close()

	if _, err := transfers.Begin(context.Background(), map[string]any{
		"transferId":      "ack-resume",
		"direction":       "download",
		"remotePath":      src,
		"fileSize":        float64(len(content)),
		"chunkSize":       float64(chunkSize),
		"totalChunks":     float64(totalChunks),
		"mtimeMs":         float64(0),
		"verify":          "none",
		"completedChunks": completed,
	}); err != nil {
		t.Fatalf("begin: %v", err)
	}

	waitFor(t, 5*time.Second, func() bool { return sender.count() >= downloadAckWindow })
	time.Sleep(100 * time.Millisecond)
	sender.mu.Lock()
	got := len(sender.chunks)
	_, resentResumed := sender.chunks[0]
	sender.mu.Unlock()
	if got != downloadAckWindow {
		t.Fatalf("sent %d chunks, want the window %d", got, downloadAckWindow)
	}
	if resentResumed {
		t.Fatal("sender re-sent a chunk the server already held")
	}

	// The window counts only chunks actually sent, so acking them opens the rest.
	next := make([]any, 0, totalChunks-resumed)
	for i := resumed; i < totalChunks; i++ {
		next = append(next, float64(i))
	}
	if _, err := transfers.Ack(map[string]any{
		"transferId":   "ack-resume",
		"chunkIndices": next,
	}); err != nil {
		t.Fatalf("ack: %v", err)
	}
	waitFor(t, 5*time.Second, func() bool { return sender.count() >= totalChunks-resumed })
}

func TestAckForUnknownTransferIsIgnored(t *testing.T) {
	root := t.TempDir()
	h := New(NewPathGuard([]string{root}), 10*1024*1024)
	transfers := NewTransfers(h, nopSender{})
	defer transfers.Close()
	if _, err := transfers.Ack(map[string]any{
		"transferId":   "no-such-transfer",
		"chunkIndices": []any{float64(0)},
	}); err != nil {
		t.Fatalf("ack for unknown transfer failed: %v", err)
	}
}
