//go:build windows

package winproc

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
	"unsafe"

	"golang.org/x/sys/windows"
)

// KillExitCode is the exit code of a process stopped by Kill.
const KillExitCode = 1

// Options describe a process to start.
type Options struct {
	// Args is the argv; Args[0] is looked up on this executor's PATH.
	Args []string
	Dir  string
	// Env is the whole environment ("KEY=value"); names are case-insensitive,
	// the last occurrence wins.
	Env []string
	// Console starts the process on a pseudoconsole of Cols×Rows. Without it,
	// stdin is NUL and stdout/stderr share one pipe.
	Console    bool
	Cols, Rows uint16
}

// Process is a started process with its job, its output and (on a
// pseudoconsole) its input.
type Process struct {
	pid     int
	process windows.Handle
	output  *chunkReader
	input   *os.File // nil without a console

	consoleMu sync.Mutex
	console   windows.Handle // 0 once closed, or without a console

	mu         sync.Mutex
	job        windows.Handle // 0 once the process has exited
	exited     bool
	terminated bool
	exitCode   int
}

// Start starts a process as described.
func Start(opts Options) (_ *Process, err error) {
	if len(opts.Args) == 0 {
		return nil, errors.New("missing command")
	}
	program, err := exec.LookPath(opts.Args[0])
	if err != nil {
		return nil, err
	}
	programW, err := windows.UTF16PtrFromString(program)
	if err != nil {
		return nil, err
	}
	cmdLine, err := windows.UTF16PtrFromString(windows.ComposeCommandLine(opts.Args))
	if err != nil {
		return nil, err
	}
	var dir *uint16
	if opts.Dir != "" {
		if dir, err = windows.UTF16PtrFromString(opts.Dir); err != nil {
			return nil, err
		}
	}
	envBlock, err := environmentBlock(opts.Env)
	if err != nil {
		return nil, err
	}

	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("create job object: %w", err)
	}
	// While the process runs, the job ends with its last handle: if this executor
	// ends abruptly, what it started stops too instead of running on unreachable
	// (a restarted executor reports the session lost and cannot stop it).
	if err := setKillOnClose(job, true); err != nil {
		_ = windows.CloseHandle(job)
		return nil, fmt.Errorf("configure job object: %w", err)
	}
	// Everything opened below is released on failure; on success only the
	// handles the Process keeps stay open.
	var cleanup []windows.Handle
	defer func() {
		for _, h := range cleanup {
			_ = windows.CloseHandle(h)
		}
		if err != nil {
			_ = windows.CloseHandle(job)
		}
	}()

	attrs, err := windows.NewProcThreadAttributeList(1)
	if err != nil {
		return nil, err
	}
	defer attrs.Delete()
	si := &windows.StartupInfoEx{}
	si.Cb = uint32(unsafe.Sizeof(*si))
	si.ProcThreadAttributeList = attrs.List()
	// Never pass this executor's own standard handles on: a console child would
	// otherwise write to them instead of its pseudoconsole.
	si.Flags = windows.STARTF_USESTDHANDLES
	flags := uint32(windows.CREATE_UNICODE_ENVIRONMENT | windows.EXTENDED_STARTUPINFO_PRESENT | windows.CREATE_SUSPENDED)
	inherit := false

	p := &Process{}
	var outputRead windows.Handle
	if opts.Console {
		var inRead, inWrite, outWrite windows.Handle
		if err := windows.CreatePipe(&inRead, &inWrite, nil, 0); err != nil {
			return nil, err
		}
		cleanup = append(cleanup, inRead)
		if err := windows.CreatePipe(&outputRead, &outWrite, nil, 0); err != nil {
			_ = windows.CloseHandle(inWrite)
			return nil, err
		}
		cleanup = append(cleanup, outWrite)
		var console windows.Handle
		size := windows.Coord{X: int16(orDefault(opts.Cols, 80)), Y: int16(orDefault(opts.Rows, 24))}
		if err := windows.CreatePseudoConsole(size, inRead, outWrite, 0, &console); err != nil {
			_ = windows.CloseHandle(inWrite)
			_ = windows.CloseHandle(outputRead)
			return nil, fmt.Errorf("create pseudoconsole: %w", err)
		}
		p.console = console
		p.input = os.NewFile(uintptr(inWrite), "conpty-input")
		// The attribute's value is the console handle itself, not a pointer to it.
		if err := attrs.Update(
			windows.PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE,
			*(*unsafe.Pointer)(unsafe.Pointer(&console)),
			unsafe.Sizeof(console),
		); err != nil {
			p.discard(outputRead)
			return nil, err
		}
	} else {
		var outWrite windows.Handle
		if err := windows.CreatePipe(&outputRead, &outWrite, nil, 0); err != nil {
			return nil, err
		}
		cleanup = append(cleanup, outWrite)
		nul, err := openNul()
		if err != nil {
			_ = windows.CloseHandle(outputRead)
			return nil, err
		}
		cleanup = append(cleanup, nul)
		if err := windows.SetHandleInformation(outWrite, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
			_ = windows.CloseHandle(outputRead)
			return nil, err
		}
		// Only these two handles are inherited, whatever else is inheritable here.
		inherited := []windows.Handle{nul, outWrite}
		if err := attrs.Update(
			windows.PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
			unsafe.Pointer(&inherited[0]),
			uintptr(len(inherited))*unsafe.Sizeof(inherited[0]),
		); err != nil {
			_ = windows.CloseHandle(outputRead)
			return nil, err
		}
		si.StdInput = nul
		si.StdOutput = outWrite
		si.StdErr = outWrite
		inherit = true
		// A console of its own, without a window: console programs neither open a
		// window nor share this executor's console (and its Ctrl+C).
		flags |= windows.CREATE_NO_WINDOW
	}

	var pi windows.ProcessInformation
	if err := windows.CreateProcess(programW, cmdLine, nil, nil, inherit, flags, envBlock, dir, &si.StartupInfo, &pi); err != nil {
		p.discard(outputRead)
		return nil, err
	}
	if err := windows.AssignProcessToJobObject(job, pi.Process); err != nil {
		_ = windows.TerminateProcess(pi.Process, KillExitCode)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		p.discard(outputRead)
		return nil, fmt.Errorf("assign job object: %w", err)
	}
	if _, err := windows.ResumeThread(pi.Thread); err != nil {
		_ = windows.TerminateJobObject(job, KillExitCode)
		_ = windows.CloseHandle(pi.Thread)
		_ = windows.CloseHandle(pi.Process)
		p.discard(outputRead)
		return nil, fmt.Errorf("resume process: %w", err)
	}
	_ = windows.CloseHandle(pi.Thread)
	p.pid = int(pi.ProcessId)
	p.process = pi.Process
	p.job = job
	p.output = newChunkReader(outputRead)
	return p, nil
}

