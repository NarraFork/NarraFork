package handlers

import (
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

// darwinProcess identifies a process across a later snapshot: a pid with the
// same start time is the same process, not a reused pid.
type darwinProcess struct {
	pid   int
	start unix.Timeval
}

// sessionMembers lists the processes started from the session whose leader is
// sid, other than the leader: everything in its session (when the kernel names
// it) and every descendant. Taken before the leader is signalled, because its
// children are reparented to launchd once it exits. Jobs an interactive shell
// put in their own process groups are included, unlike with a group signal.
func sessionMembers(sid int) []darwinProcess {
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil
	}
	var session uintptr
	children := make(map[int][]int)
	start := make(map[int]unix.Timeval, len(procs))
	for i := range procs {
		p := &procs[i]
		pid := int(p.Proc.P_pid)
		start[pid] = p.Proc.P_starttime
		children[int(p.Eproc.Ppid)] = append(children[int(p.Eproc.Ppid)], pid)
		if pid == sid {
			session = p.Eproc.Sess
		}
	}
	members := make(map[int]bool)
	for queue := []int{sid}; len(queue) > 0; queue = queue[1:] {
		for _, child := range children[queue[0]] {
			if !members[child] {
				members[child] = true
				queue = append(queue, child)
			}
		}
	}
	if session != 0 {
		for i := range procs {
			if procs[i].Eproc.Sess == session {
				members[int(procs[i].Proc.P_pid)] = true
			}
		}
	}
	delete(members, sid)
	out := make([]darwinProcess, 0, len(members))
	for pid := range members {
		out = append(out, darwinProcess{pid: pid, start: start[pid]})
	}
	return out
}

// killMembers sends SIGKILL to the listed processes that still exist as the
// same processes.
func killMembers(members []darwinProcess) {
	if len(members) == 0 {
		return
	}
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return
	}
	alive := make(map[int]unix.Timeval, len(procs))
	for i := range procs {
		alive[int(procs[i].Proc.P_pid)] = procs[i].Proc.P_starttime
	}
	for _, m := range members {
		if start, ok := alive[m.pid]; ok && start == m.start {
			_ = syscall.Kill(m.pid, syscall.SIGKILL)
		}
	}
}

// killPtySession stops everything the terminal started. A hangup first lets an
// interactive shell forward SIGHUP to its jobs (as when a real terminal closes);
// then the shell's group and every process of its session are killed, including
// jobs in other process groups that ignore the hangup.
func killPtySession(sid int) {
	members := sessionMembers(sid)
	_ = syscall.Kill(-sid, syscall.SIGHUP)
	go func() {
		time.Sleep(500 * time.Millisecond)
		_ = syscall.Kill(-sid, syscall.SIGKILL)
		killMembers(members)
	}()
}

// killExecSession stops a command without a terminal and everything it started
// with SIGKILL straight away. There is no interactive shell to forward a hangup,
// and a command that caught SIGHUP could exit 0 and hide that its deadline
// stopped it.
func killExecSession(sid int) {
	members := sessionMembers(sid)
	_ = syscall.Kill(-sid, syscall.SIGKILL)
	killMembers(members)
}
