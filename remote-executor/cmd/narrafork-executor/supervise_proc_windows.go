//go:build windows

package main

import (
	"os/exec"
	"sync"
	"syscall"

	"golang.org/x/sys/windows"
)

type windowsWorker struct {
	pid     int
	created int64
	done    chan struct{}
	mu      sync.Mutex
	// handle is closed (and zeroed) once the process has exited.
	handle windows.Handle
}

func (w *windowsWorker) Pid() int              { return w.pid }
func (w *windowsWorker) Created() int64        { return w.created }
func (w *windowsWorker) Done() <-chan struct{} { return w.done }

// Kill ends the executor; its sessions end with it (each runs in a Job that is
// closed with the executor's handles).
func (w *windowsWorker) Kill() {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.handle != 0 {
		_ = windows.TerminateProcess(w.handle, 1)
	}
}

// exited releases the process handle and reports the exit.
func (w *windowsWorker) exited() {
	w.mu.Lock()
	if w.handle != 0 {
		_ = windows.CloseHandle(w.handle)
		w.handle = 0
	}
	w.mu.Unlock()
	close(w.done)
}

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
		w.exited()
	}()
	return w, nil
}

// adoptWorker follows a process a previous supervisor started, recognised by
// its creation time (pids are reused).
func adoptWorker(pid int, created int64) (workerProc, bool) {
	handle, ok := openRunning(pid, created)
	if !ok {
		return nil, false
	}
	w := &windowsWorker{pid: pid, created: created, handle: handle, done: make(chan struct{})}
	go func() {
		_, _ = windows.WaitForSingleObject(handle, windows.INFINITE)
		w.exited()
	}()
	return w, true
}

// openRunning opens the recorded process if it still runs.
func openRunning(pid int, created int64) (windows.Handle, bool) {
	if pid <= 0 || created == 0 {
		return 0, false
	}
	handle, err := windows.OpenProcess(workerAccess, false, uint32(pid))
	if err != nil {
		return 0, false
	}
	var code uint32
	if creationTime(handle) != created || windows.GetExitCodeProcess(handle, &code) != nil || code != 259 /* STILL_ACTIVE */ {
		_ = windows.CloseHandle(handle)
		return 0, false
	}
	return handle, true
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
	handle, ok := openRunning(pid, created)
	if ok {
		_ = windows.CloseHandle(handle)
	}
	return ok
}

// selfCreated is this process's creation time as adoptWorker compares it.
func selfCreated() int64 { return creationTime(windows.CurrentProcess()) }
