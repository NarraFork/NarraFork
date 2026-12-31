//go:build !windows

package main

import (
	"os"
	"syscall"
)

// execProgram replaces this process's program, keeping its pid; it returns
// only on failure.
func execProgram(program string, args []string) error {
	return syscall.Exec(program, append([]string{program}, args...), os.Environ())
}
