package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

/*
supervisedUpgrade switches an executor run by `supervise` to a received program
the way the Windows installer does: the running program is renamed aside (a
running image can be renamed, not overwritten), the new one takes its path, and
an upgrade-request asks the supervisor to hand over. That works with any
supervisor that knows upgrade-request, also one older than this executor.

The request names the program set aside, so that the supervisor can put it back
when the new one keeps failing (an older supervisor, or the request of an
installer, which names none, does without).
*/
type supervisedUpgrade struct {
	// program is the path supervise starts executors from.
	program string
	// configDir is where the supervisor looks for upgrade-request.
	configDir    string
	registration string
	slot         int
}

func (u *supervisedUpgrade) stagedPattern() string { return besideProgram(u.program, "*", "new") }

// besideProgram names a file next to program: <stem>.<middle>.<kind><ext>. The
// extension makes it runnable on Windows.
func besideProgram(program, middle, kind string) string {
	ext := filepath.Ext(program)
	return strings.TrimSuffix(filepath.Base(program), ext) + "." + middle + "." + kind + ext
}

// setAside renames program, which may be running, out of the way.
func setAside(program string) (string, error) {
	name := besideProgram(program, time.Now().UTC().Format("20060102150405.000000000"), "old")
	path := filepath.Join(filepath.Dir(program), name)
	return path, os.Rename(program, path)
}

// putBackProgram undoes an upgrade: previous, set aside by it, becomes program
// again.
func putBackProgram(program, previous string) error {
	ours, _ := filepath.Match(besideProgram(program, "*", "old"), filepath.Base(previous))
	if !ours || filepath.Dir(previous) != filepath.Dir(program) {
		return fmt.Errorf("%s was not set aside for %s", previous, program)
	}
	if _, err := os.Stat(previous); err != nil {
		return err
	}
	// It may be gone: that is one way for a new program to fail.
	failed, err := setAside(program)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := os.Rename(previous, program); err != nil {
		_ = os.Rename(failed, program)
		return err
	}
	_ = os.Remove(failed)
	return nil
}

func (u *supervisedUpgrade) clean() {
	dir := filepath.Dir(u.program)
	removeMatching(dir, u.stagedPattern())
	// Set aside by earlier upgrades, the installer's included; one that still
	// runs stays until next time.
	removeMatching(dir, besideProgram(u.program, "*", "old"))
}

func (u *supervisedUpgrade) stage() (*os.File, error) {
	return os.CreateTemp(filepath.Dir(u.program), u.stagedPattern())
}

func (u *supervisedUpgrade) install(file, _, _ string) (bool, error) {
	if err := checkSuperviseProgram(file); err != nil {
		return false, err
	}
	retired, err := setAside(u.program)
	if err != nil {
		return false, fmt.Errorf("setting the running program aside: %w", err)
	}
	restore := func(err error) (bool, error) {
		_ = os.Remove(u.program)
		if undo := os.Rename(retired, u.program); undo != nil {
			return false, fmt.Errorf("%w; the previous program is left at %s: %v", err, retired, undo)
		}
		return false, err
	}
	if err := os.Rename(file, u.program); err != nil {
		return restore(fmt.Errorf("installing the new program: %w", err))
	}
	// The supervisor waits for the other slot before it hands over.
	other := otherSlot(u.slot)
	queued := readDrainMarker(drainMarker(u.registration, other)) != "" ||
		slotHasRecords(slotSessionsDir(u.registration, other))
	if err := writeFileAtomic(filepath.Join(u.configDir, upgradeRequestName), []byte(retired)); err != nil {
		return restore(fmt.Errorf("asking the supervisor to upgrade: %w", err))
	}
	return queued, nil
}

// checkSuperviseProgram: the program runs here and is one supervise can run.
func checkSuperviseProgram(program string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, program, "--supervise-version").Output()
	if err != nil {
		return fmt.Errorf("the new program does not run here: %w", err)
	}
	if version, err := strconv.Atoi(strings.TrimSpace(string(out))); err != nil || version < 1 {
		return fmt.Errorf("the new program cannot take over from this one (it answered %q)", strings.TrimSpace(string(out)))
	}
	return nil
}
