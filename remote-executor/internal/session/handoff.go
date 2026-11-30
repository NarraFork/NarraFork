package session

import (
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"time"
)

// Handing running sessions to a new executor image (in-place exec upgrade).
//
// The executor replaces its own program with execve, keeping its pid, so the
// sessions' processes stay its children and their exits can still be waited
// for. Before that, PrepareHandoff makes the sessions quiescent:
//
//   - New sessions are refused.
//   - Exits are frozen: a process that exits from now on is not reaped by this
//     image (the reap gate is held), so the new image reaps it and records its
//     exit code. Exits already being recorded finish first.
//   - Writes wait: an input applied from now on would be missing from the
//     handed-over write ids, and a retry after the exec would apply it again.
//   - Readers pause between reads, after everything they read is in the
//     journal and its record on disk; unread output stays in the kernel.
//
// What the new image needs (each session's id, kind and process: pid, the
// output descriptor, the exec deadline) is returned as a HandoffState. The new
// image restores each session's output from its record on disk and adopts its
// process (UseStoreAdopting). If the exec does not happen, AbortHandoff
// resumes everything as it was.

// ErrPaused is returned by a Pauser's Read while it is paused: nothing was
// consumed, and reading may resume later.
var ErrPaused = errors.New("reading is paused")

// Pauser is a Process whose output reading can stop between reads without
// consuming anything, and that can describe itself to a new executor image.
type Pauser interface {
	// Pause makes a blocked or later Read return ErrPaused once any read in
	// progress has returned its bytes.
	Pause() error
	// Resume undoes Pause.
	Resume()
	// HandoffProcess describes the process for Adopter.Adopt in the new image,
	// and lists the descriptors that must survive the exec.
	HandoffProcess() (process json.RawMessage, fds []int, err error)
}

// ExitWaiter is a Process that can wait for its exit without reaping it, so
// the exit can be left to a new image during a handoff.
type ExitWaiter interface {
	WaitExited()
}

// Adopter rebuilds processes described by HandoffProcess, in the new image.
type Adopter interface {
	Adopt(kind string, process json.RawMessage) (Process, error)
	// Discard releases the descriptor of a session whose exit was already
	// recorded (its process was reaped before the exec).
	Discard(process json.RawMessage)
	// Abandon stops a still-running process that cannot be adopted (its record
	// is gone or unusable), closes its descriptor and reaps it, so nothing keeps
	// running out of reach.
	Abandon(kind string, process json.RawMessage)
}

// HandoffEntry is one running session handed to the new image.
type HandoffEntry struct {
	SessionID     string          `json:"sessionId"`
	Kind          string          `json:"kind"`
	Process       json.RawMessage `json:"process"`
	ReleaseOnExit bool            `json:"releaseOnExit,omitempty"`
	// Writes are the recently applied write ids, so a retry of an input whose
	// reply was lost across the exec is still recognised as a duplicate.
	Writes []string `json:"writes,omitempty"`
	fds    []int
}

// HandoffVersion is the HandoffState format; an image that does not know it
// must not be exec'd into.
const HandoffVersion = 1

// HandoffState is everything the new image needs to keep the sessions going.
type HandoffState struct {
	Version  int            `json:"version"`
	Sessions []HandoffEntry `json:"sessions"`
}

// FDs lists the descriptors the exec must leave open (clear close-on-exec).
func (s *HandoffState) FDs() []int {
	var fds []int
	for _, e := range s.Sessions {
		fds = append(fds, e.fds...)
	}
	return fds
}

const handoffStartWait = 5 * time.Second

// handoffPauseWait bounds how long a reader may take to pause (a variable for tests).
var handoffPauseWait = 5 * time.Second

