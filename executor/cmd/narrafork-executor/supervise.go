package main

/*
`narrafork-executor supervise --program <path> <executor arguments...>`

The Windows installer registers this as the service (or scheduled task) instead
of the executor itself. It runs the executor from <path> in one of two slots
(see slots.go) and restarts it when it stops, so upgrading needs no restart of
anything that holds sessions:

  - The installer renames the running program aside, puts the new one at
    <path>, and writes <config dir>/upgrade-request.
  - The supervisor asks the executor in use to drain (its slot's drain marker),
    waits until it confirms (or a deadline passes), and starts <path> in the
    other slot. The new executor takes all new work. The old one keeps serving
    the sessions it holds, announcing itself as draining to NarraFork, and
    exits once none is left. Sessions it holds are answered "held by the
    previous executor" by the new one, so NarraFork sends those calls to it.
  - A drained executor that stops early (it crashed, or the machine rebooted)
    while its slot still has records is started again in that slot, with the
    current program, already draining: it serves what was recorded (running
    sessions as lost) until those are released. Bounded, see maxRevivals.
  - An upgrade-request may name the program set aside for the new one. If the new
    one then stops maxUnsettledStarts times before it has run for settleAfter,
    the supervisor puts that program back and starts it again (goBack).
  - Another upgrade while a predecessor still drains waits for it to exit
    (pendingUpgrade in the status file): at most two executors run at once.

<config dir>/supervisor.json records the slots' processes, so a restarted
supervisor follows the executors already running instead of starting more, and
the installer reads which program the executor in use runs. Stopping the
supervisor (the service) stops its executors.

Every argument after --program is passed to the executors, which run with
--slot added; --config is required (the request and status files live beside it).
*/

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/narrafork/executor/internal/config"
	"github.com/narrafork/executor/internal/session"
)

// superviseVersion is what `--supervise-version` prints: the revision of the
// installer-facing protocol (the command line, `upgrade-request`, and
// `supervisor.json`).
const superviseVersion = 1

const (
	supervisorStatusName  = "supervisor.json"
	supervisorLockName    = "supervisor.lock"
	supervisorLogName     = "supervisor.log"
	upgradeRequestName    = "upgrade-request"
	supervisorTick        = time.Second
	drainConfirmTimeout   = 15 * time.Second
	maxRevivals           = 3
	restartWindow         = 10 * time.Minute
	maxRestartsPerWindow  = 5
	maxSupervisorLogBytes = 10 << 20
)

// workerProc is one executor process the supervisor runs or follows.
type workerProc interface {
	Pid() int
	// Created identifies the process together with its pid (pids are reused).
	Created() int64
	Done() <-chan struct{}
	Kill()
}

// supervisorEnv is what the supervisor does to the system; tests replace it.
type supervisorEnv struct {
	// start runs the program in slot (draining when its marker says so).
	start func(slot int) (workerProc, error)
	// adopt follows a recorded process that still runs.
	adopt func(pid int, created int64) (workerProc, bool)
	// digest is the SHA-256 of the program now installed.
	digest func() (string, error)
	// putBack installs the program set aside as previous again.
	putBack func(previous string) error
	now     func() time.Time
}

type workerRecord struct {
	Pid           int    `json:"pid"`
	Created       int64  `json:"created"`
	ProgramSha256 string `json:"programSha256,omitempty"`
	StartedAt     string `json:"startedAt"`
	Draining      bool   `json:"draining,omitempty"`
}

// supervisorStatus is supervisor.json.
type supervisorStatus struct {
	Version int `json:"version"`
	// Current is the slot whose executor takes new work.
	Current int                     `json:"current"`
	Workers map[string]workerRecord `json:"workers"`
	// PendingUpgrade: an upgrade was requested while a predecessor still
	// drains; it is carried out once that one has exited.
	PendingUpgrade bool `json:"pendingUpgrade,omitempty"`
	// Previous is the program set aside for the one now installed, until that
	// one has proved to work; FailedStarts is how often it stopped before.
	Previous     string `json:"previous,omitempty"`
	FailedStarts int    `json:"failedStarts,omitempty"`
	LastError    string `json:"lastError,omitempty"`
	UpdatedAt    string `json:"updatedAt"`
}

type supervisor struct {
	env          supervisorEnv
	registration string
	statusPath   string
	requestPath  string

	current  int
	workers  [2]workerProc
	records  [2]workerRecord
	revivals int
	starts   []time.Time
	// handover: the slot asked to drain before its successor starts.
	handover *handover
	pending  bool
	// previous and failedStarts: see supervisorStatus.
	previous     string
	failedStarts int
	lastErr      string
	wake         chan struct{}
}

