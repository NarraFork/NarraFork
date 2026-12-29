package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/bmatcuk/doublestar/v4"

	"github.com/narrafork/executor/internal/protocol"
)

// Glob retains the direct-call API; RPC dispatch supplies its cancellable context.
func (h *Handlers) Glob(params map[string]any) (any, error) {
	return h.GlobContext(context.Background(), params)
}

var errGlobLimit = errors.New("glob result limit")

// GlobContext bounds work even when nothing matches: cancellation is checked during
// enumeration, not only in a matching-file callback. ReadDir batches bound memory
// for huge individual directories; symlinked directories are never traversed.
func (h *Handlers) GlobContext(parent context.Context, params map[string]any) (any, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	var p protocol.GlobParams
	decodeParams(params, &p)
	timeoutMs := intOr(p.TimeoutMs, 10000)
	maxResults := intOr(p.MaxResults, 500)
	maxBytes := intOr(p.MaxBytes, h.maxRpcBytes)
	if timeoutMs <= 0 || maxResults <= 0 || maxBytes <= 0 {
		return nil, fmt.Errorf("glob limits must be positive")
	}
	if timeoutMs > 120000 {
		timeoutMs = 120000
	}
	if maxResults > 10000 {
		maxResults = 10000
	}
	if maxBytes > h.maxRpcBytes {
		maxBytes = h.maxRpcBytes
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	pattern := p.Pattern
	// Walk paths are relative without a leading ./; use the same spelling for
	// validation, matching, and directory pruning. Do not clean the rest: glob
	// alternatives, escapes, and parent segments must retain their semantics.
	for strings.HasPrefix(pattern, "./") {
		pattern = strings.TrimPrefix(pattern, "./")
	}
	if !doublestar.ValidatePattern(pattern) || strings.HasPrefix(pattern, "/") || filepath.IsAbs(pattern) || filepath.VolumeName(pattern) != "" {
		return nil, fmt.Errorf("invalid glob pattern")
	}
	cwd, err := h.existingPath("cwd", p.Cwd)
	if err != nil {
		return nil, err
	}
	dot := p.Dot
	includeDirs := p.IncludeDirectories
	query := strings.ToLower(p.Query)
	w := &globWalk{
		guard:       h.guard,
		parent:      parent,
		ctx:         ctx,
		pattern:     pattern,
		dot:         dot,
		includeDirs: includeDirs,
		query:       query,
		canDescend:  globDirectoryMatcher(pattern),
		maxResults:  maxResults,
		maxBytes:    maxBytes,
		usedBytes:   2,
	}
	if err := w.run(cwd); err != nil && !errors.Is(err, errGlobLimit) {
		return nil, err
	}
	if err := w.check(); err != nil {
		return nil, err
	}
	// Only sort the already-bounded subset, never collect the whole tree first.
	sort.SliceStable(w.matches, func(i, j int) bool { return w.matches[i].modTime > w.matches[j].modTime })
	out := make([]string, 0, len(w.matches))
	for _, m := range w.matches {
		out = append(out, m.path)
	}
	return map[string]any{"matches": out, "truncated": errors.Is(w.failure, errGlobLimit)}, nil
}

type globMatch struct {
	path    string
	modTime int64
}

type globDirTask struct {
	dir      string
	relative string
	depth    int
}

// globWalk visits directories from a shared queue on a few workers. Matches,
// limits and the first failure stay under one lock.
type globWalk struct {
	guard       *PathGuard
	parent      context.Context
	ctx         context.Context
	pattern     string
	dot         bool
	includeDirs bool
	query       string
	canDescend  func(string, int) bool
	maxResults  int64
	maxBytes    int64
	mu          sync.Mutex
	cond        *sync.Cond
	queue       []globDirTask
	active      int
	matches     []globMatch
	usedBytes   int64
	failure     error
	stopped     atomic.Bool
}

func (w *globWalk) run(cwd string) error {
	w.cond = sync.NewCond(&w.mu)
	w.queue = []globDirTask{{dir: cwd}}
	workers := min(runtime.GOMAXPROCS(0), 8)
	var group sync.WaitGroup
	for range workers {
		group.Add(1)
		go func() {
			defer group.Done()
			w.worker()
		}()
	}
	group.Wait()
	return w.failure
}

func (w *globWalk) check() error {
	if err := w.parent.Err(); err != nil {
		return err
	}
	return w.ctx.Err()
}

func (w *globWalk) fail(err error) {
	w.mu.Lock()
	if w.failure == nil || (errors.Is(w.failure, errGlobLimit) && !errors.Is(err, errGlobLimit)) {
		w.failure = err
	}
	w.stopped.Store(true)
	w.cond.Broadcast()
	w.mu.Unlock()
}

func (w *globWalk) worker() {
	for {
		w.mu.Lock()
		for len(w.queue) == 0 && !w.stopped.Load() && w.active > 0 {
			w.cond.Wait()
		}
		if w.stopped.Load() || len(w.queue) == 0 {
			w.mu.Unlock()
			return
		}
		task := w.queue[len(w.queue)-1]
		w.queue = w.queue[:len(w.queue)-1]
		w.active++
		w.mu.Unlock()
		if err := w.process(task); err != nil {
			w.fail(err)
		}
		w.mu.Lock()
		w.active--
		if len(w.queue) == 0 && w.active == 0 {
			w.cond.Broadcast()
		}
		w.mu.Unlock()
	}
}

func (w *globWalk) process(task globDirTask) error {
	if err := w.check(); err != nil {
		return err
	}
	if w.stopped.Load() {
		return nil
	}
	f, err := os.Open(task.dir)
	if err != nil {
		return err
	}
	defer f.Close()
	// Directory contents are only treated as canonical children of task.dir while
	// it still resolves to the path this walk authorized.
	canonical, err := canonicalGuardPath(task.dir)
	if err != nil || !samePath(canonical, task.dir) {
		return nil
	}
	if _, err := w.guard.checkResolved(canonical); err != nil {
		return nil
	}
	for {
		if err := w.check(); err != nil {
			return err
		}
		entries, readErr := f.ReadDir(128)
		for _, entry := range entries {
			if err := w.check(); err != nil {
				return err
			}
			if w.stopped.Load() {
				return nil
			}
			if !w.dot && strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			rel := entry.Name()
			if task.relative != "" {
				rel = task.relative + "/" + rel
			}
			abs := filepath.Join(task.dir, entry.Name())
			// Deny rules also prune subtrees and candidate metadata. A non-link entry
			// under an already canonical directory resolves to its lexical path; links
			// and other special entries are resolved before the guard check.
			entryType := entry.Type()
			if (entryType == 0 || entryType == os.ModeDir) && lexicalPathIsCanonical(abs) {
				if _, err := w.guard.checkResolved(abs); err != nil {
					continue
				}
			} else if _, err := w.guard.CheckExisting(abs); err != nil {
				continue
			}
			matched, err := doublestar.Match(w.pattern, rel)
			if err != nil {
				return err
			}
			if matched && (w.includeDirs || !entry.IsDir()) && (w.query == "" || strings.Contains(strings.ToLower(rel), w.query)) {
				encoded, _ := json.Marshal(rel)
				if err := w.addMatch(rel, entry, int64(len(encoded)+1)); err != nil {
					return err
				}
			}
			if entry.IsDir() && entryType&os.ModeSymlink == 0 && !w.stopped.Load() && w.canDescend(entry.Name(), task.depth) {
				w.mu.Lock()
				w.queue = append(w.queue, globDirTask{dir: abs, relative: rel, depth: task.depth + 1})
				w.cond.Signal()
				w.mu.Unlock()
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return nil
			}
			return readErr
		}
	}
}

func (w *globWalk) addMatch(rel string, entry fs.DirEntry, size int64) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.stopped.Load() {
		return nil
	}
	if int64(len(w.matches)) >= w.maxResults || w.usedBytes+size > w.maxBytes {
		return errGlobLimit
	}
	var modTime int64
	if info, err := entry.Info(); err == nil {
		modTime = info.ModTime().UnixNano()
	}
	w.matches = append(w.matches, globMatch{rel, modTime})
	w.usedBytes += size
	return nil
}

