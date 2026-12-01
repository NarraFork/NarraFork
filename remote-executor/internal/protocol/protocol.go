// Package protocol holds the executor's RPC types and constants. The *_gen.go
// files are generated from shared/executor-protocol (the single definition both
// NarraFork and the executor use) by scripts/generate-executor-protocol.ts;
// edit the schemas there and regenerate rather than changing them here.
package protocol

import (
	"encoding/json"
	"fmt"
)

// Decode converts request params (decoded JSON) into a generated params type.
// Unknown fields are ignored so a newer NarraFork can add optional ones.
func Decode(params map[string]any, out any) error {
	raw, err := json.Marshal(params)
	if err != nil {
		return fmt.Errorf("invalid params: %w", err)
	}
	if err := json.Unmarshal(raw, out); err != nil {
		return fmt.Errorf("invalid params: %w", err)
	}
	return nil
}
