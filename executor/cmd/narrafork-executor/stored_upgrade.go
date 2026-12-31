package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/narrafork/executor/internal/config"
	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/session"
)

/*
A program received over the connection on Linux and macOS is stored in this
registration's state directory, not written over the installed one: the usual
install is a system service whose account can write only there (the program sits
in a read-only /usr/local/bin).

	<registration>/program/upgrade.json   which stored program to run, and the
	                                      digest of the installed one it upgrades
	<registration>/program/narrafork-executor-<version>-<digest>

The executor execs the stored program at once (sessions handed over). When the
service starts again it starts the installed program, which execs the stored one
before doing anything else (runStoredUpgrade).

An upgrade belongs to the installed program it was applied to. Once the installer
puts another one there, older or newer, the digest no longer matches and the
stored program is forgotten: what an operator installs by hand always wins.

A new program must prove itself: until it has run for settleAfter, every start is
counted in the record, and one that keeps stopping before that is given up for
the program it replaced (giveUpFailing). The installed program decides this, not
the one that fails.
*/
type storedUpgrades struct {
	dir string
	// installed is the program the service starts.
	installed string
	// running is the program of this process: the installed or a stored one.
	running string
	reexec  handlers.ReexecFunc
	// mu: an upgrade may be applied while the running one settles.
	mu sync.Mutex
}

type storedProgram struct {
	Program string `json:"program"`
	Sha256  string `json:"sha256"`
	Version string `json:"version"`
}

type upgradeRecord struct {
	// InstalledSha256 is the installed program this upgrade was applied to.
	InstalledSha256 string `json:"installedSha256"`
	storedProgram
	// UnsettledStarts counts the starts of a program that has not yet run for
	// settleAfter; 0 once it has.
	UnsettledStarts int `json:"unsettledStarts,omitempty"`
	// Previous is the stored program an unsettled one replaced; nil when that
	// was the installed program.
	Previous *storedProgram `json:"previous,omitempty"`
}

const (
	// settleAfter is how long a new program must run to count as working, and
	// maxUnsettledStarts how often it may stop before that. More than one: the
	// machine or the service may be restarted just then.
	settleAfter        = time.Minute
	maxUnsettledStarts = 3

	storedProgramPrefix = "narrafork-executor-"
	incomingPattern     = "incoming-*"
	// installedProgramEnv tells a stored program which one the service starts.
	installedProgramEnv = "NARRAFORK_EXECUTOR_INSTALLED"
)

func newStoredUpgrades(registration, installed, running string) *storedUpgrades {
	return &storedUpgrades{dir: filepath.Join(registration, "program"), installed: installed, running: running}
}

// takeInstalledProgram is the installed program's path when this process runs a
// stored one, "" otherwise. The variable is not passed on to what we start.
func takeInstalledProgram() string {
	path := os.Getenv(installedProgramEnv)
	_ = os.Unsetenv(installedProgramEnv)
	return path
}

func (u *storedUpgrades) recordPath() string { return filepath.Join(u.dir, "upgrade.json") }

func (u *storedUpgrades) clean() { removeMatching(u.dir, incomingPattern) }

func (u *storedUpgrades) stage() (*os.File, error) {
	if err := os.MkdirAll(u.dir, 0o700); err != nil {
		return nil, err
	}
	return os.CreateTemp(u.dir, incomingPattern)
}

