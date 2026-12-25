// Package codemode runs one JavaScript program that calls tools. It is the whole of
// the `code-mode` process: NarraFork starts one per script and exchanges JSON lines
// with it (shared/executor-protocol/codemode.ts defines the frames).
//
// The script has no file, network or process access: the engine offers none, and the
// only host functions are the ones in register. Every tool call goes back to
// NarraFork, which decides whether and where it runs.
package codemode

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	_ "embed"

	"modernc.org/quickjs"

	"github.com/narrafork/executor/internal/protocol"
)

// MaxFrameBytes bounds one line from NarraFork, which applies its own smaller limits.
const MaxFrameBytes = 32 * 1024 * 1024

// How long an interrupted script has to stop by itself, which tells where it was. An
// async function turns the interrupt into a rejection, so a script can catch it and
// go on; the process then ends with the script still running.
const interruptGrace = 200 * time.Millisecond

const (
	maxImages  = 20
	maxImageID = 128
)

//go:embed prelude.js
var prelude string

// The source is the body of an async function. It starts on the first line, so line
// numbers are the script's own and only the first line's columns are shifted.
const (
	sourcePrefix = "(async () => {"
	sourceSuffix = "\n})"
)

type script struct {
	vm     *quickjs.VM
	limits protocol.ScriptLimits
	exit   func(code int)

	// VM goroutine only.
	stored      map[string]string
	storedBytes int64
	outputBytes int64
	calls       int64
	images      int

	open atomic.Int64 // calls without a result

	clock runClock

	lines int64 // of the source

	mu       sync.Mutex // guards out and finished
	out      *json.Encoder
	finished bool
	writeErr error
}

// Run reads the start frame from in, runs the script and returns once its done frame
// is written. exit ends the process; it is called when in closes first, and when the
// script does not stop at its time limit.
func Run(in io.Reader, out io.Writer, exit func(code int)) error {
	lines := bufio.NewScanner(in)
	lines.Buffer(make([]byte, 64*1024), MaxFrameBytes)
	if !lines.Scan() {
		return fmt.Errorf("no start frame: %w", orEOF(lines.Err()))
	}
	var start protocol.ScriptStartFrame
	if err := json.Unmarshal(lines.Bytes(), &start); err != nil {
		return fmt.Errorf("invalid start frame: %w", err)
	}
	if start.Type != protocol.FrameScriptStart {
		return fmt.Errorf("the first frame is %q, not %q", start.Type, protocol.FrameScriptStart)
	}

	vm, err := quickjs.NewVM()
	if err != nil {
		return fmt.Errorf("cannot start the JavaScript engine: %w", err)
	}
	encoder := json.NewEncoder(out)
	encoder.SetEscapeHTML(false)
	s := &script{vm: vm, limits: start.Limits, exit: exit, stored: map[string]string{}, out: encoder}
	s.clock = runClock{left: time.Duration(start.Limits.RunMs) * time.Millisecond, expired: s.outOfTime}
	s.lines = int64(strings.Count(start.Source, "\n")) + 1
	for key, value := range start.Store {
		s.stored[key] = string(value)
		s.storedBytes += int64(len(key) + len(value))
	}

	results := make(chan protocol.ScriptCallResultFrame, 64)
	go readResults(lines, results, func(err error) {
		if err != nil {
			s.fail(protocol.ScriptError{Code: protocol.ScriptErrorThrown, Message: err.Error()})
			exit(1)
		}
		exit(0)
	})

	if err := s.run(start, results); err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writeErr
}

func orEOF(err error) error {
	if err == nil {
		return io.EOF
	}
	return err
}

