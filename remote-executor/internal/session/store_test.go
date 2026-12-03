package session

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newStoreManager(t *testing.T, dir string, limits Limits) *Manager {
	t.Helper()
	st, err := NewDiskStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	st.segmentBytes = 8
	m := NewManager(limits)
	if err := m.UseStore(st); err != nil {
		t.Fatal(err)
	}
	// Before the temporary directory is removed: Windows cannot delete files that
	// are still open (the lock, a running session's segment).
	t.Cleanup(func() { stopAndRelease(m, st) })
	return m
}

// stopAndRelease stops m's sessions, waits for their records to be closed
// (bounded), and releases the store.
func stopAndRelease(m *Manager, st *DiskStore) {
	m.Shutdown()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		running := false
		for _, info := range m.List() {
			if info.State == "running" {
				running = true
			}
		}
		if !running {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	_ = st.Close()
}

// exitProcess stands for the executor process holding m ending: the operating
// system closes its open segments and releases its state directory lock (nothing
// else is written by this test). Windows cannot delete a file that is still
// open, so a later process could not release the record otherwise.
func exitProcess(t *testing.T, m *Manager) {
	t.Helper()
	m.mu.Lock()
	for _, s := range m.sessions {
		if s.log != nil {
			s.log.dropFile()
		}
	}
	m.mu.Unlock()
	if err := m.store.Close(); err != nil {
		t.Fatal(err)
	}
}

// dropFile closes the open segment as the process ending would, without
// syncing it; nothing more is recorded.
func (l *sessionLog) dropFile() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.failed = true
	if l.f != nil {
		_ = l.f.Close()
		l.f = nil
	}
}

// A second executor process is refused the directory while the first holds it,
// so it cannot mark the first one's running sessions lost.
func TestStateDirectoryServesOneProcess(t *testing.T) {
	dir := t.TempDir()
	first := newStoreManager(t, dir, testLimits())
	running := open(t, first, "running")
	running.emit("still going\n")
	waitForDisk(t, dir, "running", 12)
	if _, err := NewDiskStore(dir); !errors.Is(err, ErrStoreInUse) {
		t.Fatalf("second store on a held directory: %v", err)
	}
	if info := mustInfo(t, first, "running"); info.State != "running" {
		t.Fatalf("held session after a refused second store = %+v", info)
	}
	exitProcess(t, first)
	second, err := NewDiskStore(dir)
	if err != nil {
		t.Fatalf("store after the holder exited: %v", err)
	}
	_ = second.Close()
}

func attachText(t *testing.T, m *Manager, id string, since int64) (string, AttachResult, []map[string]int64) {
	t.Helper()
	var rec recorder
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	result, err := m.Attach(ctx, id, since, rec.send)
	if err != nil {
		t.Fatalf("attach %s: %v", id, err)
	}
	return rec.data(), result, rec.gaps()
}

