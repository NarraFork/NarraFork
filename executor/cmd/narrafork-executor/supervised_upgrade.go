package main

import (
	"context"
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
*/
type supervisedUpgrade struct {
	// program is the path supervise starts executors from.
	program string
	// configDir is where the supervisor looks for upgrade-request.
	configDir    string
	registration string
	slot         int
}

func (u *supervisedUpgrade) stem() string {
	return strings.TrimSuffix(filepath.Base(u.program), filepath.Ext(u.program))
}

func (u *supervisedUpgrade) stagedPattern() string {
	// The extension makes it runnable on Windows.
	return u.stem() + ".*.new" + filepath.Ext(u.program)
}

func (u *supervisedUpgrade) clean() {
	dir := filepath.Dir(u.program)
	removeMatching(dir, u.stagedPattern())
	// Set aside by earlier upgrades, the installer's included; one that still
	// runs stays until next time.
	removeMatching(dir, u.stem()+".*.old"+filepath.Ext(u.program))
}

func (u *supervisedUpgrade) stage() (*os.File, error) {
	return os.CreateTemp(filepath.Dir(u.program), u.stagedPattern())
}

func (u *supervisedUpgrade) install(file, _, _ string) (bool, error) {
	if err := checkSuperviseProgram(file); err != nil {
		return false, err
	}
	retired := filepath.Join(
		filepath.Dir(u.program),
		fmt.Sprintf("%s.%s.old%s", u.stem(), time.Now().UTC().Format("20060102150405.000"), filepath.Ext(u.program)),
	)
	if err := os.Rename(u.program, retired); err != nil {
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
	if err := os.WriteFile(filepath.Join(u.configDir, upgradeRequestName), nil, 0o600); err != nil {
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