// readResults passes on call results until the input ends. The script cannot go on
// without NarraFork, so the end of the input is the end of the process.
func readResults(lines *bufio.Scanner, results chan<- protocol.ScriptCallResultFrame, closed func(error)) {
	for lines.Scan() {
		var frame protocol.ScriptCallResultFrame
		if err := json.Unmarshal(lines.Bytes(), &frame); err != nil {
			closed(fmt.Errorf("invalid frame from NarraFork: %w", err))
			return
		}
		if frame.Type != protocol.FrameScriptCallResult {
			closed(fmt.Errorf("unexpected frame %q from NarraFork", frame.Type))
			return
		}
		results <- frame
	}
	closed(lines.Err())
}

func (s *script) run(start protocol.ScriptStartFrame, results <-chan protocol.ScriptCallResultFrame) error {
	s.vm.SetCanBlock(false)
	control, err := s.prepare(start.Tools, int(s.lines)+1)
	if err != nil {
		return fmt.Errorf("cannot prepare the script environment: %w", err)
	}
	// The engine's own needs above do not count against the script.
	s.vm.SetMemoryLimit(uintptr(start.Limits.MemoryBytes))

	var main quickjs.Value
	s.clock.start()
	main, err = s.vm.EvalValue(sourcePrefix+start.Source+sourceSuffix, quickjs.EvalGlobal)
	s.clock.stop()
	if err != nil {
		s.fail(s.describe(err, protocol.ScriptErrorSyntax))
		return nil
	}
	s.enter(control, "run", main)
	for !s.done() {
		if s.open.Load() == 0 {
			s.fail(protocol.ScriptError{
				Code:    protocol.ScriptErrorStalled,
				Message: "The script awaits a promise that nothing will settle: no tool call is open.",
			})
			break
		}
		result := <-results
		payload := result.Error
		if result.OK {
			payload = string(result.Value)
		}
		s.open.Add(-1)
		s.enter(control, "settle", result.ID, result.OK, payload)
	}
	return nil
}

// enter calls one of the prelude's functions and runs the script until it waits.
func (s *script) enter(control quickjs.Value, name string, args ...any) {
	s.clock.start()
	defer s.clock.stop()
	atom, err := s.vm.NewAtom(name)
	if err == nil {
		var fn, result quickjs.Value
		if fn, err = control.GetPropertyValue(atom); err == nil {
			if result, err = fn.CallValue(control, args...); err == nil {
				result.Free()
			}
			fn.Free()
		}
	}
	for err == nil && !s.done() {
		var ran int
		if ran, err = s.vm.ExecutePendingJobs(); ran == 0 {
			break
		}
	}
	if err == nil && !s.done() && s.clock.hasExpired() {
		err = errors.New("out of time")
	}
	// The prelude reports what the script throws. What arrives here is what it could
	// not: the engine out of memory, or interrupted.
	if err != nil {
		s.fail(s.describe(err, protocol.ScriptErrorThrown))
	}
}

// prepare gives the realm its host functions and globals. The engine names every
// source alike, so the prelude is placed after the script's last line: a stack frame
// from there on is not the script's.
func (s *script) prepare(tools []string, firstLine int) (quickjs.Value, error) {
	var none quickjs.Value
	host, err := s.vm.NewObjectValue()
	if err != nil {
		return none, err
	}
	global := s.vm.GlobalObject()
	defer global.Free()
	for name, fn := range map[string]quickjs.HostFunc{
		"output": s.hostOutput, "image": s.hostImage, "call": s.hostCall, "store": s.hostStore, "load": s.hostLoad, "finish": s.hostFinish,
	} {
		if err := s.vm.RegisterHostFunc(name, fn); err != nil {
			return none, err
		}
		atom, err := s.vm.NewAtom(name)
		if err != nil {
			return none, err
		}
		value, err := s.vm.GetPropertyValue(global, atom)
		if err != nil {
			return none, err
		}
		if err := s.vm.SetPropertyValue(host, atom, value); err != nil {
			return none, err
		}
		if _, err := s.vm.Eval("delete globalThis."+name, quickjs.EvalGlobal); err != nil {
			return none, err
		}
	}
	names, err := json.Marshal(tools)
	if err != nil {
		return none, err
	}
	list, err := s.vm.EvalValue("("+string(names)+")", quickjs.EvalGlobal)
	if err != nil {
		return none, err
	}
	setup, err := s.vm.EvalValue(strings.Repeat("\n", firstLine)+prelude, quickjs.EvalGlobal)
	if err != nil {
		return none, err
	}
	return setup.CallValue(global, host, list)
}

