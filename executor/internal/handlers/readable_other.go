//go:build !windows && !linux && !darwin

package handlers

// Other platforms read output with plain blocking reads, so sessions there
// cannot be paused for a handoff.
func canWaitReadable(int) bool { return false }

func waitReadable(int, int) (bool, error) { panic("unreachable") }
