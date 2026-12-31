//go:build !(linux || darwin)

package main

import (
	"context"

	"github.com/narrafork/executor/internal/handlers"
)

// watchUpgradeSignal: there is no SIGUSR2 here, and no exec to upgrade with.
func watchUpgradeSignal(context.Context, func() string, handlers.ReexecFunc, string) {}
