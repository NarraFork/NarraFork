//go:build linux || darwin

package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeProgram(t *testing.T, body string, mode os.FileMode) (string, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "executor")
	if err := os.WriteFile(path, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(body))
	return path, hex.EncodeToString(sum[:])
}

// executor.reexec execs only into the program NarraFork named, byte for byte,
// and only if that program can take over this version's handoff.
func TestReexecChecksTheProgramBeforeFreezingAnything(t *testing.T) {
	good, goodSum := writeProgram(t, "#!/bin/sh\necho 1\n", 0o755)
	if err := checkReexecProgram(good, strings.ToUpper(goodSum)); err != nil {
		t.Fatalf("a matching program: %v", err)
	}
	cases := map[string]func() (string, string){
		"relative path": func() (string, string) { return "executor", goodSum },
		"other digest":  func() (string, string) { return good, strings.Repeat("0", 64) },
		"not executable": func() (string, string) {
			return writeProgram(t, "#!/bin/sh\necho 1\n", 0o644)
		},
		"other handoff version": func() (string, string) {
			return writeProgram(t, "#!/bin/sh\necho 2\n", 0o755)
		},
		"no handoff support": func() (string, string) {
			return writeProgram(t, "#!/bin/sh\nexit 2\n", 0o755)
		},
	}
	for name, program := range cases {
		path, sum := program()
		if err := checkReexecProgram(path, sum); err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}
