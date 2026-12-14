//go:build windows

package main

import (
	"errors"
	"os"
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// startDetached starts program without a console, in a process group of its
// own, outside the caller's job object when that job allows it, with its
// output going to log and its input from NUL.
func startDetached(program string, args []string, log *os.File) (detachResult, error) {
	start := func(flags uint32) (*exec.Cmd, error) {
		cmd := exec.Command(program, args...)
		cmd.Stdout = log
		cmd.Stderr = log
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: flags, HideWindow: true}
		return cmd, cmd.Start()
	}
	base := uint32(windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP)
	breakaway := true
	cmd, err := start(base | windows.CREATE_BREAKAWAY_FROM_JOB)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		// The job does not allow breakaway: start inside it rather than not at all.
		breakaway = false
		cmd, err = start(base)
	}
	if err != nil {
		return detachResult{}, err
	}
	result := detachResult{PID: cmd.Process.Pid, Breakaway: breakaway}
	_ = cmd.Process.Release()
	return result, nil
}
