package main

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/narrafork/executor/internal/config"
	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/session"
)

// fakeTarget records what a receiver hands over to be installed.
type fakeTarget struct {
	dir       string
	installed []byte
	err       error
}

func (f *fakeTarget) clean()                   { removeMatching(f.dir, incomingPattern) }
func (f *fakeTarget) stage() (*os.File, error) { return os.CreateTemp(f.dir, incomingPattern) }
func (f *fakeTarget) install(file, _, _ string) (bool, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return false, err
	}
	f.installed = data
	return false, f.err
}

func digestOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func beginParams(program []byte) protocol.ExecutorUpgradeBeginParams {
	return protocol.ExecutorUpgradeBeginParams{Version: "9.9.9", Sha256: digestOf(program), Size: int64(len(program))}
}

func assertNothingStaged(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 0 {
		t.Fatalf("%d files were left behind, the first is %s", len(entries), entries[0].Name())
	}
}

func TestUpgradeReceiverInstallsExactlyTheProgramThatWasAnnounced(t *testing.T) {
	program := bytes.Repeat([]byte("program "), 4096)
	var packed bytes.Buffer
	w := gzip.NewWriter(&packed)
	_, _ = w.Write(program)
	_ = w.Close()

	for name, tc := range map[string]struct {
		sent []byte
		gzip bool
		ok   bool
	}{
		"as it is":             {program, false, true},
		"compressed":           {packed.Bytes(), true, true},
		"another program":      {bytes.Repeat([]byte("Program "), 4096), false, false},
		"cut short":            {program[:len(program)-1], false, false},
		"compressed, cut":      {packed.Bytes()[:packed.Len()-4], true, false},
		"not compressed after": {program, true, false},
	} {
		t.Run(name, func(t *testing.T) {
			target := &fakeTarget{dir: t.TempDir()}
			r := &upgradeReceiver{target: target}
			params := beginParams(program)
			if got, err := r.Begin(params); err != nil || !got.Ready {
				t.Fatalf("Begin = %+v, %v", got, err)
			}
			half := len(tc.sent) / 2
			if err := r.Chunk(params.Sha256, 0, tc.sent[:half]); err != nil {
				t.Fatal(err)
			}
			if err := r.Chunk(params.Sha256, 0, tc.sent[:half]); err == nil {
				t.Fatal("bytes from the wrong offset were accepted")
			}
			if err := r.Chunk(params.Sha256, int64(half), tc.sent[half:]); err != nil {
				t.Fatal(err)
			}
			_, err := r.Commit(params.Sha256, tc.gzip)
			if tc.ok && (err != nil || !bytes.Equal(target.installed, program)) {
				t.Fatalf("Commit: %v, installed %d bytes", err, len(target.installed))
			}
			if !tc.ok && (err == nil || target.installed != nil) {
				t.Fatalf("a program that was not the announced one was installed (error %v)", err)
			}
			if _, err := r.Commit(params.Sha256, tc.gzip); err == nil {
				t.Fatal("a program was committed twice")
			}
			assertNothingStaged(t, target.dir)
		})
	}
}

func TestUpgradeReceiverStartsOverAndRefusesOtherPrograms(t *testing.T) {
	target := &fakeTarget{dir: t.TempDir()}
	r := &upgradeReceiver{target: target}
	if err := r.Chunk(digestOf(nil), 0, []byte("x")); err == nil {
		t.Fatal("bytes were accepted before an upgrade began")
	}
	first, second := []byte("first"), []byte("second")
	if _, err := r.Begin(beginParams(first)); err != nil {
		t.Fatal(err)
	}
	if err := r.Chunk(digestOf(first), 0, first[:2]); err != nil {
		t.Fatal(err)
	}
	// Another upgrade begins: the first one is gone.
	if _, err := r.Begin(beginParams(second)); err != nil {
		t.Fatal(err)
	}
	if err := r.Chunk(digestOf(first), 2, first[2:]); err == nil {
		t.Fatal("a discarded program still took bytes")
	}
	if err := r.Chunk(digestOf(second), 0, second); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Commit(digestOf(second), false); err != nil {
		t.Fatal(err)
	}
	assertNothingStaged(t, target.dir)

	for name, params := range map[string]protocol.ExecutorUpgradeBeginParams{
		"version": {Version: "../1", Sha256: digestOf(first), Size: 5},
		"digest":  {Version: "1", Sha256: "abc", Size: 5},
		"size":    {Version: "1", Sha256: digestOf(first), Size: maxUpgradeBytes + 1},
	} {
		if _, err := r.Begin(params); err == nil {
			t.Errorf("an invalid %s was accepted", name)
		}
	}
}

