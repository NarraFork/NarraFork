package protocol

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestDecodeKeepsAbsentDistinctFromZero(t *testing.T) {
	var p SessionOpenParams
	if err := Decode(map[string]any{"sessionId": "s", "cwd": "/", "timeoutMs": float64(0)}, &p); err != nil {
		t.Fatal(err)
	}
	if p.TimeoutMs == nil || *p.TimeoutMs != 0 || p.Cols != nil {
		t.Fatalf("timeoutMs=%v cols=%v", p.TimeoutMs, p.Cols)
	}
	// A newer NarraFork may add optional fields.
	if err := Decode(map[string]any{"sessionId": "s", "cwd": "/", "futureField": true}, &p); err != nil {
		t.Fatal(err)
	}
}

func TestDecodeRejectsWrongTypes(t *testing.T) {
	var p SessionAttachParams
	err := Decode(map[string]any{"sessionId": "s", "since": "10"}, &p)
	if err == nil || !strings.Contains(err.Error(), "invalid params") {
		t.Fatalf("err = %v", err)
	}
}

func TestSessionInfoWireShape(t *testing.T) {
	code := 0
	raw, err := json.Marshal(SessionInfo{SessionID: "s", Kind: "pty", State: "exited", ExitCode: &code, StartedAt: "t", EndSeq: 3})
	if err != nil {
		t.Fatal(err)
	}
	// exitCode 0 is sent; unset optional fields are not.
	want := `{"sessionId":"s","kind":"pty","state":"exited","exitCode":0,"startedAt":"t","firstSeq":0,"endSeq":3}`
	if string(raw) != want {
		t.Fatalf("got %s\nwant %s", raw, want)
	}
}
