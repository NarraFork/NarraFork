package handlers

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"io"
	"math/rand"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"testing/iotest"

	"github.com/narrafork/executor/internal/protocol"
)

func scanAll(t *testing.T, r io.Reader, want lineScan) lineRange {
	t.Helper()
	got, err := scanLineRange(r, want, func() error { return nil })
	if err != nil {
		t.Fatal(err)
	}
	return got
}

// Whatever the content and however it arrives in chunks, a range is what splitting the
// whole file on newlines gives, cut at maxBytes.
func TestScanLineRangeMatchesSplittingTheWholeFile(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	alphabet := []byte{'a', '\n', '\r', 0, 0xff, 0xe4, 0xbd, 0xa0, '\n'}
	for range 20000 {
		content := make([]byte, rng.Intn(60))
		for i := range content {
			content[i] = alphabet[rng.Intn(len(alphabet))]
		}
		want := lineScan{
			startLine:    int64(rng.Intn(25) + 1),
			maxLines:     int64(rng.Intn(12) + 1),
			maxBytes:     int64(rng.Intn(70) + 1),
			maxLineBytes: int64(rng.Intn(8) + 1),
		}
		var r io.Reader = bytes.NewReader(content)
		switch rng.Intn(3) {
		case 0:
			r = iotest.OneByteReader(r)
		case 1:
			r = iotest.DataErrReader(r)
		}
		got := scanAll(t, r, want)

		all := bytes.Split(content, []byte{'\n'})
		from := min(want.startLine-1, int64(len(all)))
		lines := all[from:min(from+want.maxLines, int64(len(all)))]
		expected := lineRange{total: int64(len(all))}
		var cut []protocol.FsCutLine
		for i, line := range lines {
			if i > 0 {
				expected.data = append(expected.data, '\n')
			}
			expected.data = append(expected.data, line[:min(int64(len(line)), want.maxLineBytes)]...)
			if int64(len(line)) > want.maxLineBytes {
				cut = append(cut, protocol.FsCutLine{Line: from + int64(i) + 1, Bytes: int64(len(line))})
			}
		}
		if expected.truncated = int64(len(expected.data)) > want.maxBytes; expected.truncated {
			expected.data = expected.data[:want.maxBytes]
		}
		if len(lines) > 0 {
			expected.count = int64(bytes.Count(expected.data, []byte{'\n'})) + 1
		}
		for _, c := range cut {
			// The line the byte limit stopped in is reported as truncated, not as cut,
			// unless all of it that would be kept was.
			last := from + expected.count
			if c.Line < last || !expected.truncated || slices.Contains(got.cut, c) {
				expected.cut = append(expected.cut, c)
			}
		}
		if !bytes.Equal(got.data, expected.data) || got.count != expected.count || got.truncated != expected.truncated ||
			got.total != expected.total || !slices.Equal(got.cut, expected.cut) {
			t.Fatalf("%q %+v:\n got %+v\nwant %+v", content, want, got, expected)
		}
	}
}

func TestScanLineRangeStopsEarlyOnlyWhenMoreFollows(t *testing.T) {
	row := strings.Repeat("x", 1023) + "\n"
	rows := lineCountMaxBytes/1024 + 100
	content := strings.Repeat(row, rows)
	head := scanAll(t, strings.NewReader(content), lineScan{1, 2, 1 << 20, 1 << 20})
	if head.total != 0 || head.count != 2 || head.truncated {
		t.Fatalf("head = %d lines, total %d, truncated %v", head.count, head.total, head.truncated)
	}
	tail := scanAll(t, strings.NewReader(content), lineScan{int64(rows), 5, 1 << 20, 1 << 20})
	if tail.total != int64(rows)+1 || tail.count != 2 || string(tail.data) != row {
		t.Fatalf("tail = %d lines, total %d", tail.count, tail.total)
	}
	past := scanAll(t, strings.NewReader(content), lineScan{int64(rows) + 2, 5, 1 << 20, 1 << 20})
	if past.total != int64(rows)+1 || past.count != 0 || len(past.data) != 0 {
		t.Fatalf("past = %+v", past)
	}
}