func (u *storedUpgrades) install(file, version, sum string) (bool, error) {
	// Before anything is put to use: does it run here, and can it take over?
	if err := checkReexecProgram(file, sum); err != nil {
		return false, err
	}
	installedSum, err := fileSha256(u.installed)
	if err != nil {
		return false, fmt.Errorf("reading the installed program: %w", err)
	}
	name := storedProgramPrefix + version + "-" + sum[:12]
	program := filepath.Join(u.dir, name)
	if err := os.Rename(file, program); err != nil {
		return false, err
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	replaced, noReplaced := os.ReadFile(u.recordPath())
	rec := upgradeRecord{
		InstalledSha256: installedSum,
		storedProgram:   storedProgram{Program: name, Sha256: sum, Version: version},
		UnsettledStarts: 1,
	}
	keep := []string{name, filepath.Base(u.running)}
	if before, ok := u.read(); ok && before.InstalledSha256 == installedSum {
		// The one to go back to is the last that worked.
		rec.Previous = &before.storedProgram
		if before.UnsettledStarts > 0 {
			rec.Previous = before.Previous
		}
		if rec.Previous != nil {
			keep = append(keep, rec.Previous.Program)
		}
	}
	if err := u.write(rec); err != nil {
		return false, err
	}
	if err := u.reexec(program, sum); err != nil {
		if noReplaced == nil {
			_ = writeFileAtomic(u.recordPath(), replaced)
		} else {
			_ = os.Remove(u.recordPath())
		}
		return false, err
	}
	removeMatching(u.dir, storedProgramPrefix+"*", keep...)
	return false, nil
}

// read returns the record, if there is one that names a program in dir.
func (u *storedUpgrades) read() (rec upgradeRecord, ok bool) {
	data, err := os.ReadFile(u.recordPath())
	if err != nil || json.Unmarshal(data, &rec) != nil {
		return upgradeRecord{}, false
	}
	return rec, rec.valid() && (rec.Previous == nil || rec.Previous.valid())
}

func (p storedProgram) valid() bool {
	return p.Program != "" && filepath.Base(p.Program) == p.Program
}

func (u *storedUpgrades) write(rec upgradeRecord) error {
	data, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return writeFileAtomic(u.recordPath(), data)
}

func writeFileAtomic(path string, data []byte) error {
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// current is the program to run: the stored upgrade while it applies to the
// installed program and is intact, else the installed one.
func (u *storedUpgrades) current() string {
	if _, err := os.Stat(u.recordPath()); err != nil {
		return u.installed
	}
	rec, ok := u.read()
	program, problem := filepath.Join(u.dir, rec.Program), ""
	if !ok {
		problem = "its record is unreadable"
	} else {
		if sum, err := fileSha256(u.installed); err != nil || sum != rec.InstalledSha256 {
			problem = "another program was installed since"
		} else if sum, err := fileSha256(program); err != nil || sum != rec.Sha256 {
			problem = "its program is missing or damaged"
		}
	}
	if problem != "" {
		log.Printf("running the installed program, not the stored upgrade: %s", problem)
		_ = os.Remove(u.recordPath())
		return u.installed
	}
	return program
}

// announce sets what a stored program needs to know when it is exec'd next,
// and returns how to take it back if the exec fails.
func (u *storedUpgrades) announce(program string) (undo func()) {
	if program == u.installed {
		return func() {}
	}
	_ = os.Setenv(installedProgramEnv, u.installed)
	return func() { _ = os.Unsetenv(installedProgramEnv) }
}

// upgradesAreStored: whether this executor keeps upgrades itself. Where the
// operator disabled commands a stored program must not run either, or a server
// that can write files could plant one.
func upgradesAreStored(cfg *config.Config) bool {
	return session.HandoffSupported && !cfg.DisableShell && !cfg.TokenStdin && cfg.Slot < 0 && !servesLocalNarraFork(cfg)
}

// servesLocalNarraFork: the executor of the NarraFork on this machine, which
// starts and upgrades it itself.
func servesLocalNarraFork(cfg *config.Config) bool {
	_, unix := cfg.ListenUnixPath()
	return unix || cfg.ListenFile != ""
}

// runStoredUpgrade replaces this freshly started, installed program with the
// stored upgrade, if there is one. It returns only when this program is to run.
func (u *storedUpgrades) runStoredUpgrade() {
	u.giveUpFailing()
	program := u.current()
	if program == u.running {
		return
	}
	if rec, ok := u.read(); ok && rec.UnsettledStarts > 0 {
		rec.UnsettledStarts++
		if err := u.write(rec); err != nil {
			log.Printf("WARNING: cannot count this start of the stored upgrade: %v", err)
		}
	}
	undo := u.announce(program)
	err := execProgram(program, os.Args[1:])
	undo()
	log.Printf("ERROR: cannot run the stored upgrade %s: %v; running the installed program", program, err)
}

// giveUpFailing goes back to what a stored upgrade replaced once that upgrade
// has stopped maxUnsettledStarts times without settling.
func (u *storedUpgrades) giveUpFailing() {
	rec, ok := u.read()
	if !ok || rec.UnsettledStarts < maxUnsettledStarts {
		return
	}
	back, err := "the installed program", error(nil)
	if rec.Previous != nil {
		back = "version " + rec.Previous.Version
		err = u.write(upgradeRecord{InstalledSha256: rec.InstalledSha256, storedProgram: *rec.Previous})
	} else {
		err = os.Remove(u.recordPath())
	}
	if err != nil {
		log.Printf("ERROR: cannot give up the failing upgrade to version %s: %v", rec.Version, err)
		return
	}
	log.Printf("ERROR: version %s stopped %d times within %s of starting; going back to %s", rec.Version, rec.UnsettledStarts, settleAfter, back)
	_ = os.Remove(filepath.Join(u.dir, rec.Program))
}

// settle records that the running program works, if it is the stored upgrade.
func (u *storedUpgrades) settle() {
	u.mu.Lock()
	defer u.mu.Unlock()
	rec, ok := u.read()
	if !ok || rec.UnsettledStarts == 0 || filepath.Join(u.dir, rec.Program) != u.running {
		return
	}
	rec.UnsettledStarts, rec.Previous = 0, nil
	if err := u.write(rec); err != nil {
		log.Printf("WARNING: cannot record that version %s works: %v", rec.Version, err)
	}
}
