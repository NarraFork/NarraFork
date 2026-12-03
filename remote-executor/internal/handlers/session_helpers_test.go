package handlers

import (
	"context"
	"os"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/narrafork/remote-executor/internal/session"
)

func newSessionHandlers(t *testing.T) (*Handlers, string) {
	t.Helper()
	root := t.TempDir()
	h := New(NewPathGuard([]string{root}), 1<<20)
	m := session.NewManager(session.DefaultLimits())
	h.SetSessionManager(m)
	t.Cleanup(m.Shutdown)
	return h, root
}

func waitUntil(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func readPID(t *testing.T, path string) int {
	t.Helper()
	var pid int
	waitUntil(t, func() bool {
		raw, err := os.ReadFile(path)
		if err != nil {
			return false
		}
		pid, err = strconv.Atoi(strings.TrimSpace(string(raw)))
		return err == nil && pid > 0
	})
	return pid
}

// attachAll collects a session's output until it ends.
func attachAll(t *testing.T, h *Handlers, id string, since int64) (string, session.AttachResult) {
	t.Helper()
	var mu sync.Mutex
	var out strings.Builder
	type attached struct {
		result any
		err    error
	}
	done := make(chan attached, 1)
	go func() {
		r, err := h.SessionAttach(context.Background(), map[string]any{"sessionId": id, "since": float64(since)}, func(ch string, b []byte) {
			if ch == session.ChannelData {
				mu.Lock()
				out.Write(b)
				mu.Unlock()
			}
		})
		done <- attached{r, err}
	}()
	select {
	case a := <-done:
		if a.err != nil {
			t.Fatalf("attach %s: %v", id, a.err)
		}
		mu.Lock()
		defer mu.Unlock()
		return out.String(), a.result.(session.AttachResult)
	case <-time.After(10 * time.Second):
		t.Fatalf("session %s did not end", id)
	}
	return "", session.AttachResult{}
}
