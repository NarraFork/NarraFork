//go:build windows

package handlers

import (
	"os/exec"
	"syscall"

	"golang.org/x/sys/windows"
)

// configureProcAttr starts the child without a console window. The local
// executor runs detached (no console of its own), so without this Windows
// allocates a new console for every console child it starts, such as each git
// call, which costs hundreds of milliseconds per process. There are no POSIX
// process groups; tree-kill is best-effort via taskkill in killProcessGroup.
func configureProcAttr(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW, HideWindow: true}
}

// killProcessGroup terminates the child and its descendants via taskkill /T.
func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = taskkillCommand(cmd.Process.Pid).Run()
	_ = cmd.Process.Kill()
}

// The detached executor needs the cleanup helper to be windowless too.
func taskkillCommand(pid int) *exec.Cmd {
	kill := exec.Command("taskkill", "/T", "/F", "/PID", itoa(pid))
	configureProcAttr(kill)
	return kill
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var b [20]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