// setKillOnClose sets whether closing the job's last handle stops its processes.
func setKillOnClose(job windows.Handle, kill bool) error {
	var info windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION
	if kill {
		info.BasicLimitInformation.LimitFlags = windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	}
	_, err := windows.SetInformationJobObject(
		job,
		windows.JobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uint32(unsafe.Sizeof(info)),
	)
	return err
}

// discard releases what a failed Start had already opened for the Process.
func (p *Process) discard(outputRead windows.Handle) {
	_ = windows.CloseHandle(outputRead)
	if p.input != nil {
		_ = p.input.Close()
	}
	p.closeConsole()
}

func orDefault(v, d uint16) uint16 {
	if v == 0 {
		return d
	}
	return v
}

func openNul() (windows.Handle, error) {
	name, err := windows.UTF16PtrFromString("NUL")
	if err != nil {
		return 0, err
	}
	// Inheritable: PROC_THREAD_ATTRIBUTE_HANDLE_LIST only takes inheritable handles.
	sa := &windows.SecurityAttributes{InheritHandle: 1}
	sa.Length = uint32(unsafe.Sizeof(*sa))
	return windows.CreateFile(
		name,
		windows.GENERIC_READ,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE,
		sa,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
}

// environmentBlock is env as CreateProcess takes it: deduplicated by name
// (case-insensitively, last wins, as Windows looks names up), sorted, with
// SYSTEMROOT kept (many programs fail without it), double-NUL terminated.
func environmentBlock(env []string) (*uint16, error) {
	byName := map[string]string{}
	for _, kv := range env {
		if strings.ContainsRune(kv, 0) {
			return nil, fmt.Errorf("environment variable contains NUL: %q", kv)
		}
		// "=C:=C:\dir" entries name a drive's directory: their name starts with '='.
		start := 0
		if strings.HasPrefix(kv, "=") {
			start = 1
		}
		eq := strings.IndexByte(kv[start:], '=')
		if eq < 0 {
			continue
		}
		byName[strings.ToUpper(kv[:start+eq])] = kv
	}
	if _, ok := byName["SYSTEMROOT"]; !ok {
		if root := os.Getenv("SYSTEMROOT"); root != "" {
			byName["SYSTEMROOT"] = "SYSTEMROOT=" + root
		}
	}
	names := make([]string, 0, len(byName))
	for name := range byName {
		names = append(names, name)
	}
	sort.Strings(names)
	var block []uint16
	for _, name := range names {
		block = append(block, utf16.Encode([]rune(byName[name]))...)
		block = append(block, 0)
	}
	if len(block) == 0 {
		block = append(block, 0)
	}
	block = append(block, 0)
	return &block[0], nil
}

// PID is the process id.
func (p *Process) PID() int { return p.pid }

// Read returns output; io.EOF once every holder of the output has closed it
// (with a console: once it is closed after the process exits).
func (p *Process) Read(b []byte) (int, error) { return p.output.Read(b) }

// Write sends input to the console.
func (p *Process) Write(b []byte) (int, error) {
	if p.input == nil {
		return 0, errors.New("this process takes no input")
	}
	return p.input.Write(b)
}

// Resize changes the console size (nothing without a console).
func (p *Process) Resize(cols, rows uint16) error {
	p.consoleMu.Lock()
	defer p.consoleMu.Unlock()
	if p.console == 0 {
		return nil
	}
	return windows.ResizePseudoConsole(p.console, windows.Coord{X: int16(cols), Y: int16(rows)})
}

// Kill stops every process in the job. Once the process has exited nothing is
// stopped: what it left running is no longer this session's to stop.
func (p *Process) Kill() error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.exited {
		return nil
	}
	// Exited on its own, though Wait has not noticed yet: not stopped by Kill.
	if event, err := windows.WaitForSingleObject(p.process, 0); err == nil && event == windows.WAIT_OBJECT_0 {
		return nil
	}
	if err := windows.TerminateJobObject(p.job, KillExitCode); err != nil {
		return err
	}
	p.terminated = true
	return nil
}

