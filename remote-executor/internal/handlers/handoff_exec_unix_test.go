//go:build linux || darwin

package handlers

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/narrafork/remote-executor/internal/session"
)

/*
The real thing: a process hands its sessions over and execs into a program
(here the test binary itself), which adopts them under the same pid. The parent
test only reads what the two images reported.
*/
func TestHandoffAcrossARealExec(t *testing.T) {
	root := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestHandoffHelperProcess$", "-test.v")
	cmd.Env = append(os.Environ(), "NF_HANDOFF_STAGE=before", "NF_HANDOFF_ROOT="+root)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("helper failed: %v\n%s", err, out)
	}
	report := map[string]string{}
	scanner := bufio.NewScanner(strings.NewReader(string(out)))
	for scanner.Scan() {
		if key, value, ok := strings.Cut(scanner.Text(), "="); ok && strings.HasPrefix(key, "HANDOFF-") {
			report[key] = value
		}
	}
	if report["HANDOFF-PID-BEFORE"] == "" || report["HANDOFF-PID-BEFORE"] != report["HANDOFF-PID-AFTER"] {
		t.Fatalf("the exec must keep the pid: %v\n%s", report, out)
	}
	if report["HANDOFF-TERM"] != "ok" || report["HANDOFF-CMD"] != "ok" {
		t.Fatalf("sessions after the exec: %v\n%s", report, out)
	}
}

func TestHandoffHelperProcess(t *testing.T) {
	stage := os.Getenv("NF_HANDOFF_STAGE")
	if stage == "" {
		t.Skip("run by TestHandoffAcrossARealExec")
	}
	root := os.Getenv("NF_HANDOFF_ROOT")
	dir := filepath.Join(root, "state")
	statePath := filepath.Join(root, "handoff.json")
	switch stage {
	case "before":
		m := newStoredManager(t, dir)
		openSession(t, m, root, "term", "pty", `i=1; while [ $i -le 300 ]; do echo line$i; i=$((i+1)); sleep 0.002; done; exit 7`, 0)
		openSession(t, m, root, "cmd", "exec", `i=1; while [ $i -le 300 ]; do echo out$i; i=$((i+1)); sleep 0.002; done; exit 3`, time.Minute)
		time.Sleep(100 * time.Millisecond)
		state, err := m.PrepareHandoff()
		if err != nil {
			t.Fatal(err)
		}
		if err := session.WriteHandoff(statePath, state); err != nil {
			t.Fatal(err)
		}
		fmt.Printf("HANDOFF-PID-BEFORE=%d\n", os.Getpid())
		_ = os.Setenv("NF_HANDOFF_STAGE", "after")
		err = session.ExecWithHandoff(os.Args[0], os.Args[1:], statePath, state)
		t.Fatalf("exec: %v", err)
	case "after":
		fmt.Printf("HANDOFF-PID-AFTER=%d\n", os.Getpid())
		state, err := session.TakeHandoff()
		if err != nil || state == nil {
			t.Fatalf("handoff: %v %v", state, err)
		}
		st, err := session.NewDiskStore(dir)
		if err != nil {
			t.Fatal(err)
		}
		m := session.NewManager(session.DefaultLimits())
		if err := m.UseStoreAdopting(st, state, SessionAdopter()); err != nil {
			t.Fatal(err)
		}
		defer m.Shutdown()
		report := func(name, text string, result session.AttachResult, want string, code int) {
			if text == want && result.ExitCode == code && !result.Lost {
				fmt.Printf("HANDOFF-%s=ok\n", name)
				return
			}
			fmt.Printf("HANDOFF-%s=bad exit %+v output %q\n", name, result, text)
		}
		text, result := attachUntilEnd(t, m, "term")
		report("TERM", text, result, numbered("line", 300, "\r\n"), 7)
		text, result = attachUntilEnd(t, m, "cmd")
		report("CMD", text, result, numbered("out", 300, "\n"), 3)
	}
}
