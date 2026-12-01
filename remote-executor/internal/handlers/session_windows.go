//go:build windows

package handlers

import (
	"encoding/json"
	"fmt"
	"time"

	"github.com/narrafork/remote-executor/internal/session"
)

// Durable sessions need ConPTY, which this executor does not implement yet; the
// session manager is not installed on Windows, so this is never reached there.
func startPtyProcess(_ []string, _ string, _ []string, _, _ uint16) (session.Process, error) {
	return nil, fmt.Errorf("interactive PTY is not supported on this executor platform (windows)")
}

func startExecProcess(_ []string, _ string, _ []string, _ time.Duration) (session.Process, error) {
	return nil, fmt.Errorf("durable exec sessions are not supported on this executor platform (windows)")
}

// SessionAdopter is never used on Windows: there is no in-place exec there.
func SessionAdopter() session.Adopter { return windowsAdopter{} }

type windowsAdopter struct{}

func (windowsAdopter) Adopt(string, json.RawMessage) (session.Process, error) {
	return nil, fmt.Errorf("sessions cannot be handed over on windows")
}

func (windowsAdopter) Discard(json.RawMessage) {}

func (windowsAdopter) Abandon(string, json.RawMessage) {}
