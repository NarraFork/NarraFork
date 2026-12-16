package handlers

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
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

func TestFsParamsKeepStrictChecksAndLenientReads(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := NewWithOptions(NewPathGuard([]string{root}), 1024*1024, false)
	ctx := context.Background()
	target := filepath.Join(root, "a.txt")
	hello := base64.StdEncoding.EncodeToString([]byte("hello"))
	conditional := func(extra map[string]any) (any, error) {
		params := map[string]any{"path": target, "expectedResolvedPath": target, "dataB64": hello}
		for k, v := range extra {
			if v == "delete" {
				delete(params, k)
				continue
			}
			params[k] = v
		}
		return h.FsWriteConditional(ctx, params)
	}

	if _, err := conditional(nil); err == nil || !strings.Contains(err.Error(), "expectedDataB64 required") {
		t.Fatalf("absent expectedDataB64: %v", err)
	}
	if _, err := conditional(map[string]any{"expectedDataB64": float64(5)}); err == nil ||
		!strings.Contains(err.Error(), "invalid or oversized expectedDataB64") {
		t.Fatalf("non-string expectedDataB64: %v", err)
	}
	if _, err := conditional(map[string]any{"expectedDataB64": nil, "dataB64": "delete"}); err == nil ||
		!strings.Contains(err.Error(), "invalid or oversized dataB64") {
		t.Fatalf("absent dataB64: %v", err)
	}
	// A null expectedDataB64 means the file must not exist yet.
	got, err := conditional(map[string]any{"expectedDataB64": nil, "timeoutMs": "soon"})
	if err != nil {
		t.Fatal(err)
	}
	if result := got.(map[string]any); result["applied"] != true {
		t.Fatalf("null expectedDataB64 on a missing file: %v", result)
	}
	got, err = conditional(map[string]any{"expectedDataB64": nil})
	if err != nil {
		t.Fatal(err)
	}
	if result := got.(map[string]any); result["applied"] != false || result["conflict"] != true {
		t.Fatalf("null expectedDataB64 on an existing file: %v", result)
	}

	// A wrongly typed timeout still falls back to the default; a fractional offset
	// is still refused.
	if _, err := h.FsReadContext(ctx, map[string]any{"path": target, "timeoutMs": "x"}); err != nil {
		t.Fatal(err)
	}
	if _, err := h.FsReadContext(ctx, map[string]any{"path": target, "offset": 1.5}); err == nil ||
		!strings.Contains(err.Error(), "invalid read offset") {
		t.Fatalf("fractional offset: %v", err)
	}
	// fs.write without dataB64 still writes an empty file, as it always has.
	empty := filepath.Join(root, "empty.txt")
	if _, err := h.FsWriteContext(ctx, map[string]any{"path": empty}); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(empty); err != nil || info.Size() != 0 {
		t.Fatalf("empty write: %v %v", info, err)
	}
	if _, err := h.FsWriteContext(ctx, map[string]any{"path": empty, "exclusive": "yes"}); err == nil {
		t.Fatal("a non-boolean exclusive flag must still be refused")
	}
	if !BoundParentCreationSupported() {
		return
	}
	fresh := filepath.Join(root, "fresh.txt")
	exclusive := map[string]any{"path": fresh, "expectedResolvedPath": fresh, "exclusive": true}
	if _, err := h.FsWriteContext(ctx, exclusive); err == nil ||
		!strings.Contains(err.Error(), "invalid or oversized exclusive content") {
		t.Fatalf("exclusive write without dataB64: %v", err)
	}
	exclusive["dataB64"], exclusive["timeoutMs"] = hello, 1.5
	if _, err := h.FsWriteContext(ctx, exclusive); err == nil ||
		!strings.Contains(err.Error(), "invalid exclusive create timeout") {
		t.Fatalf("fractional exclusive timeout: %v", err)
	}
	if _, err := os.Stat(fresh); !os.IsNotExist(err) {
		t.Fatalf("refused exclusive writes must not create the file: %v", err)
	}
}