type handover struct {
	from     int
	deadline time.Time
}

func newSupervisor(env supervisorEnv, registration, configDir string) *supervisor {
	return &supervisor{
		env:          env,
		registration: registration,
		statusPath:   filepath.Join(configDir, supervisorStatusName),
		requestPath:  filepath.Join(configDir, upgradeRequestName),
		wake:         make(chan struct{}, 1),
	}
}

// run supervises until ctx ends, then stops the executors.
func (s *supervisor) run(ctx context.Context, ready func()) {
	s.load()
	if ready != nil {
		ready()
	}
	ticker := time.NewTicker(supervisorTick)
	defer ticker.Stop()
	for {
		s.step()
		select {
		case <-ctx.Done():
			s.stopAll()
			return
		case <-ticker.C:
		case <-s.wake:
		}
	}
}

// load follows the executors a previous supervisor left running.
func (s *supervisor) load() {
	var status supervisorStatus
	if data, err := os.ReadFile(s.statusPath); err == nil && json.Unmarshal(data, &status) == nil {
		if status.Current == 1 {
			s.current = 1
		}
		for slot := range 2 {
			rec, ok := status.Workers[strconv.Itoa(slot)]
			if !ok || rec.Pid <= 0 {
				continue
			}
			if proc, alive := s.env.adopt(rec.Pid, rec.Created); alive {
				s.watch(slot, proc, rec)
				log.Printf("following the executor in slot %d (pid %d)", slot, rec.Pid)
			}
		}
		s.pending = status.PendingUpgrade
		s.previous, s.failedStarts = status.Previous, status.FailedStarts
	}
	// An executor started just before the supervisor stopped, not yet recorded
	// in the status: it recorded itself once it owned its slot.
	for slot := range 2 {
		if s.workers[slot] != nil {
			continue
		}
		id, ok := readWorkerIdentity(s.registration, slot)
		if !ok {
			continue
		}
		if proc, alive := s.env.adopt(id.Pid, id.Created); alive {
			s.watch(slot, proc, workerRecord{
				Pid:       id.Pid,
				Created:   id.Created,
				StartedAt: s.env.now().UTC().Format(time.RFC3339),
				Draining:  readDrainMarker(drainMarker(s.registration, slot)) != "",
			})
			log.Printf("following the executor in slot %d (pid %d), found by its own record", slot, id.Pid)
		}
	}
	// The executor in use was asked to drain (the supervisor stopped during a
	// handover). It takes no new sessions any more, so it must not stay the
	// current one: if its successor already runs, that one is current;
	// otherwise the handover is carried on.
	if readDrainMarker(drainMarker(s.registration, s.current)) != "" {
		from, other := s.current, otherSlot(s.current)
		s.takeRequest()
		if s.workers[other] != nil && readDrainMarker(drainMarker(s.registration, other)) == "" {
			log.Printf("the handover from slot %d had completed", from)
			if s.workers[from] != nil {
				s.records[from].Draining = true
			}
			s.current = other
		} else {
			log.Printf("resuming the handover from slot %d", from)
			s.handover = &handover{from: from, deadline: s.env.now().Add(drainConfirmTimeout)}
		}
	}
	s.save()
}

// step brings the slots to where they should be; called every tick and when
// an executor exits.
func (s *supervisor) step() {
	changed := s.reap()
	if s.handover != nil {
		changed = s.continueHandover() || changed
	} else {
		changed = s.settle() || changed
		if s.workers[s.current] == nil {
			changed = s.startCurrent() || changed
		}
		changed = s.tendPredecessor() || changed
		changed = s.checkUpgrade() || changed
	}
	if changed {
		s.save()
	}
}

func (s *supervisor) reap() bool {
	changed := false
	for slot := range 2 {
		proc := s.workers[slot]
		if proc == nil {
			continue
		}
		select {
		case <-proc.Done():
			log.Printf("the executor in slot %d (pid %d) exited", slot, proc.Pid())
			if s.previous != "" && slot == s.current && s.handover == nil && !s.ranLongEnough() {
				s.failedStarts++
			}
			s.workers[slot] = nil
			s.records[slot] = workerRecord{}
			changed = true
		default:
		}
	}
	return changed
}

