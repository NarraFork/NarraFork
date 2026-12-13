//go:build linux || darwin

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/narrafork/remote-executor/internal/handlers"
)

/*
watchUpgradeSignal upgrades this executor in place on SIGUSR2: it execs the
program now installed at its own path (program, recorded at startup), handing
running sessions over exactly as executor.reexec does, so the pid and the
sessions survive.

This is how the installer upgrades an executor on another machine: it replaces
the file, signals the service's main process, and restarts only if the pid does
not end up running the new file. Only someone allowed to signal this process —
its own account or root — can trigger it; nothing new is reachable over the
wire.

The exec happens even when the file did not change, so a re-run installer's
new config and device key apply without ending sessions. Where sessions cannot
be handed over (reexec is nil) the signal is logged and otherwise ignored,
rather than terminating the executor as SIGUSR2 does by default.
*/
func watchUpgradeSignal(ctx context.Context, program string, reexec handlers.ReexecFunc, unavailable string) {
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGUSR2)
	go func() {
		defer signal.Stop(signals)
		for {
			select {
			case <-ctx.Done():
				return
			case <-signals:
				upgradeInPlace(program, reexec, unavailable)
			}
		}
	}()
}

func upgradeInPlace(program string, reexec handlers.ReexecFunc, unavailable string) {
	if reexec == nil {
		log.Printf("SIGUSR2: cannot upgrade in place (%s); restart the executor to run a new program", unavailable)
		return
	}
	if program == "" {
		log.Printf("SIGUSR2: cannot upgrade in place (the executor's own path is unknown); restart it instead")
		return
	}
	sum, err := fileSHA256(program)
	if err == nil {
		err = reexec(program, sum)
	}
	if err != nil {
		log.Printf("SIGUSR2: not upgrading in place: %v", err)
	}
}

func fileSHA256(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}
