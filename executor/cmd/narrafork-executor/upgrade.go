package main

import (
	"compress/gzip"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"

	"github.com/narrafork/executor/internal/config"
	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/session"
)

/*
Upgrading over the connection (executor.upgrade*): NarraFork sends the next
program in pieces, and this executor checks it and switches to it. How it
switches depends on what runs it:

  - Linux and macOS: the program is kept beside the session records and exec'd
    in place, sessions handed over (stored_upgrade.go).
  - Windows under `supervise`: the program replaces the installed one, and the
    supervisor hands over to it (supervised_upgrade.go).

Anything else reports a blocker, and the device is upgraded by re-running its
install command. So does an executor whose operator disabled commands: a server
that could replace the program could run anything after all.
*/

// maxUpgradeBytes bounds a program, compressed or not (NarraFork publishes
// executors of at most 128 MiB).
const maxUpgradeBytes = 128 << 20

// The protocol's upgrade blockers (EXECUTOR_UPGRADE_BLOCKERS).
const (
	blockerShellDisabled = "shell_disabled"
	blockerNotSupervised = "not_supervised"
	blockerNoHandover    = "no_handover"
	blockerNotWritable   = "not_writable"
)

var (
	upgradeVersionPattern = regexp.MustCompile(`^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$`)
	sha256Pattern         = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// upgradeTarget is where a received program goes and how to switch to it.
type upgradeTarget interface {
	// clean removes what an interrupted upgrade left behind.
	clean()
	// stage creates the file the program is received into, on the volume and
	// under a name from which it can run.
	stage() (*os.File, error)
	// install puts the checked program in file to use. The switch itself
	// follows the reply; file is gone afterwards.
	install(file, version, sum string) (queued bool, err error)
}

// upgradeReceiver implements handlers.Upgrader.
type upgradeReceiver struct {
	// blocker (with detail) rules an upgrade out; otherwise target is set.
	blocker, detail string
	target          upgradeTarget

	mu       sync.Mutex
	incoming *incomingProgram
}

type incomingProgram struct {
	params  protocol.ExecutorUpgradeBeginParams
	file    *os.File
	written int64
}

// newUpgradeReceiver decides how this executor switches programs, or what is in
// the way. reexec is nil, for the reason in noReexec, when sessions cannot be
// handed over.
func newUpgradeReceiver(cfg *config.Config, stored *storedUpgrades, installed string, reexec handlers.ReexecFunc, noReexec string) *upgradeReceiver {
	switch {
	case cfg.DisableShell:
		return &upgradeReceiver{blocker: blockerShellDisabled, detail: "shell execution is disabled"}
	case cfg.Slot >= 0:
		registration, err := registrationDir(cfg)
		configPath := configFlag(os.Args[1:])
		if err != nil || configPath == "" || installed == "" {
			return &upgradeReceiver{blocker: blockerNotSupervised, detail: "the supervisor's files cannot be found"}
		}
		return &upgradeReceiver{target: &supervisedUpgrade{
			program:      installed,
			configDir:    filepath.Dir(configPath),
			registration: registration,
			slot:         cfg.Slot,
		}}
	case !session.HandoffSupported:
		return &upgradeReceiver{blocker: blockerNotSupervised, detail: "the executor does not run under supervise"}
	case cfg.TokenStdin:
		return &upgradeReceiver{blocker: blockerNoHandover, detail: "the device key was given on stdin, which cannot be read again"}
	case reexec == nil:
		return &upgradeReceiver{blocker: blockerNoHandover, detail: noReexec}
	case stored == nil:
		return &upgradeReceiver{blocker: blockerNotWritable, detail: "the executor has no state directory"}
	}
	stored.reexec = reexec
	return &upgradeReceiver{target: stored}
}

func (r *upgradeReceiver) Begin(p protocol.ExecutorUpgradeBeginParams) (protocol.ExecutorUpgradeBeginResult, error) {
	if !upgradeVersionPattern.MatchString(p.Version) {
		return protocol.ExecutorUpgradeBeginResult{}, fmt.Errorf("invalid version %q", p.Version)
	}
	if !sha256Pattern.MatchString(p.Sha256) {
		return protocol.ExecutorUpgradeBeginResult{}, fmt.Errorf("invalid sha256 %q", p.Sha256)
	}
	if p.Size <= 0 || p.Size > maxUpgradeBytes {
		return protocol.ExecutorUpgradeBeginResult{}, fmt.Errorf("invalid program size %d", p.Size)
	}
	if r.blocker != "" {
		return protocol.ExecutorUpgradeBeginResult{Blocker: r.blocker, Detail: r.detail}, nil
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.discard()
	r.target.clean()
	file, err := r.target.stage()
	if err != nil {
		return protocol.ExecutorUpgradeBeginResult{Blocker: blockerNotWritable, Detail: err.Error()}, nil
	}
	r.incoming = &incomingProgram{params: p, file: file}
	return protocol.ExecutorUpgradeBeginResult{Ready: true}, nil
}

func (r *upgradeReceiver) Chunk(sum string, offset int64, data []byte) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	in, err := r.expected(sum)
	if err != nil {
		return err
	}
	if offset != in.written {
		return fmt.Errorf("expected the bytes from offset %d, not %d", in.written, offset)
	}
	if in.written+int64(len(data)) > maxUpgradeBytes {
		r.discard()
		return errors.New("the program is larger than allowed")
	}
	n, err := in.file.Write(data)
	in.written += int64(n)
	if err != nil {
		r.discard()
		return fmt.Errorf("storing the program: %w", err)
	}
	return nil
}

func (r *upgradeReceiver) Commit(sum string, compressed bool) (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	in, err := r.expected(sum)
	if err != nil {
		return false, err
	}
	// Whatever happens, this program is not received a second time.
	r.incoming = nil
	received := in.file.Name()
	defer os.Remove(received)
	program := received
	if compressed {
		if program, err = r.unpack(in.file, in.params.Size); err != nil {
			in.file.Close()
			return false, err
		}
		defer os.Remove(program)
	}
	if err := errors.Join(in.file.Sync(), in.file.Close()); err != nil {
		return false, fmt.Errorf("storing the program: %w", err)
	}
	if err := checkReceivedProgram(program, in.params); err != nil {
		return false, err
	}
	if err := os.Chmod(program, 0o755); err != nil {
		return false, err
	}
	return r.target.install(program, in.params.Version, in.params.Sha256)
}

func (r *upgradeReceiver) expected(sum string) (*incomingProgram, error) {
	if r.incoming == nil || r.incoming.params.Sha256 != sum {
		return nil, errors.New("this program is not being received; start the upgrade again")
	}
	return r.incoming, nil
}

func (r *upgradeReceiver) discard() {
	if r.incoming == nil {
		return
	}
	r.incoming.file.Close()
	_ = os.Remove(r.incoming.file.Name())
	r.incoming = nil
}

func (r *upgradeReceiver) unpack(packed *os.File, size int64) (string, error) {
	if _, err := packed.Seek(0, io.SeekStart); err != nil {
		return "", err
	}
	reader, err := gzip.NewReader(packed)
	if err != nil {
		return "", fmt.Errorf("unpacking the program: %w", err)
	}
	out, err := r.target.stage()
	if err != nil {
		return "", err
	}
	// One byte more than promised shows a program that is too long.
	_, err = io.Copy(out, io.LimitReader(reader, size+1))
	if err := errors.Join(err, out.Sync(), out.Close()); err != nil {
		_ = os.Remove(out.Name())
		return "", fmt.Errorf("unpacking the program: %w", err)
	}
	return out.Name(), nil
}

func checkReceivedProgram(path string, want protocol.ExecutorUpgradeBeginParams) error {
	info, err := os.Stat(path)
	if err != nil {
		return err
	}
	if info.Size() != want.Size {
		return fmt.Errorf("received a program of %d bytes, expected %d", info.Size(), want.Size)
	}
	sum, err := fileSha256(path)
	if err != nil {
		return err
	}
	if sum != want.Sha256 {
		return errors.New("the received program does not match its digest")
	}
	return nil
}

// removeMatching deletes the files in dir whose names match pattern, as far as
// it can (a program still running cannot be deleted on Windows).
func removeMatching(dir, pattern string, keep ...string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if ok, _ := filepath.Match(pattern, name); !ok || entry.IsDir() || slices.Contains(keep, name) {
			continue
		}
		_ = os.Remove(filepath.Join(dir, name))
	}
}