// startCurrent (re)starts the executor taking new work, rate limited.
func (s *supervisor) startCurrent() bool {
	if s.previous == "" {
		// An upgrade still waiting for its turn: its program is what starts now.
		if s.previous = s.requestedPrevious(); s.previous != "" {
			s.failedStarts = 0
		}
	}
	if s.previous != "" && s.failedStarts >= maxUnsettledStarts {
		s.goBack()
	}
	now := s.env.now()
	recent := s.starts[:0]
	for _, at := range s.starts {
		if now.Sub(at) < restartWindow {
			recent = append(recent, at)
		}
	}
	s.starts = recent
	if len(s.starts) >= maxRestartsPerWindow {
		if s.lastErr == "" {
			s.fail(fmt.Errorf("the executor stopped %d times within %s; see executor-%d.log", maxRestartsPerWindow, restartWindow, s.current))
			return true
		}
		return false
	}
	s.starts = append(s.starts, now)
	// It takes new work: a marker left from an earlier generation must not
	// make it drain.
	_ = os.Remove(drainMarker(s.registration, s.current))
	return s.startIn(s.current, false)
}

// requestedPrevious is the program an upgrade-request names as set aside.
func (s *supervisor) requestedPrevious() string {
	data, _ := os.ReadFile(s.requestPath)
	return strings.TrimSpace(string(data))
}

// takeRequest consumes the upgrade-request, if there is one.
func (s *supervisor) takeRequest() {
	if _, err := os.Stat(s.requestPath); err != nil {
		return
	}
	s.previous, s.failedStarts = s.requestedPrevious(), 0
	// Recorded first: a supervisor restarted in between still knows it.
	s.save()
	_ = os.Remove(s.requestPath)
}

// ranLongEnough: the executor taking new work has run for settleAfter.
func (s *supervisor) ranLongEnough() bool {
	started, err := time.Parse(time.RFC3339, s.records[s.current].StartedAt)
	return err == nil && s.env.now().Sub(started) >= settleAfter
}

// settle forgets the previous program once the new one has proved to work.
func (s *supervisor) settle() bool {
	if s.previous == "" || s.workers[s.current] == nil || !s.ranLongEnough() {
		return false
	}
	s.previous, s.failedStarts = "", 0
	return true
}

// goBack puts the previous program back in place of one that keeps failing.
func (s *supervisor) goBack() {
	err := s.env.putBack(s.previous)
	if err != nil {
		log.Printf("ERROR: the new program failed %d times within %s of starting, and the previous one cannot be put back: %v", s.failedStarts, settleAfter, err)
	} else {
		log.Printf("ERROR: the new program failed %d times within %s of starting; going back to the previous one", s.failedStarts, settleAfter)
		s.starts = nil
	}
	s.previous, s.failedStarts = "", 0
	// A request still waiting was for the program just given up.
	_ = os.Remove(s.requestPath)
	s.pending = false
}

// tendPredecessor sees to the slot not in use: a stopped predecessor with
// records left is started again to serve them; one with none is done.
func (s *supervisor) tendPredecessor() bool {
	other := otherSlot(s.current)
	if s.workers[other] != nil {
		return false
	}
	if !slotHasRecords(slotSessionsDir(s.registration, other)) {
		_ = os.Remove(drainMarker(s.registration, other))
		s.revivals = 0
		return false
	}
	if s.revivals >= maxRevivals {
		return false
	}
	s.revivals++
	log.Printf("slot %d still has session records; starting an executor there to serve them", other)
	if err := writeDrainMarker(drainMarker(s.registration, other), drainRequested); err != nil {
		s.fail(fmt.Errorf("drain marker: %w", err))
		return true
	}
	return s.startIn(other, true)
}

// checkUpgrade starts a handover when the installer asked for one.
func (s *supervisor) checkUpgrade() bool {
	if _, err := os.Stat(s.requestPath); err != nil {
		return false
	}
	other := otherSlot(s.current)
	if s.workers[other] != nil || slotHasRecords(slotSessionsDir(s.registration, other)) {
		if !s.pending {
			log.Printf("upgrade requested while the previous executor still drains; it follows once that one exits")
			s.pending = true
			return true
		}
		return false
	}
	s.pending = false
	from := s.current
	log.Printf("upgrade requested: the executor in slot %d drains, a new one starts in slot %d", from, other)
	_ = os.Remove(drainMarker(s.registration, other))
	if s.workers[from] == nil {
		// Nothing runs there: the new executor starts at once, and records
		// left in the old slot are served as above.
		s.takeRequest()
		s.current = other
		s.revivals = 0
		s.starts = nil
		return s.startIn(other, false) || true
	}
	// The marker is the durable record of the handover: written before the
	// request is consumed, so a supervisor restarted in between resumes it (load).
	if err := writeDrainMarker(drainMarker(s.registration, from), drainRequested); err != nil {
		s.fail(fmt.Errorf("drain marker: %w", err))
		return true
	}
	s.takeRequest()
	s.handover = &handover{from: from, deadline: s.env.now().Add(drainConfirmTimeout)}
	return true
}

