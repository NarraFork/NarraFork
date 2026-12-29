//go:build !windows && !darwin

package handlers

import "path/filepath"

func canonicalGuardPath(path string) (string, error) {
	return filepath.EvalSymlinks(path)
}

// lexicalPathIsCanonical reports whether a path's lexical spelling is enough for a
// guard rule check, without resolving links first.
func lexicalPathIsCanonical(string) bool { return true }
