package main

import (
	"encoding/json"
	"fmt"
	"log"
	"os"
	"path/filepath"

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
*/
type storedUpgrades struct {
	dir string
	// installed is the program the service starts.
	installed string
	// running is the program of this process: the installed or a stored one.
	running string
	reexec  handlers.ReexecFunc
}

type upgradeRecord struct {
	// InstalledSha256 is the installed program this upgrade was applied to.
	InstalledSha256 string `json:"installedSha256"`
	Program         string `json:"program"`
	Sha256          string `json:"sha256"`
	Version         string `json:"version"`
}

const (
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
	previous, noPrevious := os.ReadFile(u.recordPath())
	if err := u.write(upgradeRecord{InstalledSha256: installedSum, Program: name, Sha256: sum, Version: version}); err != nil {
		return false, err
	}
	if err := u.reexec(program, sum); err != nil {
		if noPrevious == nil {
			_ = writeFileAtomic(u.recordPath(), previous)
		} else {
			_ = os.Remove(u.recordPath())
		}
		return false, err
	}
	removeMatching(u.dir, storedProgramPrefix+"*", name, filepath.Base(u.running))
	return false, nil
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
	data, err := os.ReadFile(u.recordPath())
	if err != nil {
		return u.installed
	}
	var rec upgradeRecord
	program, problem := "", "its record is unreadable"
	if json.Unmarshal(data, &rec) == nil && rec.Program != "" && filepath.Base(rec.Program) == rec.Program {
		program = filepath.Join(u.dir, rec.Program)
		problem = ""
	}
	if problem == "" {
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
	program := u.current()
	if program == u.running {
		return
	}
	undo := u.announce(program)
	err := execProgram(program, os.Args[1:])
	undo()
	log.Printf("ERROR: cannot run the stored upgrade %s: %v; running the installed program", program, err)
}