// continueHandover starts the successor once the old executor confirms it
// drains (it then announces itself as draining, so its next connection does
// not displace the successor's), or exits, or the deadline passes.
func (s *supervisor) continueHandover() bool {
	h := s.handover
	confirmed := readDrainMarker(drainMarker(s.registration, h.from)) == drainConfirmed
	if !confirmed && s.workers[h.from] != nil && s.env.now().Before(h.deadline) {
		return false
	}
	if !confirmed && s.workers[h.from] != nil {
		log.Printf("the executor in slot %d did not confirm draining in time; starting its successor anyway", h.from)
	}
	s.handover = nil
	if s.workers[h.from] != nil {
		s.records[h.from].Draining = true
	}
	s.current = otherSlot(h.from)
	s.revivals = 0
	s.starts = nil
	s.startIn(s.current, false)
	return true
}

func (s *supervisor) startIn(slot int, draining bool) bool {
	// Read before starting: the process is recorded as soon as it runs.
	digest, err := s.env.digest()
	if err != nil {
		digest = ""
	}
	proc, err := s.env.start(slot)
	if err != nil {
		s.fail(fmt.Errorf("start the executor in slot %d: %w", slot, err))
		if s.previous != "" && slot == s.current {
			s.failedStarts++
		}
		return true
	}
	rec := workerRecord{
		Pid:           proc.Pid(),
		Created:       proc.Created(),
		ProgramSha256: digest,
		StartedAt:     s.env.now().UTC().Format(time.RFC3339),
		Draining:      draining,
	}
	s.watch(slot, proc, rec)
	s.lastErr = ""
	s.save()
	log.Printf("started the executor in slot %d (pid %d)", slot, rec.Pid)
	return true
}

func (s *supervisor) watch(slot int, proc workerProc, rec workerRecord) {
	s.workers[slot] = proc
	s.records[slot] = rec
	go func() {
		<-proc.Done()
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}()
}

func (s *supervisor) fail(err error) {
	log.Printf("ERROR: %v", err)
	s.lastErr = err.Error()
}

func (s *supervisor) stopAll() {
	for slot := range 2 {
		if proc := s.workers[slot]; proc != nil {
			proc.Kill()
			select {
			case <-proc.Done():
			case <-time.After(5 * time.Second):
			}
			s.workers[slot] = nil
			s.records[slot] = workerRecord{}
		}
	}
	s.save()
}

func (s *supervisor) status() supervisorStatus {
	status := supervisorStatus{
		Version:        1,
		Current:        s.current,
		Workers:        map[string]workerRecord{},
		PendingUpgrade: s.pending,
		Previous:       s.previous,
		FailedStarts:   s.failedStarts,
		LastError:      s.lastErr,
		UpdatedAt:      s.env.now().UTC().Format(time.RFC3339),
	}
	for slot := range 2 {
		if s.workers[slot] != nil {
			status.Workers[strconv.Itoa(slot)] = s.records[slot]
		}
	}
	return status
}

func (s *supervisor) save() {
	data, err := json.MarshalIndent(s.status(), "", "  ")
	if err != nil {
		return
	}
	tmp := s.statusPath + ".tmp"
	if err := os.WriteFile(tmp, append(data, '\n'), 0o600); err == nil {
		err = os.Rename(tmp, s.statusPath)
		if err != nil {
			log.Printf("WARNING: cannot record the supervisor status: %v", err)
		}
	}
}

