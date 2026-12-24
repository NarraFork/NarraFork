//go:build windows

package handlers

import (
	"slices"
	"testing"

	"golang.org/x/sys/windows"
)

func TestTaskkillCommandRunsWithoutConsole(t *testing.T) {
	cmd := taskkillCommand(12345)
	if !slices.Equal(cmd.Args, []string{"taskkill", "/T", "/F", "/PID", "12345"}) {
		t.Fatalf("unexpected process tree cleanup command: %q", cmd.Args)
	}
	attr := cmd.SysProcAttr
	if attr == nil || attr.CreationFlags&windows.CREATE_NO_WINDOW == 0 || !attr.HideWindow {
		t.Fatalf("taskkill must not open a console in a detached executor: %+v", attr)
	}
}
