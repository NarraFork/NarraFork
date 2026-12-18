package protocol

import (
	"encoding/json"
	"testing"
)

func TestNullableRoundTripKeepsAbsentNullAndValue(t *testing.T) {
	for _, tc := range []struct {
		wire string
		want Nullable[int64]
	}{
		{`{"type":"directory","size":0,"mtimeMs":0,"isSymlink":false}`, Nullable[int64]{}},
		{`{"type":"directory","size":0,"mtimeMs":0,"isSymlink":false,"mode":null}`, Null[int64]()},
		{`{"type":"file","size":0,"mtimeMs":0,"isSymlink":false,"mode":420}`, Some[int64](420)},
	} {
		var stat FsStatResult
		if err := json.Unmarshal([]byte(tc.wire), &stat); err != nil {
			t.Fatal(err)
		}
		if stat.Mode.Present != tc.want.Present || stat.Mode.IsNull() != tc.want.IsNull() ||
			(tc.want.Value != nil && (stat.Mode.Value == nil || *stat.Mode.Value != *tc.want.Value)) {
			t.Fatalf("%s: mode = %+v", tc.wire, stat.Mode)
		}
		raw, err := json.Marshal(stat)
		if err != nil {
			t.Fatal(err)
		}
		var back, want map[string]any
		if err := json.Unmarshal(raw, &back); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte(tc.wire), &want); err != nil {
			t.Fatal(err)
		}
		mode, present := back["mode"]
		wantMode, wantPresent := want["mode"]
		if present != wantPresent || mode != wantMode {
			t.Fatalf("%s re-encoded as %s", tc.wire, raw)
		}
	}
}

func TestRequiredNullableEncodesAbsentAsNull(t *testing.T) {
	raw, err := json.Marshal(PTYOpenResult{})
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != `{"exitCode":null}` {
		t.Fatalf("got %s", raw)
	}
}

func TestDecodeParamsKeepsTheOldLenientReads(t *testing.T) {
	var p FsReadParams
	if _, err := DecodeParams(map[string]any{
		"path":      "/a",
		"maxBytes":  float64(10.9),
		"timeoutMs": "soon",
		"offset":    nil,
		"extra":     true,
	}, &p); err != nil {
		t.Fatal(err)
	}
	if p.Path != "/a" || p.MaxBytes == nil || *p.MaxBytes != 10 || p.TimeoutMs != nil || p.Offset != nil {
		t.Fatalf("got %+v", p)
	}

	var w FsConditionalWriteParams
	if _, err := DecodeParams(map[string]any{"path": 7, "dataB64": "", "expectedDataB64": nil}, &w); err != nil {
		t.Fatal(err)
	}
	if w.Path != "" || !w.ExpectedDataB64.IsNull() {
		t.Fatalf("got %+v", w)
	}
	if _, err := DecodeParams(map[string]any{"expectedDataB64": 3}, &w); err != nil {
		t.Fatal(err)
	}
	if w.ExpectedDataB64.Present {
		t.Fatalf("a wrong type counts as absent, got %+v", w.ExpectedDataB64)
	}
	if _, err := DecodeParams(map[string]any{"expectedDataB64": "YQ=="}, &w); err != nil {
		t.Fatal(err)
	}
	if w.ExpectedDataB64.Value == nil || *w.ExpectedDataB64.Value != "YQ==" {
		t.Fatalf("got %+v", w.ExpectedDataB64)
	}
}

func TestDecodeParamsSkipsBadElementsAndRejectsNonStructs(t *testing.T) {
	var p PTYOpenParams
	if _, err := DecodeParams(map[string]any{"cmd": []any{"a", 1, "b", nil}}, &p); err != nil {
		t.Fatal(err)
	}
	if len(p.Cmd) != 2 || p.Cmd[0] != "a" || p.Cmd[1] != "b" {
		t.Fatalf("cmd = %v", p.Cmd)
	}
	var notStruct string
	if _, err := DecodeParams(map[string]any{}, &notStruct); err == nil {
		t.Fatal("want an error for a non-struct target")
	}
}

func TestDecodeParamsReportsWhatItStored(t *testing.T) {
	var p GrepParams
	assigned, err := DecodeParams(map[string]any{"pattern": "x", "maxBytes": "big", "timeoutMs": float64(5)}, &p)
	if err != nil {
		t.Fatal(err)
	}
	if !assigned["pattern"] || assigned["maxBytes"] || !assigned["timeoutMs"] || assigned["cwd"] {
		t.Fatalf("assigned = %v", assigned)
	}
}
