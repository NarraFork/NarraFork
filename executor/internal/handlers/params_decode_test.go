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

func TestGitParamsKeepStrictChecksAndLenientReads(t *testing.T) {
	root, h := newGitFixture(t)
	commitTestWrite(t, root, "a.txt", "one\n")
	call := func(operation string, extra map[string]any) (any, error) {
		params := map[string]any{"cwd": root, "expectedRoot": root, "operation": operation}
		for key, value := range extra {
			params[key] = value
		}
		return h.GitWorkspace(context.Background(), params)
	}

	// A non-string identity entry counts as missing.
	identity := gitTestIdentity()
	identity["GIT_COMMITTER_EMAIL"] = float64(7)
	if _, err := call("commit", map[string]any{"identity": identity, "message": "m"}); err == nil ||
		!strings.Contains(err.Error(), "Git identity is required (GIT_COMMITTER_EMAIL)") {
		t.Fatalf("non-string identity entry: %v", err)
	}
	// files stays strict: a non-string entry is an error, not skipped.
	if _, err := call("stage", map[string]any{"files": []any{"a.txt", float64(1)}}); err == nil ||
		!strings.Contains(err.Error(), "invalid relative Git file path") {
		t.Fatalf("non-string file entry: %v", err)
	}
	if _, err := call("stage", map[string]any{"files": []any{"a.txt"}}); err != nil {
		t.Fatal(err)
	}
	if _, err := call("commit", map[string]any{"identity": gitTestIdentity(), "message": "first"}); err != nil {
		t.Fatal(err)
	}
	// Wrongly typed pagination and budgets fall back to their defaults; a
	// fractional limit is truncated.
	if _, err := call("log", map[string]any{"limit": "many", "skip": "none", "timeoutMs": "x", "maxBytes": true}); err != nil {
		t.Fatal(err)
	}
	if _, err := call("log", map[string]any{"limit": 0.5}); err == nil ||
		!strings.Contains(err.Error(), "invalid Git history pagination") {
		t.Fatalf("fractional limit below one: %v", err)
	}
	if _, err := call("stashDrop", map[string]any{"index": "first"}); err == nil ||
		!strings.Contains(err.Error(), "invalid stash index") {
		t.Fatalf("non-number stash index: %v", err)
	}

	// git.diff skips non-string args instead of failing.
	commitTestWrite(t, root, "a.txt", "two\n")
	got, err := h.GitDiff(map[string]any{"cwd": root, "args": []any{float64(3), "--stat"}, "maxBytes": "big"})
	if err != nil {
		t.Fatal(err)
	}
	if out := got.(map[string]any)["stdout"].(string); !strings.Contains(out, "a.txt") || !strings.Contains(out, "changed") {
		t.Fatalf("diff --stat: %q", out)
	}
}

func TestTransferParamsKeepOldDefaultsAndLenientReads(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := NewWithOptions(NewPathGuard([]string{root}), 64*1024*1024, false)
	transfers := NewTransfersWithContext(context.Background(), h, nopSender{})
	defer transfers.Close()
	ctx := context.Background()

	// A non-number chunkSize falls back to 1 MiB; a contentIdentity with a
	// non-string field is kept as an invalid identity, not an error.
	_, err = transfers.Begin(ctx, map[string]any{
		"transferId": "up", "direction": "upload", "remotePath": filepath.Join(root, "up.bin"),
		"chunkSize": "big", "totalChunks": float64(1), "fileSize": float64(4), "verify": "none",
		"contentIdentity": map[string]any{"algorithm": float64(5), "digest": "x"},
	})
	if err != nil {
		t.Fatal(err)
	}
	sess := transfers.get("up")
	if sess == nil || sess.chunkSize != 1024*1024 || sess.totalChunks != 1 || sess.contentIdentity.valid() ||
		sess.contentIdentity.Digest != "x" {
		t.Fatalf("upload session: %+v", sess)
	}
	if _, err := transfers.Abort(map[string]any{"transferId": "up", "preservePartial": "yes"}); err != nil {
		t.Fatal(err)
	}

	src := filepath.Join(root, "down.bin")
	if err := os.WriteFile(src, []byte("12345678"), 0o644); err != nil {
		t.Fatal(err)
	}
	// Non-number completed chunks are skipped, fractions truncated, and indices
	// outside 0..totalChunks-1 dropped.
	_, err = transfers.Begin(ctx, map[string]any{
		"transferId": "down", "direction": "download", "remotePath": src,
		"chunkSize": float64(4), "totalChunks": float64(2), "fileSize": float64(8), "verify": "none",
		"completedChunks": []any{"a", 1.9, float64(-1), float64(5), float64(0)},
	})
	if err != nil {
		t.Fatal(err)
	}
	sess = transfers.get("down")
	if sess == nil || len(sess.received) != 2 || !sess.received[0] || !sess.received[1] {
		t.Fatalf("download session: %+v", sess)
	}
}
