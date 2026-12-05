//go:build windows

package main

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

type windowsWorker struct {
	pid     int
	created int64
	handle  windows.Handle
	done    chan struct{}
}

func (w *windowsWorker) Pid() int              { return w.pid }
func (w *windowsWorker) Created() int64        { return w.created }
func (w *windowsWorker) Done() <-chan struct{} { return w.done }

// Kill ends the executor; its sessions end with it (each runs in a Job that is
// closed with the executor's handles).
func (w *windowsWorker) Kill() { _ = windows.TerminateProcess(w.handle, 1) }

const workerAccess = windows.SYNCHRONIZE | windows.PROCESS_QUERY_LIMITED_INFORMATION | windows.PROCESS_TERMINATE

func startWorker(program string, args []string, logPath string) (workerProc, error) {
	cmd := exec.Command(program, args...)
	if logFile := openTrimmedLog(logPath); logFile != nil {
		defer logFile.Close()
		cmd.Stdout, cmd.Stderr = logFile, logFile
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{
		HideWindow:    true,
		CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP,
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	pid := cmd.Process.Pid
	handle, err := windows.OpenProcess(workerAccess, false, uint32(pid))
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	w := &windowsWorker{pid: pid, created: creationTime(handle), handle: handle, done: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(w.done)
	}()
	return w, nil
}

// adoptWorker follows a process a previous supervisor started, recognised by
// its creation time (pids are reused).
func adoptWorker(pid int, created int64) (workerProc, bool) {
	if pid <= 0 || created == 0 {
		return nil, false
	}
	handle, err := windows.OpenProcess(workerAccess, false, uint32(pid))
	if err != nil {
		return nil, false
	}
	var code uint32
	if creationTime(handle) != created || windows.GetExitCodeProcess(handle, &code) != nil || code != 259 /* STILL_ACTIVE */ {
		_ = windows.CloseHandle(handle)
		return nil, false
	}
	w := &windowsWorker{pid: pid, created: created, handle: handle, done: make(chan struct{})}
	go func() {
		_, _ = windows.WaitForSingleObject(handle, windows.INFINITE)
		close(w.done)
	}()
	return w, true
}

func creationTime(handle windows.Handle) int64 {
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		return 0
	}
	return creation.Nanoseconds()
}

// workerRuns reports whether the recorded process still runs.
func workerRuns(pid int, created int64) bool {
	proc, ok := adoptWorker(pid, created)
	if ok {
		_ = windows.CloseHandle(proc.(*windowsWorker).handle)
	}
	return ok
}
