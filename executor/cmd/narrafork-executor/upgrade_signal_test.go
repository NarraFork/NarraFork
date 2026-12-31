//go:build linux || darwin

package main

import (
	"context"
	"errors"
	"syscall"
	"testing"
	"time"
)

// SIGUSR2 execs the program installed at the executor's own path, named by
// that file's digest as executor.reexec names it.
func TestUpgradeSignalReexecsTheProgramAtTheExecutorsOwnPath(t *testing.T) {
	program, sum := writeProgram(t, "#!/bin/sh\necho 1\n", 0o755)
	type call struct{ program, sum string }
	calls := make(chan call, 2)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watchUpgradeSignal(ctx, func() string { return program }, func(program, sum string) error {
		calls <- call{program, sum}
		return nil
	}, "")

	if err := syscall.Kill(syscall.Getpid(), syscall.SIGUSR2); err != nil {
		t.Fatal(err)
	}
	select {
	case got := <-calls:
		if got.program != program || got.sum != sum {
			t.Fatalf("reexec(%q, %q), want (%q, %q)", got.program, got.sum, program, sum)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("SIGUSR2 did not upgrade")
	}
}

// Where sessions cannot be handed over, or the program cannot be read, the
// signal is reported and the executor keeps running: SIGUSR2's default action
// would have ended it and every session with it.
func TestUpgradeSignalWithoutAnUpgradeKeepsTheExecutorRunning(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	watchUpgradeSignal(ctx, func() string { return "/nonexistent/narrafork-executor" }, nil, "test")
	if err := syscall.Kill(syscall.Getpid(), syscall.SIGUSR2); err != nil {
		t.Fatal(err)
	}

	called := make(chan struct{}, 1)
	upgradeInPlace("/nonexistent/narrafork-executor", func(string, string) error {
		called <- struct{}{}
		return errors.New("unreachable")
	}, "")
	select {
	case <-called:
		t.Fatal("reexec ran for a program that could not be read")
	default:
	}
	upgradeInPlace("", func(string, string) error {
		called <- struct{}{}
		return nil
	}, "")
	select {
	case <-called:
		t.Fatal("reexec ran without a program path")
	default:
	}
	// Still here: give a misdelivered default action time to have ended the test.
	time.Sleep(100 * time.Millisecond)
}
