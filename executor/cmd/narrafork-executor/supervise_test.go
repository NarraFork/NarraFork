package main

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/narrafork/executor/internal/config"
)

type fakeWorker struct {
	pid     int
	created int64
	done    chan struct{}
	killed  bool
}

func (w *fakeWorker) Pid() int              { return w.pid }
func (w *fakeWorker) Created() int64        { return w.created }
func (w *fakeWorker) Done() <-chan struct{} { return w.done }
func (w *fakeWorker) Kill() {
	if !w.killed {
		w.killed = true
		close(w.done)
	}
}
func (w *fakeWorker) exit() { w.Kill() }

type supervisorWorld struct {
	t            *testing.T
	sup          *supervisor
	registration string
	configDir    string
	now          time.Time
	nextPid      int
	started      []int // slots, in start order
	workers      map[int]*fakeWorker
	digest       string
	putBack      []string // programs put back
	startErr     error
	running      map[int]*fakeWorker // pid -> still running, for adopt
}

func newSupervisorWorld(t *testing.T) *supervisorWorld {
	t.Helper()
	w := &supervisorWorld{
		t:            t,
		registration: t.TempDir(),
		configDir:    t.TempDir(),
		now:          time.Unix(1_700_000_000, 0),
		nextPid:      100,
		workers:      map[int]*fakeWorker{},
		digest:       "aaa",
		running:      map[int]*fakeWorker{},
	}
	w.sup = w.newSupervisor()
	return w
}

func (w *supervisorWorld) newSupervisor() *supervisor {
	env := supervisorEnv{
		start: func(slot int) (workerProc, error) {
			if w.startErr != nil {
				return nil, w.startErr
			}
			w.nextPid++
			proc := &fakeWorker{pid: w.nextPid, created: int64(w.nextPid) * 10, done: make(chan struct{})}
			w.started = append(w.started, slot)
			w.workers[slot] = proc
			w.running[proc.pid] = proc
			return proc, nil
		},
		adopt: func(pid int, created int64) (workerProc, bool) {
			proc, ok := w.running[pid]
			if !ok || proc.killed || proc.created != created {
				return nil, false
			}
			return proc, true
		},
		digest: func() (string, error) { return w.digest, nil },
		putBack: func(previous string) error {
			w.putBack = append(w.putBack, previous)
			w.startErr = nil
			return nil
		},
		now: func() time.Time { return w.now },
	}
	return newSupervisor(env, w.registration, w.configDir)
}

func (w *supervisorWorld) status() supervisorStatus {
	w.t.Helper()
	var status supervisorStatus
	data, err := os.ReadFile(filepath.Join(w.configDir, supervisorStatusName))
	if err != nil {
		w.t.Fatal(err)
	}
	if err := json.Unmarshal(data, &status); err != nil {
		w.t.Fatal(err)
	}
	return status
}

func (w *supervisorWorld) requestUpgrade(previous ...string) {
	w.t.Helper()
	if err := os.WriteFile(filepath.Join(w.configDir, upgradeRequestName), []byte(strings.Join(previous, "")), 0o600); err != nil {
		w.t.Fatal(err)
	}
}

func (w *supervisorWorld) record(slot int, id string) {
	w.t.Helper()
	if err := os.MkdirAll(filepath.Join(slotSessionsDir(w.registration, slot), id), 0o700); err != nil {
		w.t.Fatal(err)
	}
}

func (w *supervisorWorld) release(slot int, id string) {
	w.t.Helper()
	if err := os.RemoveAll(filepath.Join(slotSessionsDir(w.registration, slot), id)); err != nil {
		w.t.Fatal(err)
	}
}

func (w *supervisorWorld) marker(slot int) string {
	return readDrainMarker(drainMarker(w.registration, slot))
}

func (w *supervisorWorld) confirmDrain(slot int) {
	w.t.Helper()
	if err := writeDrainMarker(drainMarker(w.registration, slot), drainConfirmed); err != nil {
		w.t.Fatal(err)
	}
}

func (w *supervisorWorld) start() {
	w.sup.load()
	w.sup.step()
}

func TestSupervisorStartsAndRestartsTheExecutor(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	if len(w.started) != 1 || w.started[0] != 0 {
		t.Fatalf("started %v, want [0]", w.started)
	}
	status := w.status()
	if status.Current != 0 || status.Workers["0"].Pid != 101 || status.Workers["0"].ProgramSha256 != "aaa" {
		t.Fatalf("status %+v", status)
	}
	w.workers[0].exit()
	w.sup.step()
	if len(w.started) != 2 || w.started[1] != 0 {
		t.Fatalf("started %v, want a restart in slot 0", w.started)
	}
}

