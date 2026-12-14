//go:build !windows

package main

import (
	"errors"
	"os"
)

// startDetached is used on Windows only: elsewhere NarraFork starts the
// executor in its own session (setsid) itself.
func startDetached(string, []string, *os.File) (detachResult, error) {
	return detachResult{}, errors.New("detach is only used on Windows")
}