// A restarted executor still serves a finished session's output and exit, and
// reports a session that was running when the old process stopped as lost,
// after the output that reached the disk.
func TestRestoredSessionsKeepOutputAndExitOrReportLost(t *testing.T) {
	dir := t.TempDir()
	before := newStoreManager(t, dir, testLimits())
	done := open(t, before, "done")
	done.emit("build ok\n")
	done.finish(3)
	waitFor(t, func() bool {
		info, _ := before.Info("done")
		return info.State == "exited"
	})
	running := open(t, before, "running")
	running.emit("halfway\n")
	waitForDisk(t, dir, "running", 8)
	// The executor process dies here: nothing else is written.

	exitProcess(t, before)
	after := newStoreManager(t, dir, testLimits())
	text, result, _ := attachText(t, after, "done", 0)
	if text != "build ok\n" || result.ExitCode != 3 || result.Lost {
		t.Fatalf("restored exited session = %q %+v", text, result)
	}
	info, err := after.Info("running")
	if err != nil || info.State != "lost" || info.ExitCode != nil {
		t.Fatalf("restored running session info = %+v, %v", info, err)
	}
	text, result, _ = attachText(t, after, "running", 0)
	if text != "halfway\n" || !result.Lost || result.EndSeq != 8 {
		t.Fatalf("restored running session = %q %+v", text, result)
	}
	// A reader that had seen more than reached the disk is told the end at once.
	text, result, _ = attachText(t, after, "running", 20)
	if text != "" || !result.Lost || result.EndSeq != 8 {
		t.Fatalf("attach beyond the recorded end = %q %+v", text, result)
	}
	if _, err := after.Write("running", []byte("x"), ""); err == nil {
		t.Fatal("a lost session must not take input")
	}

	// The time a lost session was found survives further restarts (its TTL runs
	// from then), and releasing it deletes its record.
	exitProcess(t, after)
	again := newStoreManager(t, dir, testLimits())
	if a, b := mustInfo(t, after, "running").ExitedAt, mustInfo(t, again, "running").ExitedAt; a != b {
		t.Fatalf("lost time changed across restarts: %s -> %s", a, b)
	}
	if err := again.Kill("running", true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, "running")); !os.IsNotExist(err) {
		t.Fatalf("released session record still on disk: %v", err)
	}
}

// waitForDisk waits until n output bytes of session id are in its segments: a
// chunk reaches the in-memory journal just before it is written to disk.
func waitForDisk(t *testing.T, dir, id string, n int64) {
	t.Helper()
	waitFor(t, func() bool {
		segs, err := listSegments(filepath.Join(dir, id))
		if err != nil {
			return false
		}
		var size int64
		for _, seg := range segs {
			size += seg.size
		}
		return size >= n
	})
}

func mustInfo(t *testing.T, m *Manager, id string) Info {
	t.Helper()
	info, err := m.Info(id)
	if err != nil {
		t.Fatal(err)
	}
	return info
}

// Only the retention window is kept on disk; a restored reader that starts
// before it gets the same gap it would have got from the live journal.
func TestStoreKeepsOnlyTheRetentionWindow(t *testing.T) {
	dir := t.TempDir()
	limits := testLimits()
	limits.RetainBytes = 16
	before := newStoreManager(t, dir, limits)
	p := open(t, before, "s1")
	for i := 0; i < 10; i++ {
		p.emit("0123456789")
	}
	p.finish(0)
	waitFor(t, func() bool { return mustInfo(t, before, "s1").State == "exited" })
	segs, err := listSegments(filepath.Join(dir, "s1"))
	if err != nil {
		t.Fatal(err)
	}
	var onDisk int64
	for _, seg := range segs {
		onDisk += seg.size
	}
	// Whole segments are deleted, so at most one segment beyond the window remains.
	if onDisk > 16+8+10 {
		t.Fatalf("%d bytes on disk in %d segments for a 16-byte window", onDisk, len(segs))
	}

	exitProcess(t, before)
	after := newStoreManager(t, dir, limits)
	text, result, gaps := attachText(t, after, "s1", 0)
	if result.EndSeq != 100 || text != strings.Repeat("0123456789", 10)[84:] {
		t.Fatalf("restored = %q %+v", text, result)
	}
	if len(gaps) != 1 || gaps[0]["from"] != 0 || gaps[0]["to"] != 84 {
		t.Fatalf("gaps = %v", gaps)
	}
}

// A disk that stops accepting writes costs the record, never the session.
func TestStorageFailureKeepsTheSessionRunning(t *testing.T) {
	dir := t.TempDir()
	m := newStoreManager(t, dir, testLimits())
	p := open(t, m, "s1")
	p.emit("first!!!")
	waitForDisk(t, dir, "s1", 8)
	// A directory where the next segment goes: it cannot be created (removing the
	// session directory instead is refused on Windows while a segment is open).
	if err := os.Mkdir(filepath.Join(dir, "s1", segmentName(8)), 0o700); err != nil {
		t.Fatal(err)
	}
	p.emit("second!!") // the next segment cannot be created
	waitFor(t, func() bool { return mustInfo(t, m, "s1").StorageError != "" })
	p.emit("third")
	p.finish(0)
	text, result, _ := attachText(t, m, "s1", 0)
	if text != "first!!!second!!third" || result.ExitCode != 0 {
		t.Fatalf("session output = %q %+v", text, result)
	}
}