// globDirectoryMatcher only descends through directory segments that can still
// lead to a match. The final segment names a result, not a directory to enumerate:
// README.md and *.ts never recurse; src/*.go only enumerates src.
//
// Match remains the authority for the complete pattern. Stop pruning at syntax
// that can span path segments: **, alternatives, character classes (which Match
// can match against '/'), and escapes. Keeping the preceding simple segments
// still prunes unrelated prefixes without expanding alternatives or guessing at
// doublestar's grammar. Ancestors have already matched, so only the current
// segment needs checking; the conservative tail uses the same cancellable walk.
func globDirectoryMatcher(pattern string) func(string, int) bool {
	segments := strings.Split(pattern, "/")
	recursive := false
	for i, segment := range segments {
		if segment == "**" || strings.ContainsAny(segment, `[{\`) {
			segments = segments[:i]
			recursive = true
			break
		}
	}
	if !recursive {
		segments = segments[:len(segments)-1]
	}
	return func(name string, depth int) bool {
		if depth >= len(segments) {
			return recursive
		}
		matched, _ := doublestar.Match(segments[depth], name)
		return matched
	}
}

func hasDotSegment(path string) bool {
	for _, seg := range strings.Split(path, "/") {
		if strings.HasPrefix(seg, ".") {
			return true
		}
	}
	return false
}