// runSupervise is the `supervise` command.
func runSupervise(ctx context.Context, ready func(), args []string) error {
	program, workerArgs := takeProgramFlag(args)
	if program == "" || !filepath.IsAbs(program) {
		return fmt.Errorf("supervise: --program <absolute path> is required")
	}
	cfg, err := config.LoadArgs(workerArgs)
	if err != nil {
		return fmt.Errorf("supervise: executor arguments: %w", err)
	}
	if cfg.Slot >= 0 {
		return fmt.Errorf("supervise: --slot is chosen by the supervisor")
	}
	if cfg.ListenAddr != "" {
		return fmt.Errorf("supervise: executors under supervise connect out; --listen is not supported")
	}
	// Each executor it starts (and starts again) reads the key itself; stdin
	// can be read only once.
	if cfg.TokenStdin || cfg.TokenFile == "-" {
		return fmt.Errorf("supervise: give the key with --token-file <path>, not on stdin")
	}
	configPath := configFlag(workerArgs)
	if configPath == "" {
		return fmt.Errorf("supervise: --config is required")
	}
	configDir := filepath.Dir(configPath)
	registration, err := registrationDir(cfg)
	if err != nil {
		return fmt.Errorf("supervise: state directory: %w", err)
	}
	if err := os.MkdirAll(registration, 0o700); err != nil {
		return fmt.Errorf("supervise: state directory: %w", err)
	}

	logFile := openTrimmedLog(filepath.Join(configDir, supervisorLogName))
	if logFile != nil {
		defer logFile.Close()
		log.SetOutput(io.MultiWriter(log.Writer(), logFile))
	}
	// One supervisor per installation (its status and requests) and per
	// registration (its slots, markers and executors' own records): another
	// config directory for the same device and state would otherwise follow,
	// and on stopping kill, executors that are not its own. Held until the
	// executors are stopped. The config file may sit in the registration
	// directory: one lock then, as a second on the same file would fail.
	lockDirs := []string{configDir}
	if !sameDir(configDir, registration) {
		lockDirs = append(lockDirs, registration)
	}
	for _, dir := range lockDirs {
		lock, err := lockSupervisor(filepath.Join(dir, supervisorLockName))
		if err != nil {
			return err
		}
		defer lock.Close()
	}

	env := supervisorEnv{
		start: func(slot int) (workerProc, error) {
			argv := append(append([]string{}, workerArgs...), "--slot", strconv.Itoa(slot))
			return startWorker(program, argv, filepath.Join(configDir, fmt.Sprintf("executor-%d.log", slot)))
		},
		adopt:   adoptWorker,
		digest:  func() (string, error) { return fileSha256(program) },
		putBack: func(previous string) error { return putBackProgram(program, previous) },
		now:     time.Now,
	}
	log.Printf("supervising %s (state in %s)", program, registration)
	newSupervisor(env, registration, configDir).run(ctx, ready)
	log.Printf("supervisor stopped")
	return nil
}

// takeProgramFlag removes --program (or -program, with "=" or a separate
// value) from the arguments; the rest are the executor's.
// sameDir reports whether a and b are one directory, also through different
// spellings or links.
func sameDir(a, b string) bool {
	ai, errA := os.Stat(a)
	bi, errB := os.Stat(b)
	if errA != nil || errB != nil {
		return filepath.Clean(a) == filepath.Clean(b)
	}
	return os.SameFile(ai, bi)
}

// lockSupervisor takes the supervisor lock at path, failing at once if
// another supervisor holds it.
func lockSupervisor(path string) (*os.File, error) {
	dir := filepath.Dir(path)
	lock, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("supervise: lock: %w", err)
	}
	if err := session.LockExclusive(lock); err != nil {
		lock.Close()
		if errors.Is(err, session.ErrStoreInUse) {
			return nil, fmt.Errorf("supervise: another supervisor runs for %s", dir)
		}
		return nil, fmt.Errorf("supervise: lock: %w", err)
	}
	return lock, nil
}

func takeProgramFlag(args []string) (program string, rest []string) {
	for i := 0; i < len(args); i++ {
		arg := args[i]
		switch {
		case (arg == "--program" || arg == "-program") && i+1 < len(args):
			program = args[i+1]
			i++
		case strings.HasPrefix(arg, "--program="):
			program = strings.TrimPrefix(arg, "--program=")
		case strings.HasPrefix(arg, "-program="):
			program = strings.TrimPrefix(arg, "-program=")
		default:
			rest = append(rest, arg)
		}
	}
	return program, rest
}

// configFlag finds --config in executor arguments (both -config and --config,
// with "=" or a separate value).
func configFlag(args []string) string {
	for i, arg := range args {
		for _, name := range []string{"-config", "--config"} {
			if arg == name && i+1 < len(args) {
				return args[i+1]
			}
			if len(arg) > len(name)+1 && arg[:len(name)+1] == name+"=" {
				return arg[len(name)+1:]
			}
		}
	}
	return ""
}

func fileSha256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// openTrimmedLog opens a log for appending, emptied first once it grew large.
func openTrimmedLog(path string) *os.File {
	if info, err := os.Stat(path); err == nil && info.Size() > maxSupervisorLogBytes {
		_ = os.Truncate(path, 0)
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return nil
	}
	return f
}
