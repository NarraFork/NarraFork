package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

/*
Slots let two executors of one registration run side by side, which is how a
Windows device upgrades without ending its sessions (Windows cannot exec in
place): `supervise` starts the new program in the other slot and has the old
one drain. Each slot keeps its own session records, so the two never contend
for the store lock or restore each other's sessions:

	<registration>/sessions     slot 0 (and an executor not run by supervise)
	<registration>/sessions-1   slot 1
	<registration>/drain-<n>    the drain marker of slot n

The drain marker is how `supervise` asks a slot's executor to drain, and how
that executor confirms it: the supervisor writes "requested", the executor
answers by writing "draining" once it no longer takes new sessions, followed
by the ids of the sessions it holds (one per line). Those include sessions
whose records could not be written, so the successor recognises every session
its predecessor serves (see peerHolds). An executor
started while its slot's marker exists drains at once (one restarted to serve
the records a predecessor left). The supervisor removes the marker before it
starts a new executor in that slot.
*/

const (
	drainRequested = "requested"
	drainConfirmed = "draining"
	// drainPollInterval is how often a supervised executor looks at its marker.
	drainPollInterval = time.Second
)

// slotSessionsDir is where the executor in slot keeps its session records; an
// executor not run by supervise (slot -1) uses slot 0's directory, so becoming
// supervised keeps every existing record.
func slotSessionsDir(registration string, slot int) string {
	if slot == 1 {
		return filepath.Join(registration, "sessions-1")
	}
	return filepath.Join(registration, "sessions")
}

func drainMarker(registration string, slot int) string {
	return filepath.Join(registration, fmt.Sprintf("drain-%d", slot))
}

func otherSlot(slot int) int { return 1 - slot }

// readDrainMarker reports the marker's state: "" when there is none.
func readDrainMarker(path string) string {
	state, _ := readDrainMarkerHeld(path)
	return state
}

// readDrainMarkerHeld also returns the session ids a confirming executor held.
func readDrainMarkerHeld(path string) (state string, held []string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", nil
	}
	lines := strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n")
	if strings.TrimSpace(lines[0]) != drainConfirmed {
		return drainRequested, nil
	}
	for _, line := range lines[1:] {
		if id := strings.TrimSpace(line); id != "" {
			held = append(held, id)
		}
	}
	return drainConfirmed, held
}

func writeDrainMarker(path, state string, held ...string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	content := state + "\n"
	for _, id := range held {
		content += id + "\n"
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(content), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// peerHolds reports whether the executor in slot (a draining predecessor)
// holds a session: one it named when it confirmed draining, or one with a
// record in its slot (a predecessor started again to serve its records).
func peerHolds(registration string, slot int, id string) bool {
	if slotHolds(slotSessionsDir(registration, slot), id) {
		return true
	}
	_, held := readDrainMarkerHeld(drainMarker(registration, slot))
	for _, h := range held {
		if h == id {
			return true
		}
	}
	return false
}

// workerIdentityFile is where the executor in a slot records its own pid and
// creation time once it owns the slot's records: a supervisor that stopped
// after starting it but before recording it finds it there (see load).
func workerIdentityFile(registration string, slot int) string {
	return filepath.Join(registration, fmt.Sprintf("worker-%d.json", slot))
}

type workerIdentity struct {
	Pid     int   `json:"pid"`
	Created int64 `json:"created"`
}

func writeWorkerIdentity(registration string, slot int, id workerIdentity) error {
	data, err := json.Marshal(id)
	if err != nil {
		return err
	}
	path := workerIdentityFile(registration, slot)
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

func readWorkerIdentity(registration string, slot int) (workerIdentity, bool) {
	var id workerIdentity
	data, err := os.ReadFile(workerIdentityFile(registration, slot))
	if err != nil || json.Unmarshal(data, &id) != nil || id.Pid <= 0 {
		return workerIdentity{}, false
	}
	return id, true
}

// slotHolds reports whether the executor in a slot has a record of a session:
// its records are directories named by session id.
func slotHolds(sessionsDir, id string) bool {
	if id == "" || id == "." || id == ".." || filepath.Base(id) != id || strings.ContainsAny(id, `/\:`) {
		return false
	}
	info, err := os.Stat(filepath.Join(sessionsDir, id))
	return err == nil && info.IsDir()
}

// slotHasRecords reports whether any session record is left in a slot (the
// store's lock file does not count).
func slotHasRecords(sessionsDir string) bool {
	entries, err := os.ReadDir(sessionsDir)
	if err != nil {
		return false
	}
	for _, entry := range entries {
		if entry.IsDir() {
			return true
		}
	}
	return false
}

// watchDrainMarker drains this executor (drain, which returns the sessions it
// holds) once its slot's marker asks for it, then confirms in the marker; a
// marker present at start is acted on at once. While it drains, the list is
// kept current: a session released or expired since must read as gone to the
// successor, not as still held here.
func watchDrainMarker(ctx context.Context, marker string, drain func() []string) {
	ticker := time.NewTicker(drainPollInterval)
	defer ticker.Stop()
	var published []string
	confirmed := false
	for {
		if confirmed || readDrainMarker(marker) != "" {
			if !confirmed {
				log.Printf("asked to drain by the supervisor")
			}
			held := drain()
			if !confirmed || !slices.Equal(held, published) {
				if err := writeDrainMarker(marker, drainConfirmed, held...); err != nil {
					log.Printf("WARNING: cannot record the sessions held while draining: %v", err)
				} else {
					published = held
				}
			}
			confirmed = true
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
