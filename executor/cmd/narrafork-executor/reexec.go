package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/session"
)

// reexecReplyDelay lets the executor.reexec reply reach NarraFork before the
// exec closes the connection.
const reexecReplyDelay = 200 * time.Millisecond

// newReexec implements executor.reexec: check the new program, freeze and
// describe the sessions (written to statePath), reply, then exec in place. If
// the exec fails the sessions resume under the current program. announce (may
// be nil) prepares the environment for that program, see storedUpgrades.
func newReexec(sessions *session.Manager, statePath string, announce func(program string) (undo func())) handlers.ReexecFunc {
	var mu sync.Mutex
	return func(program, sum string) error {
		mu.Lock()
		defer mu.Unlock()
		if err := checkReexecProgram(program, sum); err != nil {
			return err
		}
		state, err := sessions.PrepareHandoff()
		if err != nil {
			return err
		}
		if err := session.WriteHandoff(statePath, state); err != nil {
			sessions.AbortHandoff()
			return fmt.Errorf("recording the handoff: %w", err)
		}
		go func() {
			time.Sleep(reexecReplyDelay)
			log.Printf("replacing the executor program with %s (%d running sessions handed over)", program, len(state.Sessions))
			undo := func() {}
			if announce != nil {
				undo = announce(program)
			}
			err := session.ExecWithHandoff(program, os.Args[1:], statePath, state)
			undo()
			log.Printf("ERROR: %v; continuing with the current program", err)
			_ = os.Remove(statePath)
			sessions.AbortHandoff()
		}()
		return nil
	}
}

// checkReexecProgram accepts only an executable file with the expected
// digest whose program can take over this version's handoff.
func checkReexecProgram(program, sum string) error {
	if !filepath.IsAbs(program) {
		return fmt.Errorf("program must be an absolute path")
	}
	info, err := os.Stat(program)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%s is not an executable file", program)
	}
	f, err := os.Open(program)
	if err != nil {
		return err
	}
	hash := sha256.New()
	_, err = io.Copy(hash, f)
	_ = f.Close()
	if err != nil {
		return err
	}
	if got := hex.EncodeToString(hash.Sum(nil)); !strings.EqualFold(got, sum) {
		return fmt.Errorf("%s does not match the expected digest", program)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, program, "--handoff-version").Output()
	if err != nil {
		return fmt.Errorf("%s cannot take over running sessions: %w", program, err)
	}
	if strings.TrimSpace(string(out)) != strconv.Itoa(session.HandoffVersion) {
		return fmt.Errorf("%s takes over handoff version %q, not %d", program, strings.TrimSpace(string(out)), session.HandoffVersion)
	}
	return nil
}
