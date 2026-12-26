package handlers

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func readTextFixture(t *testing.T, content []byte, extra map[string]any) (map[string]any, error) {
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
	value, err := h.FsReadTextContext(t.Context(), params)
	if err != nil {
		return nil, err
	}
	return value.(map[string]any), nil
}

func TestFsReadTextReturnsRequestedLines(t *testing.T) {
	result, err := readTextFixture(t, []byte("a\nb\nc\n"), map[string]any{"offsetLine": float64(2), "limit": float64(2)})
	if err != nil {
		t.Fatal(err)
	}
	if lines := result["lines"]; !reflect.DeepEqual(lines, []string{"b", "c"}) {
		t.Fatalf("lines = %#v", lines)
	}
	if result["totalLines"] != int64(4) {
		t.Fatalf("totalLines = %#v", result["totalLines"])
	}
	if result["encodingUnsupported"] == true || result["truncated"] != false {
		t.Fatalf("encodingUnsupported/truncated = %#v/%#v", result["encodingUnsupported"], result["truncated"])
	}
}

func TestFsReadTextDefaultsToWholeFile(t *testing.T) {
	result, err := readTextFixture(t, []byte("a\nb"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if lines := result["lines"]; !reflect.DeepEqual(lines, []string{"a", "b"}) {
		t.Fatalf("lines = %#v", lines)
	}
	if result["totalLines"] != int64(2) {
		t.Fatalf("totalLines = %#v", result["totalLines"])
	}
}

func TestFsReadTextStripsBOMAndKeepsCRLF(t *testing.T) {
	result, err := readTextFixture(t, []byte("\xEF\xBB\xBFa\r\nb"), map[string]any{"limit": float64(1)})
	if err != nil {
		t.Fatal(err)
	}
	if lines := result["lines"]; !reflect.DeepEqual(lines, []string{"a\r"}) {
		t.Fatalf("lines = %#v", lines)
	}
	if result["totalLines"] != int64(2) {
		t.Fatalf("totalLines = %#v", result["totalLines"])
	}
}

func TestFsReadTextReportsTruncatedScan(t *testing.T) {
	result, err := readTextFixture(t, []byte("aaaa\nbbbb"), map[string]any{"maxBytes": float64(5)})
	if err != nil {
		t.Fatal(err)
	}
	if result["truncated"] != true {
		t.Fatalf("truncated = %#v", result["truncated"])
	}
	if lines := result["lines"]; !reflect.DeepEqual(lines, []string{"aaaa", ""}) {
		t.Fatalf("lines = %#v", lines)
	}
}

func TestFsReadTextReportsUnsupportedEncoding(t *testing.T) {
	result, err := readTextFixture(t, []byte{'a', 0xff, 'b'}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if result["encodingUnsupported"] != true {
		t.Fatalf("encodingUnsupported = %#v", result["encodingUnsupported"])
	}
	if lines := result["lines"]; !reflect.DeepEqual(lines, []string{}) {
		t.Fatalf("lines = %#v", lines)
	}
}

func TestFsReadTextReportsUnsupportedEncodingWhenMaxBytesSplitsARune(t *testing.T) {
	result, err := readTextFixture(t, []byte("ééé"), map[string]any{"maxBytes": 3})
	if err != nil {
		t.Fatal(err)
	}
	if result["encodingUnsupported"] != true {
		t.Fatalf("encodingUnsupported = %#v", result["encodingUnsupported"])
	}
}

func TestFsReadTextReturnsEmptyRangePastEnd(t *testing.T) {
	result, err := readTextFixture(t, []byte("a\nb"), map[string]any{"offsetLine": float64(9)})
	if err != nil {
		t.Fatal(err)
	}
	if lines := result["lines"]; !reflect.DeepEqual(lines, []string{}) {
		t.Fatalf("lines = %#v", lines)
	}
	if result["totalLines"] != int64(2) {
		t.Fatalf("totalLines = %#v", result["totalLines"])
	}
}

func TestFsReadTextRejectsInvalidLineParams(t *testing.T) {
	for _, extra := range []map[string]any{
		{"offsetLine": 0},
		{"offsetLine": "2"},
		{"limit": 0},
		{"limit": 1.5},
	} {
		if _, err := readTextFixture(t, []byte("a"), extra); err == nil {
			t.Fatalf("params %#v accepted", extra)
		}
	}
}

func TestFsReadTextVerifiesExpectedResolvedPath(t *testing.T) {
	root := canonicalFixturePath(t, t.TempDir())
	path := filepath.Join(root, "notes.txt")
	if err := os.WriteFile(path, []byte("a"), 0600); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(root, "other.txt")
	h := New(NewPathGuard([]string{root}), 1<<20)
	if _, err := h.FsReadTextContext(t.Context(), map[string]any{
		"path":                 path,
		"expectedResolvedPath": other,
	}); err == nil {
		t.Fatal("mismatched expectedResolvedPath accepted")
	}
}
