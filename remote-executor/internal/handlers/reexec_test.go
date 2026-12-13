package handlers

import (
	"testing"

	"github.com/narrafork/remote-executor/internal/protocol"
)

// Every connection gets its own Handlers; executor.reexec must reach the
// process-wide implementation from any of them.
func TestReexecReachesEveryConnection(t *testing.T) {
	h := New(NewPathGuard(nil), 1<<20)
	scoped := h.ConnectionScoped()
	if _, err := scoped.ExecutorReexec(map[string]any{"program": "/x", "sha256": "ab"}); err == nil {
		t.Fatal("an executor without reexec must refuse it")
	}
	var got []string
	h.SetReexec(func(program, sum string) error {
		got = append(got, program, sum)
		return nil
	})
	if _, err := h.ConnectionScoped().ExecutorReexec(map[string]any{"program": "/x", "sha256": "ab"}); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != "/x" || got[1] != "ab" {
		t.Fatalf("reexec called with %v", got)
	}
	if _, err := h.ConnectionScoped().ExecutorReexec(map[string]any{"program": "/x"}); err == nil {
		t.Fatal("a missing digest must be refused")
	}
}

// executor.drain, like executor.reexec, is process-wide: any connection reaches it.
func TestDrainReachesEveryConnection(t *testing.T) {
	h := New(NewPathGuard(nil), 1<<20)
	if _, err := h.ConnectionScoped().ExecutorDrain(nil); err == nil {
		t.Fatal("an executor without drain must refuse it")
	}
	h.SetDrain(func() []string { return []string{"a", "b"} })
	got, err := h.ConnectionScoped().ExecutorDrain(nil)
	if err != nil {
		t.Fatal(err)
	}
	if result, ok := got.(protocol.ExecutorDrainResult); !ok || len(result.Sessions) != 2 {
		t.Fatalf("drain result = %#v", got)
	}
}