// Wait blocks until the process exits and returns its exit code. With a
// console, the console is then closed, which ends the output once its last
// frame has been read.
func (p *Process) Wait() int {
	_, _ = windows.WaitForSingleObject(p.process, windows.INFINITE)
	var code uint32
	if err := windows.GetExitCodeProcess(p.process, &code); err != nil {
		code = KillExitCode
	}
	p.mu.Lock()
	if !p.exited {
		p.exited = true
		p.exitCode = int(code)
		// Descendants stay as they are: the job only let Kill reach them. (Should
		// clearing fail, closing the job stops them instead.)
		_ = setKillOnClose(p.job, false)
		_ = windows.CloseHandle(p.job)
		p.job = 0
		_ = windows.CloseHandle(p.process)
	}
	exitCode := p.exitCode
	p.mu.Unlock()
	// Closing the console waits for its output to be read; the reader is running.
	go p.closeConsole()
	return exitCode
}

// Terminated reports whether Kill stopped the job while the process still ran.
func (p *Process) Terminated() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.terminated
}

func (p *Process) closeConsole() {
	p.consoleMu.Lock()
	console := p.console
	p.console = 0
	p.consoleMu.Unlock()
	if console != 0 {
		windows.ClosePseudoConsole(console)
	}
}

// Close makes a blocked Read return and releases the console and its input.
func (p *Process) Close() error {
	p.output.Close()
	if p.input != nil {
		_ = p.input.Close()
	}
	go p.closeConsole()
	return nil
}

