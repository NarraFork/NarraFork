package session

import (
	"encoding/json"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// pausableFake is a Process that can pause like a real session reader. With
// slowPause set, a paused Read only reports the pause once slowPause is
// closed: a reader still busy when the handoff gives up waiting for it.
type pausableFake struct {
	mu        sync.Mutex
	data      chan []byte
	wake      chan struct{}
	paused    bool
	slowPause chan struct{}
	exited    chan struct{}
	exit      chan int
}

func newPausableFake() *pausableFake {
	return &pausableFake{data: make(chan []byte, 16), wake: make(chan struct{}, 1), exited: make(chan struct{}), exit: make(chan int, 1)}
}

func (p *pausableFake) Read(b []byte) (int, error) {
	for {
		p.mu.Lock()
		paused, slow := p.paused, p.slowPause
		p.mu.Unlock()
		if paused {
			if slow != nil {
				<-slow
			}
			return 0, ErrPaused
		}
		select {
		case chunk, ok := <-p.data:
			if !ok {
				return 0, io.EOF
			}
			return copy(b, chunk), nil
		case <-p.wake:
		}
	}
}

func (p *pausableFake) Write(b []byte) (int, error) { return len(b), nil }
func (p *pausableFake) Resize(uint16, uint16) error { return nil }
func (p *pausableFake) Kill() error                 { return nil }
func (p *pausableFake) Close() error                { return nil }
func (p *pausableFake) WaitExited()                 { <-p.exited }
func (p *pausableFake) Wait() int                   { return <-p.exit }

func (p *pausableFake) Pause() error {
	p.mu.Lock()
	p.paused = true
	p.mu.Unlock()
	select {
	case p.wake <- struct{}{}:
	default:
	}
	return nil
}

func (p *pausableFake) Resume() {
	p.mu.Lock()
	p.paused = false
	p.mu.Unlock()
}

func (p *pausableFake) HandoffProcess() (json.RawMessage, []int, error) {
	return json.RawMessage(`{}`), nil, nil
}

func (p *pausableFake) finish(code int) {
	close(p.data)
	close(p.exited)
	p.exit <- code
}

func openPausable(t *testing.T, m *Manager, id string) *pausableFake {
	t.Helper()
	p := newPausableFake()
	if _, err := m.Open(id, "pty", func() (Process, error) { return p, nil }); err != nil {
		t.Fatal(err)
	}
	return p
}

// A failed handoff gives back every session it touched, including one whose
// reader only reported the pause after the handoff stopped waiting for it.
func TestHandoffThatTimesOutResumesTheSlowReader(t *testing.T) {
	saved := handoffPauseWait
	handoffPauseWait = 50 * time.Millisecond
	t.Cleanup(func() { handoffPauseWait = saved })
	dir := t.TempDir()
	m := newStoreManager(t, dir, testLimits())
	p := openPausable(t, m, "slow")
	p.data <- []byte("before\n")
	waitForDisk(t, dir, "slow", 7)
	slow := make(chan struct{})
	p.mu.Lock()
	p.slowPause = slow
	p.mu.Unlock()

	if _, err := m.PrepareHandoff(); err == nil || !strings.Contains(err.Error(), "did not pause") {
		t.Fatalf("handoff with a reader that does not pause = %v", err)
	}
	close(slow) // the reader reports the pause after the handoff gave up
	p.data <- []byte("after\n")
	p.finish(4)
	text, result, _ := attachText(t, m, "slow", 0)
	if text != "before\nafter\n" || result.ExitCode != 4 {
		t.Fatalf("after a failed handoff = %q %+v", text, result)
	}
}

// The record must reach the journal's end once the reader has stopped: a
// failure in its last write is only visible then.
func TestHandoffRefusesARecordThatMissesTheLastOutput(t *testing.T) {
	dir := t.TempDir()
	m := newStoreManager(t, dir, testLimits())
	p := openPausable(t, m, "gap")
	p.data <- []byte("visible to readers\n")
	waitForDisk(t, dir, "gap", 19)
	m.mu.Lock()
	s := m.sessions["gap"]
	m.mu.Unlock()
	s.journal.Append([]byte("lost")) // reached the journal (and readers) but not the disk

	if _, err := m.PrepareHandoff(); err == nil || !strings.Contains(err.Error(), "not fully recorded") {
		t.Fatalf("handoff with an incomplete record = %v", err)
	}
	// Everything resumed: writes, output and the exit.
	if _, err := m.Write("gap", []byte("in"), "w1"); err != nil {
		t.Fatal(err)
	}
	p.data <- []byte("more\n")
	p.finish(0)
	if text, _, _ := attachText(t, m, "gap", 0); text != "visible to readers\nlostmore\n" {
		t.Fatalf("after a refused handoff = %q", text)
	}
}

// Writes wait while frozen, and the applied write ids go to the new image.
func TestHandoffHoldsWritesAndCarriesTheirIDs(t *testing.T) {
	dir := t.TempDir()
	m := newStoreManager(t, dir, testLimits())
	p := openPausable(t, m, "w")
	if _, err := m.Write("w", []byte("ls\n"), "w1"); err != nil {
		t.Fatal(err)
	}
	state, err := m.PrepareHandoff()
	if err != nil {
		t.Fatal(err)
	}
	if got := state.Sessions[0].Writes; len(got) != 1 || got[0] != "w1" {
		t.Fatalf("handed write ids = %v", got)
	}
	wrote := make(chan struct{})
	go func() {
		_, _ = m.Write("w", []byte("pwd\n"), "w2")
		close(wrote)
	}()
	select {
	case <-wrote:
		t.Fatal("a write was applied while frozen")
	case <-time.After(100 * time.Millisecond):
	}
	m.AbortHandoff()
	select {
	case <-wrote:
	case <-time.After(2 * time.Second):
		t.Fatal("the held write did not resume")
	}
	p.finish(0)
	attachText(t, m, "w", 0)
}

// blockingWriteFake never finishes a write until released: a terminal program
// that does not read its input once the kernel queue is full.
type blockingWriteFake struct {
	*pausableFake
	release chan struct{}
	writing chan struct{}
}

func (p *blockingWriteFake) Write(b []byte) (int, error) {
	close(p.writing)
	<-p.release
	return len(b), nil
}

// A write stuck on a terminal declines the upgrade instead of stalling it, and
// everything frozen meanwhile (exits, new sessions) is released.
func TestHandoffDeclinesWhileAnInputWriteIsStuck(t *testing.T) {
	saved := handoffPauseWait
	handoffPauseWait = 50 * time.Millisecond
	t.Cleanup(func() { handoffPauseWait = saved })
	dir := t.TempDir()
	m := newStoreManager(t, dir, testLimits())
	other := openPausable(t, m, "other")
	stuck := &blockingWriteFake{pausableFake: newPausableFake(), release: make(chan struct{}), writing: make(chan struct{})}
	if _, err := m.Open("stuck", "pty", func() (Process, error) { return stuck, nil }); err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = m.Write("stuck", []byte("paste"), "w1") }()
	<-stuck.writing

	done := make(chan error, 1)
	go func() {
		_, err := m.PrepareHandoff()
		done <- err
	}()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "input write") {
			t.Fatalf("handoff during a stuck write = %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the handoff waited for the stuck write")
	}
	// Nothing stays frozen: an exit is recorded and new sessions open.
	other.finish(2)
	if _, result, _ := attachText(t, m, "other", 0); result.ExitCode != 2 {
		t.Fatalf("exit after a declined handoff = %+v", result)
	}
	openPausable(t, m, "later").finish(0)
	close(stuck.release)
	stuck.finish(0)
	attachText(t, m, "stuck", 0)
	attachText(t, m, "later", 0)
}
