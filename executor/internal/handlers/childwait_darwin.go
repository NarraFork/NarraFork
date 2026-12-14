package handlers

import (
	"syscall"
	"unsafe"

	"golang.org/x/sys/unix"
)

// waitExited blocks until the child pid has exited, without reaping it.
// waitid(2) is not wrapped for Darwin by x/sys, so it is called directly.
func waitExited(pid int) {
	const pPID = 1     // P_PID in <sys/wait.h>
	var info [128]byte // siginfo_t (104 bytes on Darwin)
	for {
		_, _, errno := syscall.Syscall6(unix.SYS_WAITID, pPID, uintptr(pid),
			uintptr(unsafe.Pointer(&info[0])), unix.WEXITED|unix.WNOWAIT, 0, 0)
		if errno != syscall.EINTR {
			return
		}
	}
}

// WaitExited implements session.ExitWaiter: a handoff can then leave the exit
// to the new image.
func (c *child) WaitExited() { waitExited(c.pid) }