func TestSupervisorLimitsRestarts(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	for range maxRestartsPerWindow * 2 {
		w.workers[0].exit()
		w.sup.step()
	}
	if len(w.started) != maxRestartsPerWindow {
		t.Fatalf("started %d times, want %d", len(w.started), maxRestartsPerWindow)
	}
	if w.status().LastError == "" {
		t.Fatal("the stopped executor is not reported")
	}
	w.now = w.now.Add(restartWindow)
	w.sup.step()
	if len(w.started) != maxRestartsPerWindow+1 {
		t.Fatal("not restarted once the window passed")
	}
}

func TestSupervisorUpgradeDrainsTheOldExecutorBeforeStartingTheNew(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	old := w.workers[0]
	w.digest = "bbb"
	w.requestUpgrade()
	w.sup.step()
	if w.marker(0) != drainRequested {
		t.Fatalf("slot 0 marker %q, want a drain request", w.marker(0))
	}
	if len(w.started) != 1 {
		t.Fatal("the successor must wait until the old executor confirms draining")
	}
	if _, err := os.Stat(filepath.Join(w.configDir, upgradeRequestName)); !os.IsNotExist(err) {
		t.Fatal("the upgrade request is consumed")
	}
	w.confirmDrain(0)
	w.sup.step()
	if len(w.started) != 2 || w.started[1] != 1 {
		t.Fatalf("started %v, want the successor in slot 1", w.started)
	}
	status := w.status()
	if status.Current != 1 || status.Workers["1"].ProgramSha256 != "bbb" || !status.Workers["0"].Draining || status.Workers["0"].Pid != old.pid {
		t.Fatalf("status %+v", status)
	}
	// It exits once it holds nothing: forgotten, its marker removed, nothing restarted.
	old.exit()
	w.sup.step()
	status = w.status()
	if _, ok := status.Workers["0"]; ok || w.marker(0) != "" || len(w.started) != 2 {
		t.Fatalf("status %+v marker %q started %v", status, w.marker(0), w.started)
	}
	// The next upgrade goes back to slot 0, whose stale marker must not drain the new executor.
	w.requestUpgrade()
	w.sup.step()
	w.confirmDrain(1)
	w.sup.step()
	if w.started[len(w.started)-1] != 0 || w.marker(0) != "" || w.status().Current != 0 {
		t.Fatalf("started %v marker %q", w.started, w.marker(0))
	}
}

func TestSupervisorStartsTheSuccessorWhenDrainingIsNotConfirmed(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.requestUpgrade()
	w.sup.step()
	w.now = w.now.Add(drainConfirmTimeout / 2)
	w.sup.step()
	if len(w.started) != 1 {
		t.Fatal("started before the deadline")
	}
	w.now = w.now.Add(drainConfirmTimeout)
	w.sup.step()
	if len(w.started) != 2 || w.status().Current != 1 {
		t.Fatalf("started %v", w.started)
	}
}

func TestSupervisorServesWhatAStoppedPredecessorRecorded(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.record(0, "kept")
	w.requestUpgrade()
	w.sup.step()
	w.confirmDrain(0)
	w.sup.step()
	// It crashed with a record left: started again in its slot, already draining.
	w.workers[0].exit()
	w.sup.step()
	if len(w.started) != 3 || w.started[2] != 0 || w.marker(0) != drainRequested {
		t.Fatalf("started %v marker %q", w.started, w.marker(0))
	}
	if !w.status().Workers["0"].Draining || w.status().Current != 1 {
		t.Fatalf("status %+v", w.status())
	}
	// Bounded: it keeps stopping.
	for range maxRevivals * 2 {
		w.workers[0].exit()
		w.sup.step()
	}
	if len(w.started) != 2+maxRevivals {
		t.Fatalf("started %d executors, want %d", len(w.started), 2+maxRevivals)
	}
	// Released: the slot is done.
	w.release(0, "kept")
	w.sup.step()
	if w.marker(0) != "" {
		t.Fatal("the drain marker outlives the records")
	}
}