// PrepareHandoff makes the sessions quiescent and describes them. On success
// the manager stays frozen until the process image is replaced or
// AbortHandoff is called; on failure it has already been resumed.
func (m *Manager) PrepareHandoff() (*HandoffState, error) {
	m.mu.Lock()
	switch {
	case m.closed:
		m.mu.Unlock()
		return nil, errors.New("executor is shutting down")
	case m.handingOff:
		m.mu.Unlock()
		return nil, errors.New("a handoff is already in progress")
	case m.store == nil:
		m.mu.Unlock()
		return nil, errors.New("sessions are not recorded on disk, so they cannot be handed over")
	}
	// Refuse before freezing anything when a running session could not be paused.
	for _, s := range m.sessions {
		if exited, _, _ := s.exitState(); exited || s.proc == nil {
			continue
		}
		if _, ok := s.proc.(Pauser); !ok {
			m.mu.Unlock()
			return nil, fmt.Errorf("session %s cannot be handed over", s.id)
		}
		if _, ok := s.proc.(ExitWaiter); !ok {
			m.mu.Unlock()
			return nil, fmt.Errorf("session %s cannot be handed over", s.id)
		}
	}
	m.handingOff = true
	m.mu.Unlock()

	// Sessions reserved before the flag was set may still be starting.
	deadline := time.Now().Add(handoffStartWait)
	for m.startingSessions() > 0 {
		if time.Now().After(deadline) {
			m.endHandoff()
			return nil, errors.New("a session is still starting")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// Exits being recorded finish; later ones wait for the new image.
	m.reapGate.Lock()

	m.mu.Lock()
	var running []*Session
	for _, s := range m.sessions {
		if exited, _, _ := s.exitState(); !exited && s.proc != nil {
			running = append(running, s)
		}
	}
	m.mu.Unlock()

	state := &HandoffState{Version: HandoffVersion}
	// Every session touched is rolled back on failure, including one whose
	// pause timed out: its reader may still park later and must find it undone.
	var frozen []*Session
	fail := func(err error) (*HandoffState, error) {
		m.thaw(frozen)
		m.reapGate.Unlock()
		m.endHandoff()
		return nil, err
	}
	for _, s := range running {
		pauser, ok := s.proc.(Pauser)
		if !ok {
			return fail(fmt.Errorf("session %s cannot be handed over", s.id))
		}
		// A write blocked on a terminal that does not read its input could hold
		// the lock indefinitely; the upgrade is declined rather than waiting.
		if !lockWithin(&s.writeMu, handoffPauseWait) {
			return fail(fmt.Errorf("session %s: an input write is still in progress", s.id))
		}
		frozen = append(frozen, s)
		if err := s.pauseReader(pauser); err != nil {
			return fail(fmt.Errorf("session %s: %w", s.id, err))
		}
		// Checked only now that the reader has stopped: its last write may have failed.
		if !s.recordedUpToJournalEnd() {
			return fail(fmt.Errorf("session %s is not fully recorded on disk", s.id))
		}
		process, fds, err := pauser.HandoffProcess()
		if err != nil {
			return fail(fmt.Errorf("session %s: %w", s.id, err))
		}
		s.mu.Lock()
		release := s.releaseOnExit
		s.mu.Unlock()
		state.Sessions = append(state.Sessions, HandoffEntry{
			SessionID:     s.id,
			Kind:          s.kind,
			Process:       process,
			ReleaseOnExit: release,
			Writes:        append([]string(nil), s.seenList...),
			fds:           fds,
		})
	}
	m.mu.Lock()
	m.handoffPaused = frozen
	m.mu.Unlock()
	return state, nil
}

// recordedUpToJournalEnd: the record on disk holds every byte the journal
// served, so the new image resumes at the same sequence number.
func (s *Session) recordedUpToJournalEnd() bool {
	if s.log == nil || s.log.failed {
		return false
	}
	_, end, _ := s.journal.Bounds()
	return s.log.end == end
}

// AbortHandoff resumes a manager frozen by a successful PrepareHandoff when
// the exec did not happen.
func (m *Manager) AbortHandoff() {
	m.mu.Lock()
	paused := m.handoffPaused
	active := m.handingOff
	m.mu.Unlock()
	if !active {
		return
	}
	m.thaw(paused)
	m.reapGate.Unlock()
	m.endHandoff()
}

func (m *Manager) endHandoff() {
	m.mu.Lock()
	m.handingOff = false
	m.handoffPaused = nil
	m.mu.Unlock()
}

// lockWithin takes mu if it becomes free within d.
func lockWithin(mu *sync.Mutex, d time.Duration) bool {
	deadline := time.Now().Add(d)
	for !mu.TryLock() {
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(5 * time.Millisecond)
	}
	return true
}

// thaw resumes the readers and writes of sessions frozen for a handoff.
func (m *Manager) thaw(sessions []*Session) {
	for _, s := range sessions {
		s.resumeReader()
		s.writeMu.Unlock()
	}
}

func (m *Manager) startingSessions() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	n := 0
	for _, s := range m.sessions {
		if s.proc == nil {
			n++
		}
	}
	return n
}

// pauseReader stops s's reader between reads and waits until it has recorded
// everything it read (or its output has ended).
func (s *Session) pauseReader(p Pauser) error {
	s.readerMu.Lock()
	parked := make(chan struct{})
	s.readerParked = parked
	s.readerResume = make(chan struct{})
	s.readerPauser = p
	s.readerMu.Unlock()
	if err := p.Pause(); err != nil {
		return err
	}
	select {
	case <-parked:
		return nil
	case <-s.readDone:
		return nil
	case <-time.After(handoffPauseWait):
		return errors.New("its output reader did not pause")
	}
}

func (s *Session) resumeReader() {
	s.readerMu.Lock()
	p, resume := s.readerPauser, s.readerResume
	s.readerPauser, s.readerParked, s.readerResume = nil, nil, nil
	s.readerMu.Unlock()
	if p != nil {
		p.Resume()
	}
	if resume != nil {
		close(resume)
	}
}

// park is called by the reader when Read reports ErrPaused: it announces that
// everything read so far is recorded and returns what to wait on.
func (s *Session) park() <-chan struct{} {
	s.readerMu.Lock()
	parked, resume := s.readerParked, s.readerResume
	s.readerParked = nil
	s.readerMu.Unlock()
	if parked != nil {
		close(parked)
	}
	if resume == nil {
		// A pause that was already undone: read again.
		closed := make(chan struct{})
		close(closed)
		return closed
	}
	return resume
}

// UseStoreAdopting is UseStore in an image that received a handoff: sessions
// in state that were still running when it was taken are adopted (their
// process keeps running and is reaped here) instead of being reported lost.
// A session whose exit was recorded before the exec is restored as exited and
// its handed descriptor released.
func (m *Manager) UseStoreAdopting(st *DiskStore, state *HandoffState, adopter Adopter) error {
	entries := make(map[string]HandoffEntry, len(state.Sessions))
	for _, e := range state.Sessions {
		entries[e.SessionID] = e
	}
	restored, err := st.load(m.limits.RetainBytes, m.now(), func(id string) bool {
		_, ok := entries[id]
		return ok
	})
	if err != nil {
		for _, e := range state.Sessions {
			adopter.Abandon(e.Kind, e.Process)
		}
		return err
	}
	var adopted []*Session
	for i := range restored {
		r := &restored[i]
		entry, handed := entries[r.meta.SessionID]
		if !handed {
			continue
		}
		delete(entries, r.meta.SessionID)
		if r.meta.Exited {
			adopter.Discard(entry.Process)
			continue
		}
		proc, err := adopter.Adopt(entry.Kind, entry.Process)
		if err != nil {
			adopter.Abandon(entry.Kind, entry.Process)
			// Its process cannot be followed here: report it lost, as after a crash.
			r.meta.Exited, r.meta.Lost, r.meta.ExitCode, r.meta.ExitedAt = true, true, -1, m.now()
			r.storageErr = errors.Join(fmt.Errorf("adopting the handed-over process: %w", err), writeMeta(st.sessionDir(r.meta.SessionID), r.meta))
			continue
		}
		seen := make(map[string]struct{}, len(entry.Writes))
		for _, id := range entry.Writes {
			seen[id] = struct{}{}
		}
		s := &Session{
			id:            r.meta.SessionID,
			kind:          r.meta.Kind,
			proc:          proc,
			journal:       resumedJournal(m.limits.RetainBytes, r.firstSeq, r.data),
			limits:        m.limits,
			startedAt:     r.meta.StartedAt,
			releaseOnExit: entry.ReleaseOnExit,
			log: &sessionLog{
				dir:          st.sessionDir(r.meta.SessionID),
				segmentBytes: st.segmentBytes,
				retain:       int64(m.limits.RetainBytes),
				meta:         r.meta,
				end:          r.firstSeq + int64(len(r.data)),
			},
			seen:     seen,
			seenList: append([]string(nil), entry.Writes...),
		}
		r.adopted = s
		adopted = append(adopted, s)
	}
	// Handed sessions without a usable record cannot be served: stop them.
	for _, e := range entries {
		adopter.Abandon(e.Kind, e.Process)
	}
	if err := m.useRestored(st, restored); err != nil {
		return err
	}
	for _, s := range adopted {
		m.run(s)
	}
	return nil
}

// ReleaseStore releases the state directory's lock: the last step before the
// exec (which would close it anyway), after which the new image takes the
// directory. The manager must not record anything afterwards.
func (m *Manager) ReleaseStore() error {
	m.mu.Lock()
	st := m.store
	m.mu.Unlock()
	if st == nil {
		return nil
	}
	return st.Close()
}