// chunkReader reads a pipe on its own goroutine, so Close can end a Read that
// is blocked on it even while a descendant holds the write end open: Close
// cancels the pending pipe read, so the goroutine and the handle are released
// too, without stopping the descendant.
type chunkReader struct {
	handle windows.Handle
	chunks chan []byte
	done   chan struct{}
	once   sync.Mutex
	closed bool
	err    error // the pipe's own end, set before chunks is closed
	rest   []byte

	// stopMu orders cancellation with the handle being closed: once stopped,
	// the handle may be closed (and its value reused) and is not touched again.
	stopMu  sync.Mutex
	stopped bool
	// finished is closed once the goroutine has closed the handle.
	finished chan struct{}
}

func newChunkReader(handle windows.Handle) *chunkReader {
	r := &chunkReader{
		handle:   handle,
		chunks:   make(chan []byte),
		done:     make(chan struct{}),
		finished: make(chan struct{}),
	}
	f := os.NewFile(uintptr(handle), "session-output")
	go func() {
		defer close(r.finished)
		defer func() {
			r.stopMu.Lock()
			r.stopped = true
			r.stopMu.Unlock()
			_ = f.Close()
		}()
		defer close(r.chunks)
		buf := make([]byte, 32<<10)
		for {
			select {
			case <-r.done:
				return
			default:
			}
			n, err := f.Read(buf)
			if n > 0 {
				chunk := append([]byte(nil), buf[:n]...)
				select {
				case r.chunks <- chunk:
				case <-r.done:
					return
				}
			}
			if err != nil {
				r.err = err
				return
			}
		}
	}()
	return r
}

func (r *chunkReader) Read(b []byte) (int, error) {
	if len(r.rest) == 0 {
		select {
		case chunk, ok := <-r.chunks:
			if !ok {
				// After Close the goroutine may already have ended on the
				// cancelled read; that error is ours, not the pipe's.
				if r.isClosed() {
					return 0, io.EOF
				}
				if r.err != nil && !errors.Is(r.err, io.EOF) {
					return 0, r.err
				}
				return 0, io.EOF
			}
			r.rest = chunk
		case <-r.done:
			return 0, io.EOF
		}
	}
	n := copy(b, r.rest)
	r.rest = r.rest[n:]
	return n, nil
}

func (r *chunkReader) isClosed() bool {
	select {
	case <-r.done:
		return true
	default:
		return false
	}
}

// Close ends Read at once and cancels the pipe read, so the reading goroutine
// closes the pipe instead of waiting for a writer that may never write.
func (r *chunkReader) Close() {
	r.once.Lock()
	defer r.once.Unlock()
	if !r.closed {
		r.closed = true
		close(r.done)
		go r.cancelRead()
	}
}

// cancelRead cancels the goroutine's pending read until it has stopped: a read
// issued just after one cancellation is caught by the next.
func (r *chunkReader) cancelRead() {
	for {
		r.stopMu.Lock()
		if r.stopped {
			r.stopMu.Unlock()
			return
		}
		_ = windows.CancelIoEx(r.handle, nil)
		r.stopMu.Unlock()
		select {
		case <-r.finished:
			return
		case <-time.After(20 * time.Millisecond):
		}
	}
}