// An executor whose operator disabled commands must not take a program: it
// could then be made to run anything.
func TestUpgradeIsRuledOutWithTheReason(t *testing.T) {
	reexec := func(string, string) error { return nil }
	stored := newStoredUpgrades(t.TempDir(), "/installed", "/installed")
	handsOver := blockerNoHandover
	if !session.HandoffSupported {
		handsOver = blockerNotSupervised
	}
	for name, tc := range map[string]struct {
		r    *upgradeReceiver
		want string
	}{
		"shell disabled": {newUpgradeReceiver(&config.Config{Slot: -1, DisableShell: true}, stored, "/installed", reexec, ""), blockerShellDisabled},
		"no handover":    {newUpgradeReceiver(&config.Config{Slot: -1}, stored, "/installed", nil, "why"), handsOver},
		"key on stdin":   {newUpgradeReceiver(&config.Config{Slot: -1, TokenStdin: true}, stored, "/installed", reexec, ""), handsOver},
		"not writable":   {&upgradeReceiver{target: &fakeTarget{dir: filepath.Join(t.TempDir(), "missing")}}, blockerNotWritable},
	} {
		got, err := tc.r.Begin(beginParams([]byte("p")))
		if err != nil || got.Ready || got.Blocker != tc.want || got.Detail == "" {
			t.Errorf("%s: Begin = %+v, %v; want blocker %s with a detail", name, got, err, tc.want)
		}
	}
}

func TestStoredUpgradeAppliesOnlyToTheProgramItUpgraded(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("upgrades are not stored on Windows")
	}
	dir := t.TempDir()
	installed := filepath.Join(dir, "installed")
	write := func(path, body string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	const next = "#!/bin/sh\necho 1\n"
	var ran []string
	setup := func(reexecErr error) *storedUpgrades {
		write(installed, "version one")
		u := newStoredUpgrades(filepath.Join(dir, "registration"), installed, installed)
		u.reexec = func(program, sum string) error {
			ran = append(ran, program)
			return reexecErr
		}
		return u
	}
	apply := func(u *storedUpgrades, version string) error {
		t.Helper()
		staged, err := u.stage()
		if err != nil {
			t.Fatal(err)
		}
		staged.Close()
		write(staged.Name(), next)
		_ = os.Chmod(staged.Name(), 0o755)
		_, err = u.install(staged.Name(), version, digestOf([]byte(next)))
		return err
	}

	u := setup(nil)
	if got := u.current(); got != installed {
		t.Fatalf("without an upgrade it runs %s", got)
	}
	if err := apply(u, "2.0.0"); err != nil {
		t.Fatal(err)
	}
	upgraded := u.current()
	if len(ran) != 1 || ran[0] != upgraded || !strings.Contains(upgraded, "2.0.0") {
		t.Fatalf("switched to %v, a restart would run %s", ran, upgraded)
	}

	if rec, ok := u.read(); !ok || rec.UnsettledStarts != 1 || rec.Previous != nil {
		t.Fatalf("record of the first upgrade: %+v", rec)
	}
	// Upgraded again: goes back to the last program that worked, which stays.
	settled := newStoredUpgrades(filepath.Join(dir, "registration"), installed, upgraded)
	settled.reexec = u.reexec
	settled.settle()
	for _, version := range []string{"2.1.0", "2.2.0"} {
		if err := apply(settled, version); err != nil {
			t.Fatal(err)
		}
		if rec, ok := u.read(); !ok || rec.Previous == nil || rec.Previous.Version != "2.0.0" {
			t.Fatalf("record of %s: %+v", version, rec)
		}
	}
	if _, err := os.Stat(upgraded); err != nil {
		t.Fatalf("the program to go back to is gone: %v", err)
	}
	upgraded = u.current()

	// A later upgrade that cannot take over leaves the earlier one in place.
	u.reexec = func(string, string) error { return errors.New("busy") }
	if err := apply(u, "3.0.0"); err == nil {
		t.Fatal("a refused switch was reported as done")
	}
	if got := u.current(); got != upgraded {
		t.Fatalf("after a refused switch a restart would run %s", got)
	}

	// Damaged on disk: the installed program runs, for good.
	write(upgraded, next+"#")
	if got := u.current(); got != installed {
		t.Fatalf("a damaged program would run: %s", got)
	}
	write(upgraded, next)
	if got := u.current(); got != installed {
		t.Fatal("a forgotten upgrade came back")
	}

	// Another program installed over it, whichever version, wins.
	u = setup(nil)
	if err := apply(u, "2.0.0"); err != nil {
		t.Fatal(err)
	}
	write(installed, "version zero")
	if got := u.current(); got != installed {
		t.Fatalf("the installed program lost to an upgrade of another one: %s", got)
	}
}

