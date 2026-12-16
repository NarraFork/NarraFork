package handlers

import (
	"testing"
)

// These pin the param reads that moved from the stringParam/intParam helpers to
// generated types: absent or wrongly typed values still get the old defaults.

func TestGrepParamsKeepOldDefaultsAndLenientReads(t *testing.T) {
	root := t.TempDir()
	h := NewWithOptions(NewPathGuard([]string{root}), 64*1024*1024, false)
	gp, err := h.decodeGrepParams(map[string]any{
		"pattern":      "x",
		"cwd":          root,
		"outputMode":   "content",
		"contextLines": float64(2.7),
		"afterContext": "3",
		"rawBytes":     "yes",
	})
	if err != nil {
		t.Fatal(err)
	}
	if gp.maxBytes != 10*1024*1024 || gp.timeoutMs != 30000 {
		t.Fatalf("defaults: maxBytes=%d timeoutMs=%d", gp.maxBytes, gp.timeoutMs)
	}
	if gp.contextLines == nil || *gp.contextLines != 2 || gp.afterContext != nil || gp.beforeContext != nil || gp.rawBytes {
		t.Fatalf("got %+v", gp)
	}

	gp, err = h.decodeGrepParams(map[string]any{
		"pattern": "x", "cwd": root, "maxBytes": float64(99 * 1024 * 1024), "timeoutMs": float64(0),
	})
	if err != nil {
		t.Fatal(err)
	}
	// A sent 0 stays 0 (not the default), and maxBytes is still capped by the RPC budget.
	if gp.timeoutMs != 0 || gp.maxBytes != 64*1024*1024 {
		t.Fatalf("got maxBytes=%d timeoutMs=%d", gp.maxBytes, gp.timeoutMs)
	}

	if _, err := h.decodeGrepParams(map[string]any{"pattern": "x", "cwd": 5}); err == nil {
		t.Fatal("a non-string cwd must still count as missing")
	}
}

func TestPtySizeDefaults(t *testing.T) {
	cols, rows := ptySize(0, 0, map[string]bool{})
	if cols != 80 || rows != 24 {
		t.Fatalf("got %dx%d", cols, rows)
	}
	cols, rows = ptySize(120, 0, map[string]bool{"cols": true, "rows": true})
	if cols != 120 || rows != 0 {
		t.Fatalf("got %dx%d", cols, rows)
	}
}

func TestGlobKeepsOldLimitDefaults(t *testing.T) {
	root := t.TempDir()
	h := NewWithOptions(NewPathGuard([]string{root}), 1024*1024, false)
	// Wrongly typed limits fall back to the defaults instead of failing as non-positive.
	if _, err := h.Glob(map[string]any{
		"pattern": "*", "cwd": root, "maxResults": "many", "timeoutMs": nil, "maxBytes": true,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Glob(map[string]any{"pattern": "*", "cwd": root, "maxResults": float64(0)}); err == nil {
		t.Fatal("a sent 0 limit must still be rejected")
	}
}
