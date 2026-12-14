package main

import (
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
)

// detachResult is what `detach` prints on stdout once the executor started.
type detachResult struct {
	PID int `json:"pid"`
	// Breakaway: the executor left the launcher's job object. False when that
	// job does not allow it; the executor then ends when that job is closed.
	Breakaway bool `json:"breakaway"`
}

/*
runDetach implements `narrafork-executor detach --log <file> -- <executor args>`:
it starts this program with the given arguments as a process of its own and
returns at once, printing detachResult. The local NarraFork on Windows starts
its executor this way, so the executor outlives the NarraFork that started it:
it has no console and its own process group, leaves the launcher's job object
when that job allows it, and writes its output to the log.
*/
func runDetach(args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("detach", flag.ContinueOnError)
	logPath := fs.String("log", "", "Append the executor's output to this file")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *logPath == "" {
		return errors.New("detach: --log is required")
	}
	program, err := os.Executable()
	if err != nil {
		return fmt.Errorf("detach: %w", err)
	}
	logFile, err := os.OpenFile(*logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return fmt.Errorf("detach: %w", err)
	}
	defer logFile.Close()
	result, err := startDetached(program, fs.Args(), logFile)
	if err != nil {
		return fmt.Errorf("detach: %w", err)
	}
	return json.NewEncoder(stdout).Encode(result)
}
