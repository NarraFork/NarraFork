//go:build linux || darwin

package session

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
)

// HandoffEnv names the file in which a previous image left its HandoffState.
const HandoffEnv = "NARRAFORK_EXECUTOR_HANDOFF"

// HandoffSupported: this platform can exec in place with sessions handed over.
const HandoffSupported = true

// WriteHandoff stores state durably at path (0600) for the new image.
func WriteHandoff(path string, state *HandoffState) error {
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	tmp := path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(data)
	serr := f.Sync()
	cerr := f.Close()
	if err := errors.Join(werr, serr, cerr); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	syncDir(filepath.Dir(path))
	return nil
}

// ExecWithHandoff replaces this process's program with program (same pid),
// keeping the handed sessions' descriptors open and telling the new image
// where state was written. It returns only if the exec failed, after putting
// the descriptors back as they were; the caller then calls AbortHandoff.
func ExecWithHandoff(program string, args []string, statePath string, state *HandoffState) error {
	fds := state.FDs()
	for _, fd := range fds {
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_SETFD, 0); err != nil {
			restoreCloseOnExec(fds)
			return fmt.Errorf("keeping descriptor %d open: %w", fd, err)
		}
	}
	env := make([]string, 0, len(os.Environ())+1)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, HandoffEnv+"=") {
			env = append(env, kv)
		}
	}
	env = append(env, HandoffEnv+"="+statePath)
	err := syscall.Exec(program, append([]string{program}, args...), env)
	restoreCloseOnExec(fds)
	return fmt.Errorf("exec %s: %w", program, err)
}

func restoreCloseOnExec(fds []int) {
	for _, fd := range fds {
		syscall.CloseOnExec(fd)
	}
}

// TakeHandoff reads the state a previous image left for this one, if any, and
// forgets it (the variable and the file), so a later restart does not adopt
// again. A state of an unknown version is an error: its descriptors cannot be
// interpreted.
func TakeHandoff() (*HandoffState, error) {
	path := os.Getenv(HandoffEnv)
	if path == "" {
		return nil, nil
	}
	_ = os.Unsetenv(HandoffEnv)
	data, err := os.ReadFile(path)
	_ = os.Remove(path)
	if err != nil {
		return nil, fmt.Errorf("reading the handoff: %w", err)
	}
	var state HandoffState
	if err := json.Unmarshal(data, &state); err != nil {
		return nil, fmt.Errorf("reading the handoff: %w", err)
	}
	if state.Version != HandoffVersion {
		return nil, fmt.Errorf("unsupported handoff version %d", state.Version)
	}
	return &state, nil
}