func TestSupervisorDefersAnUpgradeWhileThePredecessorDrains(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.record(0, "held")
	w.requestUpgrade()
	w.sup.step()
	w.confirmDrain(0)
	w.sup.step()
	w.requestUpgrade()
	w.sup.step()
	if !w.status().PendingUpgrade || len(w.started) != 2 {
		t.Fatalf("status %+v started %v", w.status(), w.started)
	}
	w.release(0, "held")
	w.workers[0].exit()
	w.sup.step()
	if w.marker(1) != drainRequested {
		t.Fatal("the pending upgrade did not start once the predecessor exited")
	}
	w.confirmDrain(1)
	w.sup.step()
	if w.started[len(w.started)-1] != 0 || w.status().PendingUpgrade || w.status().Current != 0 {
		t.Fatalf("started %v status %+v", w.started, w.status())
	}
}

// upgraded brings the supervisor to where the new program runs in slot 1.
func (w *supervisorWorld) upgraded(previous string) {
	w.t.Helper()
	w.start()
	w.requestUpgrade(previous)
	w.sup.step()
	w.confirmDrain(0)
	w.sup.step()
	if len(w.started) != 2 || w.started[1] != 1 {
		w.t.Fatalf("started %v, want the new program in slot 1", w.started)
	}
}

func TestSupervisorGoesBackFromAProgramThatKeepsFailing(t *testing.T) {
	w := newSupervisorWorld(t)
	w.upgraded("old")
	for n := 1; n < maxUnsettledStarts; n++ {
		w.workers[1].exit()
		w.sup.step()
		if len(w.putBack) != 0 || w.status().FailedStarts != n {
			t.Fatalf("after %d failures: put back %v, status %+v", n, w.putBack, w.status())
		}
	}
	w.workers[1].exit()
	w.sup.step()
	if !slices.Equal(w.putBack, []string{"old"}) {
		t.Fatalf("put back %v, want the previous program", w.putBack)
	}
	if n := len(w.started); n != 2+maxUnsettledStarts || w.started[n-1] != 1 {
		t.Fatalf("started %v, want the previous program started in slot 1", w.started)
	}
	if status := w.status(); status.Previous != "" || status.FailedStarts != 0 {
		t.Fatalf("status %+v", status)
	}
	// Nothing is left to go back to.
	for range maxRestartsPerWindow * 2 {
		w.workers[1].exit()
		w.sup.step()
	}
	if len(w.putBack) != 1 {
		t.Fatalf("put back %v", w.putBack)
	}
}

func TestSupervisorGoesBackFromAProgramThatCannotBeStarted(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.requestUpgrade("old")
	w.sup.step()
	w.confirmDrain(0)
	w.startErr = os.ErrNotExist
	for range maxUnsettledStarts + 1 {
		w.sup.step()
	}
	if !slices.Equal(w.putBack, []string{"old"}) || len(w.started) != 2 {
		t.Fatalf("put back %v, started %v", w.putBack, w.started)
	}
}

func TestSupervisorKeepsAProgramThatHasProvedToWork(t *testing.T) {
	w := newSupervisorWorld(t)
	w.upgraded("old")
	w.workers[1].exit()
	w.sup.step()
	w.now = w.now.Add(settleAfter)
	w.sup.step()
	if status := w.status(); status.Previous != "" || status.FailedStarts != 0 {
		t.Fatalf("status %+v, want the previous program forgotten", status)
	}
	for range maxUnsettledStarts + 1 {
		w.workers[1].exit()
		w.sup.step()
	}
	if len(w.putBack) != 0 {
		t.Fatalf("put back %v", w.putBack)
	}
}

// A restarted supervisor goes on counting; and what the executor in use did
// before it handed over says nothing about the new program.
func TestSupervisorRemembersThePreviousProgram(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.now = w.now.Add(settleAfter)
	w.requestUpgrade("old")
	w.sup.step()
	if w.status().Previous != "old" {
		t.Fatalf("status %+v", w.status())
	}
	w.sup.step()
	w.workers[0].exit()
	w.sup.step()
	if status := w.status(); status.Previous != "old" || status.FailedStarts != 0 || status.Current != 1 {
		t.Fatalf("status %+v", status)
	}
	for range maxUnsettledStarts {
		w.workers[1].exit()
		w.sup.step()
		w.sup = w.newSupervisor()
		w.sup.load()
	}
	if !slices.Equal(w.putBack, []string{"old"}) {
		t.Fatalf("put back %v", w.putBack)
	}
}

