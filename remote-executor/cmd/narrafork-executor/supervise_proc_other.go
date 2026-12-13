//go:build !windows

package main

import (
	"os"
	"os/exec"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The supervisor is meant for Windows (Unix devices upgrade in place, see
// upgrade_signal_unix.go); it works here too, which is what its tests use.

type unixWorker struct {
	pid     int
	created int64
	done    chan struct{}
}

func (w *unixWorker) Pid() int              { return w.pid }
func (w *unixWorker) Created() int64        { return w.created }
func (w *unixWorker) Done() <-chan struct{} { return w.done }

// Kill asks for a clean shutdown (the executor ends its sessions on SIGTERM),
// then forces it.
func (w *unixWorker) Kill() {
	_ = syscall.Kill(w.pid, syscall.SIGTERM)
	select {
	case <-w.done:
	case <-time.After(5 * time.Second):
		_ = syscall.Kill(w.pid, syscall.SIGKILL)
	}
}

func startWorker(program string, args []string, logPath string) (workerProc, error) {
	cmd := exec.Command(program, args...)
	if logFile := openTrimmedLog(logPath); logFile != nil {
		defer logFile.Close()
		cmd.Stdout, cmd.Stderr = logFile, logFile
	}
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	w := &unixWorker{pid: cmd.Process.Pid, created: processStartTime(cmd.Process.Pid), done: make(chan struct{})}
	go func() {
		_ = cmd.Wait()
		close(w.done)
	}()
	return w, nil
}

// adoptWorker follows a process a previous supervisor started, where its
// start time can be read (Linux); elsewhere it is not followed.
func adoptWorker(pid int, created int64) (workerProc, bool) {
	if created == 0 || processStartTime(pid) != created {
		return nil, false
	}
	w := &unixWorker{pid: pid, created: created, done: make(chan struct{})}
	go func() {
		for processStartTime(pid) == created {
			time.Sleep(time.Second)
		}
		close(w.done)
	}()
	return w, true
}

// processStartTime is the process's start time in clock ticks since boot
// (Linux), 0 when unknown or gone. A zombie counts as gone.
func processStartTime(pid int) int64 {
	data, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0
	}
	// The command name is in parentheses and may contain spaces.
	text := string(data)
	end := strings.LastIndexByte(text, ')')
	if end < 0 {
		return 0
	}
	fields := strings.Fields(text[end+1:])
	// fields[0] is the state (field 3); starttime is field 22.
	if len(fields) < 20 || fields[0] == "Z" {
		return 0
	}
	start, err := strconv.ParseInt(fields[19], 10, 64)
	if err != nil {
		return 0
	}
	return start
}

// workerRuns reports whether the recorded process still runs.
func workerRuns(pid int, created int64) bool {
	return created != 0 && processStartTime(pid) == created
}

// selfCreated is this process's creation time as adoptWorker compares it.
func selfCreated() int64 { return processStartTime(os.Getpid()) }
