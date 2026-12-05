package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"path/filepath"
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
answers by writing "draining" once it no longer takes new sessions. An executor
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
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	if state := strings.TrimSpace(string(data)); state == drainConfirmed {
		return drainConfirmed
	}
	return drainRequested
}

func writeDrainMarker(path, state string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, []byte(state+"\n"), 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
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

// watchDrainMarker drains this executor (drain) once its slot's marker asks for
// it, then confirms in the marker; a marker present at start is acted on at once.
func watchDrainMarker(ctx context.Context, marker string, drain func()) {
	ticker := time.NewTicker(drainPollInterval)
	defer ticker.Stop()
	for {
		if readDrainMarker(marker) != "" {
			log.Printf("asked to drain by the supervisor")
			drain()
			if err := writeDrainMarker(marker, drainConfirmed); err != nil {
				log.Printf("WARNING: cannot confirm draining: %v", err)
			}
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