// While an upgrade waits for its turn its program is already installed, so it
// is what a crash of the executor in use brings up.
func TestSupervisorGoesBackFromAWaitingUpgrade(t *testing.T) {
	w := newSupervisorWorld(t)
	w.upgraded("")
	w.record(0, "held")
	w.requestUpgrade("old")
	w.sup.step()
	for range maxUnsettledStarts + 1 {
		w.workers[1].exit()
		w.sup.step()
	}
	if !slices.Equal(w.putBack, []string{"old"}) || w.status().PendingUpgrade {
		t.Fatalf("put back %v, status %+v", w.putBack, w.status())
	}
	if _, err := os.Stat(filepath.Join(w.configDir, upgradeRequestName)); !os.IsNotExist(err) {
		t.Fatal("the request for the program given up is still there")
	}
}

func TestSupervisorFollowsTheExecutorsItLeftRunning(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.record(0, "held")
	w.requestUpgrade()
	w.sup.step()
	w.confirmDrain(0)
	w.sup.step()
	// The supervisor restarts (a crash, or the service was restarted without stopping them).
	w.sup = w.newSupervisor()
	w.start()
	if len(w.started) != 2 {
		t.Fatalf("started %v: the running executors must be followed, not started again", w.started)
	}
	status := w.status()
	if status.Current != 1 || status.Workers["0"].Pid != w.workers[0].pid || status.Workers["1"].Pid != w.workers[1].pid {
		t.Fatalf("status %+v", status)
	}
}

func TestSupervisorStopsItsExecutors(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.sup.stopAll()
	if !w.workers[0].killed || len(w.status().Workers) != 0 {
		t.Fatal("stopping the supervisor must stop its executor")
	}
}

func TestConfigFlag(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--config", `C:\x\executor.json`, "--token-file", "t"}, `C:\x\executor.json`},
		{[]string{"-config=/etc/x.json"}, "/etc/x.json"},
		{[]string{"--token-file", "t"}, ""},
	} {
		if got := configFlag(tc.args); got != tc.want {
			t.Fatalf("configFlag(%v) = %q, want %q", tc.args, got, tc.want)
		}
	}
}