func (s *script) hostOutput(args []any) (any, error) {
	text := args[0].(string)
	if s.outputBytes += int64(len(text)); s.outputBytes > s.limits.OutputBytes {
		return fmt.Sprintf("the script printed more than %d bytes", s.limits.OutputBytes), nil
	}
	s.send(protocol.ScriptOutputFrame{Type: protocol.FrameScriptOutput, Text: text})
	return nil, nil
}

// hostImage passes on an id NarraFork gave with a call's result; it knows which are real.
func (s *script) hostImage(args []any) (any, error) {
	id, _ := args[0].(string)
	if id == "" || len(id) > maxImageID {
		return "image() takes a tool result that has images, or one of its images", nil
	}
	if s.images++; s.images > maxImages {
		return fmt.Sprintf("the script showed more than %d images", maxImages), nil
	}
	s.send(protocol.ScriptImageFrame{Type: protocol.FrameScriptImage, ID: id})
	return nil, nil
}

func (s *script) hostCall(args []any) (any, error) {
	id, ok := asInt(args[0])
	if !ok {
		return "invalid call id", nil
	}
	input := args[2].(string)
	if int64(len(input)) > s.limits.CallBytes {
		return fmt.Sprintf("the input of tools.%s is %d bytes; the limit is %d", args[1], len(input), s.limits.CallBytes), nil
	}
	if s.calls++; s.calls > s.limits.MaxCalls {
		return fmt.Sprintf("the script made more than %d tool calls", s.limits.MaxCalls), nil
	}
	s.open.Add(1)
	s.send(protocol.ScriptCallFrame{Type: protocol.FrameScriptCall, ID: id, Tool: args[1].(string), Input: json.RawMessage(input)})
	return nil, nil
}

func (s *script) hostStore(args []any) (any, error) {
	key, value := args[0].(string), args[1].(string)
	size := s.storedBytes + int64(len(key)+len(value))
	if old, ok := s.stored[key]; ok {
		size -= int64(len(key) + len(old))
	}
	if size > s.limits.StoreBytes {
		return fmt.Sprintf("stored values would take %d bytes; the limit is %d", size, s.limits.StoreBytes), nil
	}
	s.stored[key], s.storedBytes = value, size
	s.send(protocol.ScriptStoreFrame{Type: protocol.FrameScriptStore, Key: key, Value: json.RawMessage(value)})
	return nil, nil
}

func (s *script) hostLoad(args []any) (any, error) {
	if value, ok := s.stored[args[0].(string)]; ok {
		return value, nil
	}
	return nil, nil
}

// hostFinish ends the script: with null when it ran to its end or called exit, else
// with what it threw, as the prelude's JSON.
func (s *script) hostFinish(args []any) (any, error) {
	thrown, failed := args[0].(string)
	if !failed {
		s.finish(nil)
		s.vm.Interrupt()
		return nil, nil
	}
	var e struct{ Name, Message, Stack string }
	if err := json.Unmarshal([]byte(thrown), &e); err != nil {
		e.Message = thrown
	}
	failure := s.scriptError(protocol.ScriptErrorThrown, e.Name, e.Message, e.Stack)
	if s.clock.hasExpired() {
		failure.Code, failure.Message = protocol.ScriptErrorTime, s.timeError().Message
	}
	s.fail(failure)
	return nil, nil
}

