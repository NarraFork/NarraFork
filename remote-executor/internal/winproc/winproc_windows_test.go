//go:build windows

package winproc

import (
	"io"
	"strings"
	"testing"
	"unsafe"
)

// blockStrings decodes an environment block back into its entries.
func blockStrings(p *uint16) []string {
	var out []string
	var entry []uint16
	for i := 0; ; i++ {
		c := *(*uint16)(unsafe.Add(unsafe.Pointer(p), i*2))
		if c != 0 {
			entry = append(entry, c)
			continue
		}
		if len(entry) == 0 {
			return out
		}
		runes := make([]rune, len(entry))
		for j, u := range entry {
			runes[j] = rune(u)
		}
		out = append(out, string(runes))
		entry = entry[:0]
	}
}

func TestWindowsEnvironmentBlockDedupesNamesCaseInsensitively(t *testing.T) {
	block, err := environmentBlock([]string{"Path=a", "FOO=1", "PATH=b", "=C:=C:\\work", "foo=2"})
	if err != nil {
		t.Fatal(err)
	}
	got := strings.Join(blockStrings(block), "|")
	for _, want := range []string{"PATH=b", "foo=2", "=C:=C:\\work"} {
		if !strings.Contains(got, want) {
			t.Fatalf("block %q lacks %q", got, want)
		}
	}
	for _, gone := range []string{"Path=a", "FOO=1"} {
		if strings.Contains(got, gone) {
			t.Fatalf("block %q keeps the overridden %q", got, gone)
		}
	}
	// Programs fail without SYSTEMROOT; it is kept even when the caller left it out.
	if !strings.Contains(strings.ToUpper(got), "SYSTEMROOT=") {
		t.Fatalf("block %q lacks SYSTEMROOT", got)
	}
}

func TestWindowsEnvironmentBlockRejectsNUL(t *testing.T) {
	if _, err := environmentBlock([]string{"A=b\x00c"}); err == nil {
		t.Fatal("a NUL inside a variable must be refused")
	}
}

func TestWindowsCloseEndsAReadBlockedOnAHeldPipe(t *testing.T) {
	p, err := Start(Options{Args: []string{"powershell.exe", "-NoProfile", "-Command", "Start-Sleep 300"}})
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = p.Kill()
		p.Wait()
	}()
	read := make(chan error, 1)
	go func() {
		_, err := p.Read(make([]byte, 16))
		read <- err
	}()
	_ = p.Close()
	if err := <-read; err != io.EOF {
		t.Fatalf("read after close = %v", err)
	}
}

func TestWindowsKillAfterExitStopsNothing(t *testing.T) {
	p, err := Start(Options{Args: []string{"cmd.exe", "/d", "/c", "exit 5"}})
	if err != nil {
		t.Fatal(err)
	}
	if code := p.Wait(); code != 5 {
		t.Fatalf("exit code = %d", code)
	}
	if err := p.Kill(); err != nil || p.Terminated() {
		t.Fatalf("kill after exit: %v, terminated %v", err, p.Terminated())
	}
	_ = p.Close()
}