func TestSlotRecordsAndMarkers(t *testing.T) {
	registration := t.TempDir()
	dir := slotSessionsDir(registration, 1)
	if slotHasRecords(dir) {
		t.Fatal("a missing directory has no records")
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".lock"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if slotHasRecords(dir) {
		t.Fatal("the store's lock file is not a record")
	}
	if err := os.Mkdir(filepath.Join(dir, "nf-term-1"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !slotHasRecords(dir) || !slotHolds(dir, "nf-term-1") || slotHolds(dir, "nf-term-2") {
		t.Fatal("records are session directories")
	}
	for _, id := range []string{"", ".", "..", "../sessions", `a\b`, "a/b", ".lock"} {
		if slotHolds(dir, id) {
			t.Fatalf("%q must not count as a held session", id)
		}
	}
	if slotSessionsDir(registration, -1) != slotSessionsDir(registration, 0) {
		t.Fatal("an unsupervised executor keeps slot 0's records")
	}
	marker := drainMarker(registration, 0)
	if readDrainMarker(marker) != "" {
		t.Fatal("no marker")
	}
	if err := writeDrainMarker(marker, drainRequested); err != nil || readDrainMarker(marker) != drainRequested {
		t.Fatal("request")
	}
	if err := writeDrainMarker(marker, drainConfirmed); err != nil || readDrainMarker(marker) != drainConfirmed {
		t.Fatal("confirm")
	}
}

// A supervisor that stops between asking the executor in use to drain and
// starting its successor carries the handover on when it is started again:
// that executor takes no new sessions, so it must not stay the current one.
func TestSupervisorResumesAHandoverAfterARestart(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.requestUpgrade()
	w.sup.step()
	w.confirmDrain(0)
	w.sup = w.newSupervisor()
	w.start()
	if len(w.started) != 2 || w.started[1] != 1 || w.status().Current != 1 {
		t.Fatalf("started %v status %+v", w.started, w.status())
	}

	// Stopped after writing the marker, before consuming the request: the
	// request is not carried out a second time.
	w = newSupervisorWorld(t)
	w.start()
	if err := writeDrainMarker(drainMarker(w.registration, 0), drainRequested); err != nil {
		t.Fatal(err)
	}
	w.requestUpgrade()
	w.sup = w.newSupervisor()
	w.start()
	if _, err := os.Stat(filepath.Join(w.configDir, upgradeRequestName)); !os.IsNotExist(err) {
		t.Fatal("the resumed handover consumes the request")
	}
	w.confirmDrain(0)
	w.sup.step()
	w.sup.step()
	if len(w.started) != 2 || w.status().Current != 1 || w.marker(1) != "" {
		t.Fatalf("started %v status %+v", w.started, w.status())
	}
}

// The successor recognises every session its predecessor serves: those it
// named when confirming (also ones it could not record) and recorded ones.
func TestPeerHoldsNamedAndRecordedSessions(t *testing.T) {
	registration := t.TempDir()
	if peerHolds(registration, 0, "a") {
		t.Fatal("nothing is held")
	}
	if err := writeDrainMarker(drainMarker(registration, 0), drainConfirmed, "a", "b"); err != nil {
		t.Fatal(err)
	}
	if state, held := readDrainMarkerHeld(drainMarker(registration, 0)); state != drainConfirmed || len(held) != 2 {
		t.Fatalf("state %q held %v", state, held)
	}
	if !peerHolds(registration, 0, "a") || !peerHolds(registration, 0, "b") || peerHolds(registration, 0, "c") {
		t.Fatal("the named sessions are held")
	}
	if err := os.MkdirAll(filepath.Join(slotSessionsDir(registration, 0), "c"), 0o700); err != nil {
		t.Fatal(err)
	}
	if !peerHolds(registration, 0, "c") {
		t.Fatal("a recorded session is held")
	}
	if err := writeDrainMarker(drainMarker(registration, 1), drainRequested); err != nil {
		t.Fatal(err)
	}
	if _, held := readDrainMarkerHeld(drainMarker(registration, 1)); held != nil {
		t.Fatal("a request names no sessions")
	}
}

// Each executor reads the key itself, and stdin can be read only once.
func TestSuperviseRefusesAKeyOnStdin(t *testing.T) {
	dir := t.TempDir()
	configFile := filepath.Join(dir, "executor.json")
	if err := os.WriteFile(configFile, []byte(`{"serverUrl":"wss://example.test/ws/device","deviceRef":"d"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	r, wr, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := wr.WriteString("rdev_test"); err != nil {
		t.Fatal(err)
	}
	wr.Close()
	orig := os.Stdin
	os.Stdin = r
	t.Cleanup(func() { os.Stdin = orig })
	err = runSupervise(context.Background(), nil, []string{"--program", filepath.Join(dir, "x"), "--config", configFile, "--token-stdin"})
	if err == nil || !strings.Contains(err.Error(), "--token-file") {
		t.Fatalf("err %v", err)
	}
}

// The supervisor stopped after starting the successor but before recording
// it: on restart it finds the successor by the record the executor wrote for
// itself, makes it current, and starts nothing into its locked slot.
func TestSupervisorFollowsASuccessorItHadNotRecorded(t *testing.T) {
	w := newSupervisorWorld(t)
	w.start()
	w.record(0, "held")
	w.requestUpgrade()
	w.sup.step()
	w.confirmDrain(0)
	beforeLaunch, err := os.ReadFile(filepath.Join(w.configDir, supervisorStatusName))
	if err != nil {
		t.Fatal(err)
	}
	w.sup.step()
	if len(w.started) != 2 || w.started[1] != 1 {
		t.Fatalf("started %v", w.started)
	}
	successor := w.workers[1]
	if err := writeWorkerIdentity(w.registration, 1, workerIdentity{Pid: successor.pid, Created: successor.created}); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(w.configDir, supervisorStatusName), beforeLaunch, 0o600); err != nil {
		t.Fatal(err)
	}
	w.sup = w.newSupervisor()
	w.start()
	w.sup.step()
	if len(w.started) != 2 {
		t.Fatalf("started %v: the unrecorded successor must be followed, not started again", w.started)
	}
	status := w.status()
	if status.Current != 1 || status.Workers["1"].Pid != successor.pid || status.Workers["0"].Pid != w.workers[0].pid {
		t.Fatalf("status %+v", status)
	}
	if !status.Workers["0"].Draining {
		t.Fatalf("the predecessor drains: %+v", status)
	}

	// A record left by an executor that has exited is ignored.
	successor.exit()
	w.sup = w.newSupervisor()
	w.start()
	if len(w.started) != 3 || w.started[2] != 1 {
		t.Fatalf("started %v: the exited successor is started again", w.started)
	}
}

// While draining, the marker follows the sessions still held: one released
// since confirming reads as gone to the successor.
func TestDrainMarkerFollowsTheSessionsStillHeld(t *testing.T) {
	registration := t.TempDir()
	marker := drainMarker(registration, 0)
	if err := writeDrainMarker(marker, drainRequested); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	held := []string{"a", "b"}
	calls := 0
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		watchDrainMarker(ctx, marker, func() []string {
			mu.Lock()
			defer mu.Unlock()
			calls++
			return slices.Clone(held)
		})
	}()
	defer func() {
		cancel()
		<-done
	}()
	waitHeld := func(want ...string) {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			if state, got := readDrainMarkerHeld(marker); state == drainConfirmed && slices.Equal(got, want) {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		state, got := readDrainMarkerHeld(marker)
		t.Fatalf("marker %q %v, want %v", state, got, want)
	}
	waitHeld("a", "b")
	if !peerHolds(registration, 0, "b") {
		t.Fatal("b is held")
	}
	mu.Lock()
	held = []string{"a"}
	mu.Unlock()
	waitHeld("a")
	if peerHolds(registration, 0, "b") || !peerHolds(registration, 0, "a") {
		t.Fatal("only the session still held reads as held")
	}
}

// Another config directory for the same device and state directory shares the
// registration: its supervisor is refused before it follows (and, stopping,
// would kill) the executors of the one running.
func TestSuperviseRefusesASecondSupervisorForTheRegistration(t *testing.T) {
	state := t.TempDir()
	args := func() []string {
		dir := t.TempDir()
		configFile := filepath.Join(dir, "executor.json")
		config := `{"serverUrl":"wss://example.test/ws/device","deviceRef":"d","stateDir":` + strconv.Quote(state) + `}`
		if err := os.WriteFile(configFile, []byte(config), 0o600); err != nil {
			t.Fatal(err)
		}
		tokenFile := filepath.Join(dir, "device-token")
		if err := os.WriteFile(tokenFile, []byte("rdev_test"), 0o600); err != nil {
			t.Fatal(err)
		}
		return []string{"--program", filepath.Join(dir, "x"), "--config", configFile, "--token-file", tokenFile}
	}
	first := args()
	cfg, err := config.LoadArgs(first[2:])
	if err != nil {
		t.Fatal(err)
	}
	registration, err := registrationDir(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(registration, 0o700); err != nil {
		t.Fatal(err)
	}
	held, err := lockSupervisor(filepath.Join(registration, supervisorLockName))
	if err != nil {
		t.Fatal(err)
	}
	defer held.Close()
	err = runSupervise(context.Background(), nil, args())
	if err == nil || !strings.Contains(err.Error(), "another supervisor runs for "+registration) {
		t.Fatalf("err %v", err)
	}
}

// The config file may sit in the registration directory: the supervisor's two
// locks are then one file, taken once.
func TestSuperviseStartsWithItsConfigInTheRegistration(t *testing.T) {
	state := t.TempDir()
	probe := filepath.Join(t.TempDir(), "executor.json")
	configJSON := `{"serverUrl":"wss://127.0.0.1:1/ws/device","deviceRef":"d","stateDir":` + strconv.Quote(state) + `}`
	if err := os.WriteFile(probe, []byte(configJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	probeToken := filepath.Join(filepath.Dir(probe), "device-token")
	if err := os.WriteFile(probeToken, []byte("rdev_test"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.LoadArgs([]string{"--config", probe, "--token-file", probeToken})
	if err != nil {
		t.Fatal(err)
	}
	registration, err := registrationDir(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(registration, 0o700); err != nil {
		t.Fatal(err)
	}
	configFile := filepath.Join(registration, "executor.json")
	if err := os.WriteFile(configFile, []byte(configJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	tokenFile := filepath.Join(registration, "device-token")
	if err := os.WriteFile(tokenFile, []byte("rdev_test"), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	ready := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		// The program does not exist: starting it fails, which the supervisor
		// records and retries; locking is what is tested.
		done <- runSupervise(ctx, func() { close(ready) }, []string{
			"--program", filepath.Join(t.TempDir(), "missing"), "--config", configFile, "--token-file", tokenFile,
		})
	}()
	select {
	case <-ready:
	case err := <-done:
		cancel()
		t.Fatalf("supervise stopped: %v", err)
	case <-time.After(10 * time.Second):
		cancel()
		t.Fatal("supervise did not start")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatalf("supervise: %v", err)
	}
}

// The installer asks the downloaded program whether it can supervise; an
// older one fails on the unknown flag before doing anything else.
func TestSuperviseVersionIsReported(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the executor")
	}
	out, err := exec.Command(buildSupervisedExecutor(t), "--supervise-version").Output()
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimSpace(string(out)) != strconv.Itoa(superviseVersion) {
		t.Fatalf("printed %q", out)
	}
}
