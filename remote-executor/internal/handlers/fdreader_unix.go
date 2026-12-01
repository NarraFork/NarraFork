//go:build !windows

package handlers

import (
	"errors"
	"io"
	"os"
	"sync"
	"syscall"

	"github.com/narrafork/remote-executor/internal/session"
)

// fdReader reads a session's output descriptor (a PTY master or a pipe). Where
// the platform allows (pausable), it waits for the descriptor to be readable
// before each read, together with a wake pipe, so Pause can stop it between
// reads without consuming output: unread bytes stay in the kernel for whoever
// reads next (the new image after an in-place exec).
type fdReader struct {
	file *os.File // owns the descriptor
	fd   int
	// wake is written to interrupt the readiness wait; -1 when not pausable.
	wakeR, wakeW int

	mu     sync.Mutex
	paused bool
	closed bool
	// active is held shared by the reader around a wait and a read, so Close
	// never closes the descriptor under it (its number could be reused).
	active    sync.RWMutex
	closeOnce sync.Once
}

func newFDReader(file *os.File) *fdReader {
	r := &fdReader{file: file, fd: -1, wakeR: -1, wakeW: -1}
	raw, err := file.SyscallConn()
	if err == nil {
		_ = raw.Control(func(fd uintptr) { r.fd = int(fd) })
	}
	if r.fd >= 0 && canWaitReadable(r.fd) {
		var p [2]int
		if err := syscall.Pipe(p[:]); err == nil {
			syscall.CloseOnExec(p[0])
			syscall.CloseOnExec(p[1])
			_ = syscall.SetNonblock(p[0], true)
			_ = syscall.SetNonblock(p[1], true)
			r.wakeR, r.wakeW = p[0], p[1]
		}
	}
	return r
}

func (r *fdReader) pausable() bool { return r.wakeR >= 0 }

func (r *fdReader) Read(b []byte) (int, error) {
	if !r.pausable() {
		return r.file.Read(b)
	}
	for {
		r.mu.Lock()
		paused, closed := r.paused, r.closed
		r.mu.Unlock()
		if closed {
			return 0, io.EOF
		}
		if paused {
			return 0, session.ErrPaused
		}
		r.active.RLock()
		n, again, err := r.readOnce(b)
		r.active.RUnlock()
		if again {
			continue
		}
		return n, err
	}
}

// readOnce waits until the descriptor or the wake pipe is readable, then reads
// the descriptor only if it is. again: nothing was read; check the flags.
func (r *fdReader) readOnce(b []byte) (n int, again bool, err error) {
	r.mu.Lock()
	stop := r.paused || r.closed
	r.mu.Unlock()
	if stop {
		return 0, true, nil
	}
	ready, err := waitReadable(r.fd, r.wakeR)
	if errors.Is(err, syscall.EINTR) {
		return 0, true, nil
	}
	if err != nil {
		return 0, false, err
	}
	if !ready {
		return 0, true, nil
	}
	n, err = syscall.Read(r.fd, b)
	switch {
	case errors.Is(err, syscall.EINTR), errors.Is(err, syscall.EAGAIN):
		return 0, true, nil
	case err != nil:
		// A PTY master reports EIO once the terminal side is gone: end of output.
		return 0, false, &os.PathError{Op: "read", Path: r.file.Name(), Err: err}
	case n == 0:
		return 0, false, io.EOF
	}
	return n, false, nil
}

func (r *fdReader) wake() {
	if r.wakeW >= 0 {
		_, _ = syscall.Write(r.wakeW, []byte{0})
	}
}

// Pause makes Read return session.ErrPaused once a read in progress returns.
func (r *fdReader) Pause() error {
	if !r.pausable() {
		return errors.New("this platform cannot pause the output reader")
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return nil
	}
	r.paused = true
	r.wake()
	return nil
}

// Resume undoes Pause.
func (r *fdReader) Resume() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.paused = false
	if r.wakeR >= 0 {
		var buf [64]byte
		for {
			if n, err := syscall.Read(r.wakeR, buf[:]); n <= 0 || err != nil {
				break
			}
		}
	}
}

// rawFD is the descriptor's number, for handing it to a new image.
func (r *fdReader) rawFD() int { return r.fd }

// Close ends reading and closes the descriptor once no read uses it.
func (r *fdReader) Close() error {
	var err error
	r.closeOnce.Do(func() {
		r.mu.Lock()
		r.closed = true
		r.wake()
		r.mu.Unlock()
		r.active.Lock()
		err = r.file.Close()
		if r.wakeR >= 0 {
			_ = syscall.Close(r.wakeR)
			_ = syscall.Close(r.wakeW)
		}
		r.active.Unlock()
	})
	return err
}