func readLinesFixture(t *testing.T, content []byte, extra map[string]any) (map[string]any, string, error) {
	t.Helper()
	root := canonicalFixturePath(t, t.TempDir())
	path := filepath.Join(root, "notes.txt")
	if err := os.WriteFile(path, content, 0600); err != nil {
		t.Fatal(err)
	}
	h := New(NewPathGuard([]string{root}), 1<<20)
	params := map[string]any{"path": path}
	for key, value := range extra {
		params[key] = value
	}
	value, err := h.FsReadLines(t.Context(), params)
	if err != nil {
		return nil, path, err
	}
	return value.(map[string]any), path, nil
}

func TestFsReadLinesReturnsUndecodedLines(t *testing.T) {
	result, path, err := readLinesFixture(t, []byte("\xEF\xBB\xBFa\r\nb\xff\nc\n"),
		map[string]any{"startLine": float64(1), "maxLines": float64(2)})
	if err != nil {
		t.Fatal(err)
	}
	data, _ := base64.StdEncoding.DecodeString(result["dataB64"].(string))
	if string(data) != "\xEF\xBB\xBFa\r\nb\xff" {
		t.Fatalf("data = %q", data)
	}
	for key, want := range map[string]any{
		"lineCount": int64(2), "totalLines": int64(4), "truncated": false, "totalSize": int64(11), "resolvedPath": path,
	} {
		if result[key] != want {
			t.Errorf("%s = %#v, want %#v", key, result[key], want)
		}
	}
}

// The server closes the whole device connection on a frame above 1.4 times the RPC limit.
func TestFsReadLinesFrameStaysProportionalToMaxBytes(t *testing.T) {
	for _, content := range []string{"\x00", "<", "\n", "\xff", strings.Repeat("x", 1025) + "\n"} {
		result, _, err := readLinesFixture(t, []byte(strings.Repeat(content, 2<<20/len(content))),
			map[string]any{"maxLineBytes": float64(minLineLimitBytes)})
		if err != nil {
			t.Fatal(err)
		}
		frame, err := json.Marshal(result)
		if err != nil {
			t.Fatal(err)
		}
		if limit := 14 * (1 << 20) / 10; len(frame) > limit {
			t.Fatalf("%q made a %d byte frame, limit %d", content, len(frame), limit)
		}
	}
}

func TestFsReadLinesRejectsInvalidParams(t *testing.T) {
	for _, extra := range []map[string]any{
		{"startLine": float64(0)}, {"startLine": float64(-1)}, {"startLine": 1.5}, {"startLine": "2"}, {"startLine": 1e300},
		{"maxLines": float64(0)}, {"maxLines": 1.5}, {"maxLineBytes": float64(1023)}, {"timeoutMs": float64(0)},
	} {
		if _, _, err := readLinesFixture(t, []byte("a"), extra); err == nil {
			t.Errorf("params %#v accepted", extra)
		}
	}
}

func TestFsReadLinesVerifiesExpectedResolvedPath(t *testing.T) {
	root := canonicalFixturePath(t, t.TempDir())
	h := New(NewPathGuard([]string{root}), 1<<20)
	for _, name := range []string{"a.txt", "b.txt"} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(name), 0600); err != nil {
			t.Fatal(err)
		}
	}
	params := map[string]any{"path": filepath.Join(root, "a.txt"), "expectedResolvedPath": filepath.Join(root, "a.txt")}
	if _, err := h.FsReadLines(t.Context(), params); err != nil {
		t.Fatal(err)
	}
	params["expectedResolvedPath"] = filepath.Join(root, "b.txt")
	if _, err := h.FsReadLines(t.Context(), params); err == nil {
		t.Fatal("mismatched expectedResolvedPath accepted")
	}
	outside := filepath.Join(canonicalFixturePath(t, t.TempDir()), "secret.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := h.FsReadLines(t.Context(), map[string]any{"path": outside}); err == nil {
		t.Fatal("path outside the guard accepted")
	}
}
