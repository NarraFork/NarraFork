//go:build !linux && !darwin

package session

import "errors"

// HandoffEnv names the file in which a previous image left its HandoffState.
const HandoffEnv = "NARRAFORK_EXECUTOR_HANDOFF"

// HandoffSupported: this platform cannot exec in place with sessions handed over.
const HandoffSupported = false

var errNoHandoff = errors.New("in-place exec is not supported on this platform")

func WriteHandoff(string, *HandoffState) error { return errNoHandoff }

func ExecWithHandoff(string, []string, string, *HandoffState) error { return errNoHandoff }

// TakeHandoff never finds one here.
func TakeHandoff() (*HandoffState, error) { return nil, nil }
