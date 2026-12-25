package codemode

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/narrafork/executor/internal/protocol"
)

var testLimits = protocol.ScriptLimits{
	RunMs: 2_000, MemoryBytes: 64 << 20, MaxCalls: 200, CallBytes: 4096, OutputBytes: 4096, StoreBytes: 4096,
}

type outcome struct {
	calls  []protocol.ScriptCallFrame
	output []string
	stored map[string]string
	done   protocol.ScriptDoneFrame
}

type options struct {
	limits protocol.ScriptLimits
	store  map[string]json.RawMessage
	tools  []string
	// answer returns the frames to send when a call arrives (nil: none yet).
	answer func(call protocol.ScriptCallFrame, all []protocol.ScriptCallFrame) []protocol.ScriptCallResultFrame
}

func ok(id int64, value string) protocol.ScriptCallResultFrame {
	return protocol.ScriptCallResultFrame{Type: protocol.FrameScriptCallResult, ID: id, OK: true, Value: json.RawMessage(value)}
}

func failed(id int64, message string) protocol.ScriptCallResultFrame {
	return protocol.ScriptCallResultFrame{Type: protocol.FrameScriptCallResult, ID: id, Error: message}
}

const childEnv = "NARRAFORK_TEST_CODE_MODE"

// The scripts run in processes of their own, as they do for NarraFork: a runaway one
// ends with its process.
func TestMain(m *testing.M) {
	if os.Getenv(childEnv) == "" {
		os.Exit(m.Run())
	}
	if err := Run(os.Stdin, os.Stdout, os.Exit); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

// runScript plays NarraFork's side of the pipes until the process ends.
func runScript(t *testing.T, source string, o options) outcome {
	t.Helper()
	if o.limits == (protocol.ScriptLimits{}) {
		o.limits = testLimits
	}
	if o.tools == nil {
		o.tools = []string{"Read", "Grep"}
	}
	if o.store == nil {
		o.store = map[string]json.RawMessage{}
	}
	process := exec.Command(os.Args[0])
	process.Env = append(os.Environ(), childEnv+"=1")
	process.Stderr = os.Stderr
	inWrite, err := process.StdinPipe()
	must(t, err)
	outRead, err := process.StdoutPipe()
	must(t, err)
	must(t, process.Start())
	overdue := time.AfterFunc(20*time.Second, func() { _ = process.Process.Kill() })
	defer overdue.Stop()
	send := json.NewEncoder(inWrite)
	if err := send.Encode(protocol.ScriptStartFrame{
		Type: protocol.FrameScriptStart, Source: source, Tools: o.tools, Store: o.store, Limits: o.limits,
	}); err != nil {
		t.Fatal(err)
	}
	result := outcome{stored: map[string]string{}}
	lines := bufio.NewScanner(outRead)
	lines.Buffer(nil, MaxFrameBytes)
	finished := false
	for lines.Scan() {
		if finished {
			t.Fatalf("a frame after done: %s", lines.Text())
		}
		var kind struct{ Type string }
		must(t, json.Unmarshal(lines.Bytes(), &kind))
		switch kind.Type {
		case protocol.FrameScriptCall:
			var call protocol.ScriptCallFrame
			must(t, json.Unmarshal(lines.Bytes(), &call))
			result.calls = append(result.calls, call)
			if o.answer == nil {
				continue
			}
			for _, frame := range o.answer(call, result.calls) {
				must(t, send.Encode(frame))
			}
		case protocol.FrameScriptOutput:
			var output protocol.ScriptOutputFrame
			must(t, json.Unmarshal(lines.Bytes(), &output))
			result.output = append(result.output, output.Text)
		case protocol.FrameScriptStore:
			var store protocol.ScriptStoreFrame
			must(t, json.Unmarshal(lines.Bytes(), &store))
			result.stored[store.Key] = string(store.Value)
		case protocol.FrameScriptDone:
			must(t, json.Unmarshal(lines.Bytes(), &result.done))
			finished = true
		default:
			t.Fatalf("unknown frame %s", lines.Text())
		}
	}
	if err := process.Wait(); err != nil {
		t.Fatalf("the script process: %v", err)
	}
	if !finished {
		t.Fatal("no done frame")
	}
	return result
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func wantOutput(t *testing.T, got outcome, want ...string) {
	t.Helper()
	if got.done.Error != nil {
		t.Fatalf("script failed: %+v", *got.done.Error)
	}
	if strings.Join(got.output, "|") != strings.Join(want, "|") {
		t.Fatalf("output %q, want %q", got.output, want)
	}
}

func wantError(t *testing.T, got outcome, code string, line int64, parts ...string) protocol.ScriptError {
	t.Helper()
	if got.done.Error == nil {
		t.Fatalf("the script did not fail; output %q", got.output)
	}
	e := *got.done.Error
	if e.Code != code {
		t.Fatalf("error code %q, want %q (%s)", e.Code, code, e.Message)
	}
	if line > 0 && (e.Line == nil || *e.Line != line) {
		t.Fatalf("error line %v, want %d (%+v)", e.Line, line, e)
	}
	for _, part := range parts {
		if !strings.Contains(e.Message, part) {
			t.Fatalf("message %q lacks %q", e.Message, part)
		}
	}
	return e
}

func TestOutputAndReturn(t *testing.T) {
	got := runScript(t, "text('a'); text({b:[1]}); console.log('c', 2, undefined); return {d:'é\\u2028<&>'}", options{})
	wantOutput(t, got, "a", `{"b":[1]}`, "c 2 undefined", "{\"d\":\"é\u2028<&>\"}")
}

func TestParallelCallsSettleInAnyOrder(t *testing.T) {
	got := runScript(t, `
		const files = await Promise.all(["x", "y", "z"].map((p) => tools.Read({ path: p })));
		text(files.map((f) => f.body).join(","));`,
		options{answer: func(_ protocol.ScriptCallFrame, all []protocol.ScriptCallFrame) []protocol.ScriptCallResultFrame {
			if len(all) < 3 {
				return nil // all three are open before any is answered
			}
			var frames []protocol.ScriptCallResultFrame
			for i := 2; i >= 0; i-- {
				var input struct{ Path string }
				must(t, json.Unmarshal(all[i].Input, &input))
				frames = append(frames, ok(all[i].ID, fmt.Sprintf(`{"body":"<%s>"}`, input.Path)))
			}
			return frames
		}})
	wantOutput(t, got, "<x>,<y>,<z>")
}

func TestFailedCallIsAnExceptionAndKeepsOutput(t *testing.T) {
	answer := func(call protocol.ScriptCallFrame, _ []protocol.ScriptCallFrame) []protocol.ScriptCallResultFrame {
		return []protocol.ScriptCallResultFrame{failed(call.ID, "no such file")}
	}
	wantOutput(t, runScript(t, `try { await tools.Read({}) } catch (e) { text(e.message) }`, options{answer: answer}),
		"tools.Read: no such file")
	got := runScript(t, "text('before');\nawait tools.Read({});", options{answer: answer})
	e := wantError(t, got, protocol.ScriptErrorThrown, 2, "tools.Read: no such file")
	if strings.Join(got.output, "") != "before" {
		t.Fatalf("lost the output before the failure: %q (%+v)", got.output, e)
	}
}

func TestErrorsNameTheScriptsLine(t *testing.T) {
	wantError(t, runScript(t, "const a = 1;\nconst b = ;\n", options{}), protocol.ScriptErrorSyntax, 2, "SyntaxError")
	wantError(t, runScript(t, "const a = 1;\n\nnull.x;", options{}), protocol.ScriptErrorThrown, 3, "TypeError")
	first := wantError(t, runScript(t, "null.x", options{}), protocol.ScriptErrorThrown, 1, "TypeError")
	if first.Column == nil || *first.Column > 8 {
		t.Fatalf("the first line's column counts the wrapper: %+v", first)
	}
	// Thrown inside the prelude: the position is still the script's.
	unknown := wantError(t, runScript(t, "text(1);\ntools.Nope({});", options{}), protocol.ScriptErrorThrown, 2, "tools.Nope does not exist", "Read, Grep")
	if strings.Contains(unknown.Stack, "<eval>") {
		t.Fatalf("stack shows the engine's names: %s", unknown.Stack)
	}
	wantError(t, runScript(t, "throw 'plain'", options{}), protocol.ScriptErrorThrown, 0, "plain")
}

func TestTimeLimitCountsOnlyRunning(t *testing.T) {
	limits := testLimits
	limits.RunMs = 300
	for name, source := range map[string]string{
		"loop":            "while (true) {}",
		"caught":          "while (true) { try { while (true) {} } catch {} }",
		"async caught":    "const f = async () => { while (true) {} }; while (true) { try { await f() } catch {} }",
		"microtasks":      "while (true) await 0",
		"regexp":          `/^(a+)+$/.test("a".repeat(40) + "b")`,
		"after a call":    "await tools.Read({}); while (true) {}",
		"respawning jobs": "const f = () => Promise.resolve().then(f).catch(f); f(); await tools.Read({}); while (true) {}",
	} {
		t.Run(name, func(t *testing.T) {
			started := time.Now()
			got := runScript(t, source, options{limits: limits, answer: func(call protocol.ScriptCallFrame, _ []protocol.ScriptCallFrame) []protocol.ScriptCallResultFrame {
				return []protocol.ScriptCallResultFrame{ok(call.ID, "1")}
			}})
			wantError(t, got, protocol.ScriptErrorTime, 0, "300 ms")
			if took := time.Since(started); took > 3*time.Second {
				t.Fatalf("stopped only after %v", took)
			}
		})
	}
	got := runScript(t, "text(await tools.Read({}))", options{limits: limits, answer: func(call protocol.ScriptCallFrame, _ []protocol.ScriptCallFrame) []protocol.ScriptCallResultFrame {
		time.Sleep(600 * time.Millisecond) // an approval takes twice the running time
		return []protocol.ScriptCallResultFrame{ok(call.ID, `"approved"`)}
	}})
	wantOutput(t, got, "approved")
}

func TestMemoryLimit(t *testing.T) {
	limits := testLimits
	limits.RunMs = 20_000
	for name, source := range map[string]string{
		"array":  `const a = []; while (true) a.push("x".repeat(1000) + a.length)`,
		"string": `let s = "x"; while (true) s += s + s.length`,
		"buffer": `new ArrayBuffer(1 << 30)`,
	} {
		t.Run(name, func(t *testing.T) {
			got := runScript(t, source, options{limits: limits})
			if got.done.Error == nil {
				t.Fatal("no error")
			}
			if name == "array" {
				wantError(t, got, protocol.ScriptErrorMemory, 0)
			}
		})
	}
}

func TestStalledScript(t *testing.T) {
	wantError(t, runScript(t, "await new Promise(() => {})", options{}), protocol.ScriptErrorStalled, 0)
}

func TestLimitsAreCatchableErrors(t *testing.T) {
	got := runScript(t, `
		const says = async (f) => { try { await f(); return "ran" } catch (e) { return e.message } };
		const all = [
			await says(() => tools.Read({ x: "x".repeat(5000) })),
			await says(() => store("k", "x".repeat(5000))),
			await says(() => store("k", undefined)),
			await says(() => tools.Read(() => 1)),
			await says(() => text("x".repeat(5000))),
		];
		return all.length;`, options{})
	// The output limit is over the whole script, so nothing prints after it.
	wantError(t, got, protocol.ScriptErrorThrown, 0, "printed more than 4096 bytes")
	if len(got.calls) != 0 || len(got.stored) != 0 {
		t.Fatalf("refused work went out: %+v", got)
	}
	limits := testLimits
	limits.MaxCalls = 2
	got = runScript(t, "for (let i = 0; i < 3; i++) await tools.Read({})", options{limits: limits, answer: func(call protocol.ScriptCallFrame, _ []protocol.ScriptCallFrame) []protocol.ScriptCallResultFrame {
		return []protocol.ScriptCallResultFrame{ok(call.ID, "null")}
	}})
	wantError(t, got, protocol.ScriptErrorThrown, 0, "more than 2 tool calls")
}

func TestStoreAndLoad(t *testing.T) {
	got := runScript(t, `
		const seen = load("seen"); seen.push("b"); store("seen", seen);
		text(load("seen")); text(load("none") === undefined);`,
		options{store: map[string]json.RawMessage{"seen": json.RawMessage(`["a"]`)}})
	wantOutput(t, got, `["a","b"]`, "true")
	if got.stored["seen"] != `["a","b"]` {
		t.Fatalf("stored %v", got.stored)
	}
}

func TestExitStopsTheScript(t *testing.T) {
	wantOutput(t, runScript(t, "text('a'); exit(); text('b')", options{}), "a")
	wantOutput(t, runScript(t, "text('a'); try { exit() } catch {} text('b'); while (true) {}", options{}), "a")
}

func TestCallsItDidNotWaitFor(t *testing.T) {
	got := runScript(t, "tools.Read({}); tools.Read({}); text('end')", options{})
	wantOutput(t, got, "end")
	if got.done.OpenCalls != 2 {
		t.Fatalf("open calls %d, want 2", got.done.OpenCalls)
	}
}

// The script must find nothing that reaches outside: the engine's optional std and
// os modules, module loading, and the Go functions themselves.
func TestNothingReachesOutside(t *testing.T) {
	got := runScript(t, `
		const found = ["require", "process", "std", "os", "fetch", "Bun", "Deno", "scriptArgs", "print",
			"output", "call", "finish", "WebAssembly", "Worker"].filter((n) => n in globalThis);
		text(found);
		for (const m of ["os", "std", "fs", "./x.js", "/etc/passwd"])
			try { await import(m); text("loaded " + m) } catch {}
		text(Function("return Object.getOwnPropertyNames(this)")().filter((n) => /host|quick|go/i.test(n)));`, options{})
	wantOutput(t, got, "[]", "[]")
}

func TestClosedInputEndsTheProcess(t *testing.T) {
	process := exec.Command(os.Args[0])
	process.Env = append(os.Environ(), childEnv+"=1")
	in, err := process.StdinPipe()
	must(t, err)
	must(t, process.Start())
	must(t, json.NewEncoder(in).Encode(protocol.ScriptStartFrame{
		Type: protocol.FrameScriptStart, Source: "while (true) {}", Tools: []string{}, Limits: protocol.ScriptLimits{RunMs: 60_000, MemoryBytes: 64 << 20},
	}))
	overdue := time.AfterFunc(10*time.Second, func() { _ = process.Process.Kill() })
	defer overdue.Stop()
	in.Close()
	if err := process.Wait(); err != nil {
		t.Fatalf("still running after its input closed: %v", err)
	}
}

func TestInvalidStartFrame(t *testing.T) {
	for _, input := range []string{"", "{\n", `{"type":"call_result"}` + "\n"} {
		if err := Run(strings.NewReader(input), io.Discard, func(int) {}); err == nil {
			t.Fatalf("accepted %q", input)
		}
	}
}