// A new program that keeps stopping is given up for the last one that worked.
func TestStoredUpgradeIsGivenUpForTheOneItReplaced(t *testing.T) {
	dir := t.TempDir()
	installed := filepath.Join(dir, "installed")
	if err := os.WriteFile(installed, []byte("installed"), 0o755); err != nil {
		t.Fatal(err)
	}
	registration := filepath.Join(dir, "registration")
	// store records version as applied while running, without switching to it.
	store := func(running, version string, starts int, previous *storedProgram) string {
		t.Helper()
		u := newStoredUpgrades(registration, installed, running)
		if err := os.MkdirAll(u.dir, 0o700); err != nil {
			t.Fatal(err)
		}
		name := storedProgramPrefix + version
		if err := os.WriteFile(filepath.Join(u.dir, name), []byte(version), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := u.write(upgradeRecord{
			InstalledSha256: digestOf([]byte("installed")),
			storedProgram:   storedProgram{Program: name, Sha256: digestOf([]byte(version)), Version: version},
			UnsettledStarts: starts,
			Previous:        previous,
		}); err != nil {
			t.Fatal(err)
		}
		return filepath.Join(u.dir, name)
	}
	service := newStoredUpgrades(registration, installed, installed)

	first := store(installed, "2.0.0", maxUnsettledStarts-1, nil)
	service.giveUpFailing()
	if got := service.current(); got != first {
		t.Fatalf("given up too early for %s", got)
	}
	// Settling is for the program that runs, and ends the count.
	service.settle()
	if rec, _ := service.read(); rec.UnsettledStarts == 0 {
		t.Fatal("the installed program settled an upgrade that does not run")
	}
	newStoredUpgrades(registration, installed, first).settle()
	worked, ok := service.read()
	if !ok || worked.UnsettledStarts != 0 {
		t.Fatalf("record after settling: %+v", worked)
	}

	second := store(first, "3.0.0", maxUnsettledStarts, &worked.storedProgram)
	service.giveUpFailing()
	if got := service.current(); got != first {
		t.Fatalf("went back to %s, want the stored program that worked", got)
	}
	if _, err := os.Stat(second); !os.IsNotExist(err) {
		t.Fatal("the failing program was kept")
	}
	service.giveUpFailing()
	if got := service.current(); got != first {
		t.Fatalf("the program that worked was given up too, for %s", got)
	}

	store(installed, "4.0.0", maxUnsettledStarts, nil)
	service.giveUpFailing()
	if got := service.current(); got != installed {
		t.Fatalf("went back to %s, want the installed program", got)
	}
}

func TestSupervisedUpgradePutsTheProgramWhereTheSupervisorStartsIt(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses shell scripts as programs; TestUpgradeOverTheConnectionUnderSupervise covers Windows")
	}
	install, configDir, registration := t.TempDir(), t.TempDir(), t.TempDir()
	u := &supervisedUpgrade{program: filepath.Join(install, "nf.exe"), configDir: configDir, registration: registration}
	request := filepath.Join(configDir, upgradeRequestName)
	apply := func(body string) (bool, error) {
		t.Helper()
		u.clean()
		staged, err := u.stage()
		if err != nil {
			t.Fatal(err)
		}
		staged.Close()
		if err := os.WriteFile(staged.Name(), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
		_ = os.Chmod(staged.Name(), 0o755)
		return u.install(staged.Name(), "", "")
	}
	installed := func() string {
		data, _ := os.ReadFile(u.program)
		return string(data)
	}
	if err := os.WriteFile(u.program, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}

	if _, err := apply("#!/bin/sh\nexit 2\n"); err == nil || installed() != "old" {
		t.Fatalf("a program without supervise was installed (error %v)", err)
	}
	const next = "#!/bin/sh\necho 1\n"
	queued, err := apply(next)
	if err != nil || queued || installed() != next {
		t.Fatalf("install = %v, %v; the path holds %q", queued, err, installed())
	}
	previous, err := os.ReadFile(request)
	if err != nil {
		t.Fatalf("the supervisor was not asked: %v", err)
	}
	// The program it names can be put back, also when the new one is gone.
	if err := putBackProgram(u.program, string(previous)); err != nil || installed() != "old" {
		t.Fatalf("putting the previous program back: %v; the path holds %q", err, installed())
	}
	for _, other := range []string{string(previous), request, filepath.Join(configDir, filepath.Base(string(previous)))} {
		if err := putBackProgram(u.program, other); err == nil || installed() != "old" {
			t.Fatalf("%s was put in the program's place (error %v)", other, err)
		}
	}
	if _, err := apply(next); err != nil {
		t.Fatal(err)
	}
	if previous, err = os.ReadFile(request); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(u.program)
	if err := putBackProgram(u.program, string(previous)); err != nil || installed() != "old" {
		t.Fatalf("with the new program gone: %v; the path holds %q", err, installed())
	}
	if _, err := apply(next); err != nil {
		t.Fatal(err)
	}
	if err := writeDrainMarker(drainMarker(registration, 1), drainConfirmed); err != nil {
		t.Fatal(err)
	}
	if queued, err := apply(next); err != nil || !queued {
		t.Fatalf("with a predecessor still draining: queued=%v, %v", queued, err)
	}

	// The supervisor cannot be asked: the previous program goes back.
	u.configDir = filepath.Join(configDir, "missing")
	if _, err := apply("#!/bin/sh\necho 1 # newer\n"); err == nil || installed() != next {
		t.Fatalf("a failed upgrade left %q in place (error %v)", installed(), err)
	}
}