// outOfTime runs on the clock's goroutine while the engine is busy.
func (s *script) outOfTime() {
	s.vm.Interrupt()
	time.AfterFunc(interruptGrace, func() {
		if s.done() {
			return
		}
		s.fail(s.timeError())
		s.exit(0)
	})
}

func (s *script) timeError() protocol.ScriptError {
	return protocol.ScriptError{
		Code:    protocol.ScriptErrorTime,
		Message: fmt.Sprintf("The script ran JavaScript for more than %d ms (waiting for tools not counted).", s.limits.RunMs),
	}
}

func (s *script) describe(err error, code string) protocol.ScriptError {
	e := protocol.ScriptError{Code: code, Message: err.Error()}
	var js *quickjs.Error
	if errors.As(err, &js) {
		e = s.scriptError(code, js.Name, js.Message, js.Stack)
	}
	if s.clock.hasExpired() {
		e.Code, e.Message = protocol.ScriptErrorTime, s.timeError().Message
	}
	return e
}

// Where the engine says a stack frame is.
var stackPosition = regexp.MustCompile(`<eval>:(\d+)(?::(\d+))?`)

func (s *script) scriptError(code, name, message, stack string) protocol.ScriptError {
	if name == "InternalError" && message == "out of memory" {
		return protocol.ScriptError{Code: protocol.ScriptErrorMemory, Message: "The script ran out of memory."}
	}
	e := protocol.ScriptError{Code: code, Message: message}
	if name != "" && name != "Error" {
		e.Message = name + ": " + message
	}
	var kept []string
	for _, line := range strings.Split(strings.TrimRight(stack, "\n"), "\n") {
		at := stackPosition.FindStringSubmatchIndex(line)
		if at == nil {
			continue
		}
		row, _ := strconv.ParseInt(line[at[2]:at[3]], 10, 64)
		if row > s.lines {
			continue // the prelude's
		}
		position := "script:" + strconv.FormatInt(row, 10)
		var column *int64
		if at[4] >= 0 {
			value, _ := strconv.ParseInt(line[at[4]:at[5]], 10, 64)
			if row == 1 {
				value = max(1, value-int64(len(sourcePrefix)))
			}
			column = &value
			position += ":" + strconv.FormatInt(value, 10)
		}
		if e.Line == nil {
			e.Line, e.Column = &row, column
		}
		kept = append(kept, line[:at[0]]+position+line[at[1]:])
	}
	e.Stack = strings.Join(kept, "\n")
	return e
}

func (s *script) fail(e protocol.ScriptError) { s.finish(&e) }

// finish writes the done frame, once; what the script does after it is ignored.
func (s *script) finish(e *protocol.ScriptError) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.finished {
		return
	}
	s.finished = true
	s.write(protocol.ScriptDoneFrame{Type: protocol.FrameScriptDone, Error: e, OpenCalls: s.open.Load()})
}

func (s *script) send(frame any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.finished {
		s.write(frame)
	}
}

func (s *script) write(frame any) {
	if err := s.out.Encode(frame); err != nil && s.writeErr == nil {
		s.writeErr = err
	}
}

func (s *script) done() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.finished
}

func asInt(value any) (int64, bool) {
	switch v := value.(type) {
	case int:
		return int64(v), true
	case int32:
		return int64(v), true
	case int64:
		return v, true
	case float64:
		return int64(v), true
	}
	return 0, false
}

// runClock counts down only while the engine runs, and calls expired once when
// nothing is left.
type runClock struct {
	mu      sync.Mutex
	left    time.Duration
	since   time.Time
	timer   *time.Timer
	over    bool
	expired func()
}

func (c *runClock) start() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.since = time.Now()
	c.timer = time.AfterFunc(max(0, c.left), func() {
		c.mu.Lock()
		c.over = true
		c.mu.Unlock()
		c.expired()
	})
}

func (c *runClock) stop() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.timer.Stop()
	c.left -= time.Since(c.since)
}

func (c *runClock) hasExpired() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.over
}