func TestUnreadableRecordsAreDropped(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "broken"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "broken", "meta.json"), []byte("{"), 0o600); err != nil {
		t.Fatal(err)
	}
	m := newStoreManager(t, dir, testLimits())
	if _, err := m.Info("broken"); err == nil {
		t.Fatal("an unreadable record must not be restored")
	}
	if _, err := os.Stat(filepath.Join(dir, "broken")); !os.IsNotExist(err) {
		t.Fatalf("unreadable record kept: %v", err)
	}
}

// A failure recording output must not cost the exit: the restored session keeps
// its exit code and reports that its recorded output is incomplete.
func TestOutputFailureStillRecordsTheExit(t *testing.T) {
	dir := t.TempDir()
	before := newStoreManager(t, dir, testLimits())
	p := open(t, before, "s1")
	p.emit("12345678")
	waitForDisk(t, dir, "s1", 8)
	// The next segment cannot be created (a directory has its name).
	if err := os.Mkdir(filepath.Join(dir, "s1", segmentName(8)), 0o700); err != nil {
		t.Fatal(err)
	}
	p.emit("more output")
	waitFor(t, func() bool { return mustInfo(t, before, "s1").StorageError != "" })
	p.finish(0)
	waitFor(t, func() bool { return mustInfo(t, before, "s1").State == "exited" })

	exitProcess(t, before)
	after := newStoreManager(t, dir, testLimits())
	info := mustInfo(t, after, "s1")
	if info.State != "exited" || info.ExitCode == nil || *info.ExitCode != 0 || info.StorageError == "" {
		t.Fatalf("restored = %+v", info)
	}
	text, result, _ := attachText(t, after, "s1", 0)
	if text != "12345678" || result.Lost || !result.OutputIncomplete || result.ExitCode != 0 {
		t.Fatalf("restored output = %q %+v", text, result)
	}
	// A reader that already got the unrecorded output from the live executor
	// still learns the exit, instead of a sequence error.
	text, result, _ = attachText(t, after, "s1", 19)
	if text != "" || result.Lost || !result.OutputIncomplete || result.ExitCode != 0 || result.EndSeq != 8 {
		t.Fatalf("attach past the recorded end = %q %+v", text, result)
	}
}

// One record that cannot be updated does not stop the others from being
// restored, and is itself restored with a storage error.
func TestRestoreSurvivesARecordThatCannotBeUpdated(t *testing.T) {
	dir := t.TempDir()
	before := newStoreManager(t, dir, testLimits())
	done := open(t, before, "done")
	done.emit("ok")
	done.finish(0)
	waitFor(t, func() bool { return mustInfo(t, before, "done").State == "exited" })
	running := open(t, before, "running")
	running.emit("half")
	waitForDisk(t, dir, "running", 4)
	// Writing the lost marker fails: its temporary file name is taken.
	if err := os.Mkdir(filepath.Join(dir, "running", "meta.json.tmp"), 0o700); err != nil {
		t.Fatal(err)
	}

	exitProcess(t, before)
	after := newStoreManager(t, dir, testLimits())
	if info := mustInfo(t, after, "done"); info.State != "exited" || *info.ExitCode != 0 {
		t.Fatalf("exited session = %+v", info)
	}
	info := mustInfo(t, after, "running")
	if info.State != "lost" || info.StorageError == "" {
		t.Fatalf("running session = %+v", info)
	}
	text, result, _ := attachText(t, after, "running", 0)
	if text != "half" || !result.Lost {
		t.Fatalf("running session output = %q %+v", text, result)
	}
}
