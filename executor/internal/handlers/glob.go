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
	"syscall"
	"time"

	"github.com/bmatcuk/doublestar/v4"

	"github.com/narrafork/executor/internal/protocol"
)

// Glob retains the direct-call API; RPC dispatch supplies its cancellable context.
func (h *Handlers) Glob(params map[string]any) (any, error) {
	return h.GlobContext(context.Background(), params)
}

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
		pattern:     pattern,
		dot:         dot,
		includeDirs: includeDirs,
		query:       query,
		canDescend:  globDirectoryMatcher(pattern),
		maxResults:  maxResults,
		maxBytes:    maxBytes,
	}
	if err := w.run(ctx, cwd); err != nil {
		return nil, err
	}
	if err := w.check(ctx); err != nil {
		return nil, err
	}
	// Only sort the already-bounded subset, never collect the whole tree first.
	sort.SliceStable(w.matches, func(i, j int) bool { return w.matches[i].modTime > w.matches[j].modTime })
	out := make([]string, 0, len(w.matches))
	for _, m := range w.matches {
		out = append(out, m.path)
	}
	return map[string]any{"matches": out, "truncated": w.truncated}, nil
}

type globMatch struct {
	path    string
	modTime int64
	bytes   int64
}

type globDir struct {
	dir      string
	relative string
	depth    int
}

type globListing struct {
	dirs []globDir
	err  error
}

const globBatch = 64

// globWalk visits directories breadth first. Each batch is listed concurrently,
// then merged in queue order, so limits and ties never depend on scheduling.
type globWalk struct {
	guard       *PathGuard
	parent      context.Context
	pattern     string
	dot         bool
	includeDirs bool
	query       string
	canDescend  func(string, int) bool
	maxResults  int64
	maxBytes    int64
	matches     []globMatch
	truncated   bool
}

func (w *globWalk) run(ctx context.Context, cwd string) error {
	ctx, cancel := context.WithCancel(ctx)
	var group sync.WaitGroup
	defer func() {
		cancel()
		group.Wait()
	}()
	pending := []globDir{{dir: cwd}}
	// An unreadable directory fails the search only if the limits are never reached,
	// so the outcome does not depend on which of the two comes first.
	var failure error
	var usedBytes int64 = 2
	for len(pending) > 0 {
		batch := pending[:min(globBatch, len(pending))]
		pending = pending[len(batch):]
		listings := make([]globListing, len(batch))
		streams := make([]chan globMatch, len(batch))
		for i := range streams {
			streams[i] = make(chan globMatch)
		}
		var next atomic.Int64
		for range min(runtime.GOMAXPROCS(0), 8, len(batch)) {
			group.Go(func() {
				for i := next.Add(1) - 1; i < int64(len(batch)); i = next.Add(1) - 1 {
					listings[i] = w.list(ctx, batch[i], streams[i])
					close(streams[i])
				}
			})
		}
		for _, stream := range streams {
			for m := range stream {
				if int64(len(w.matches)) >= w.maxResults || usedBytes+m.bytes > w.maxBytes {
					w.truncated = true
					return nil
				}
				w.matches = append(w.matches, m)
				usedBytes += m.bytes
			}
		}
		group.Wait()
		if err := w.check(ctx); err != nil {
			return err
		}
		for _, listing := range listings {
			if failure == nil {
				failure = listing.err
			}
			pending = append(pending, listing.dirs...)
		}
	}
	return failure
}

func (w *globWalk) check(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return w.parent.Err()
}

func (w *globWalk) list(ctx context.Context, task globDir, matches chan<- globMatch) (out globListing) {
	if out.err = w.check(ctx); out.err != nil {
		return out
	}
	fail := func(err error) globListing {
		if task.depth == 0 || !w.canSkip(task.dir, err) {
			out.err = err
		}
		return out
	}
	f, err := os.Open(task.dir)
	if err != nil {
		return fail(err)
	}
	defer f.Close()
	dir, err := w.resolveOpened(f, task.dir)
	if err != nil {
		if task.depth == 0 {
			out.err = err
		}
		return out
	}
	for {
		if out.err = w.check(ctx); out.err != nil {
			return out
		}
		entries, readErr := f.ReadDir(128)
		for _, entry := range entries {
			if out.err = w.check(ctx); out.err != nil {
				return out
			}
			if !w.dot && strings.HasPrefix(entry.Name(), ".") {
				continue
			}
			rel := entry.Name()
			if task.relative != "" {
				rel = task.relative + "/" + rel
			}
			abs := filepath.Join(dir, entry.Name())
			// Deny rules also prune subtrees and candidate metadata. A plain entry of a
			// resolved directory is already resolved; links and special entries are not.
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
				out.err = err
				return out
			}
			if matched && (w.includeDirs || !entry.IsDir()) && (w.query == "" || strings.Contains(strings.ToLower(rel), w.query)) {
				encoded, _ := json.Marshal(rel)
				var modTime int64
				if info, err := entry.Info(); err == nil {
					modTime = info.ModTime().UnixNano()
				}
				select {
				case matches <- globMatch{rel, modTime, int64(len(encoded) + 1)}:
				case <-ctx.Done():
					out.err = ctx.Err()
					return out
				}
			}
			if entry.IsDir() && entryType&os.ModeSymlink == 0 && w.canDescend(entry.Name(), task.depth) {
				out.dirs = append(out.dirs, globDir{dir: abs, relative: rel, depth: task.depth + 1})
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return out
			}
			return fail(readErr)
		}
	}
}

// resolveOpened returns the canonical, authorized path of the opened directory f.
func (w *globWalk) resolveOpened(f *os.File, dir string) (string, error) {
	canonical, err := canonicalGuardPath(dir)
	if err != nil {
		return "", err
	}
	if canonical, err = w.guard.checkResolved(filepath.Clean(canonical)); err != nil {
		return "", err
	}
	opened, err := f.Stat()
	if err != nil {
		return "", err
	}
	current, err := os.Lstat(canonical)
	if err != nil {
		return "", err
	}
	if !os.SameFile(opened, current) {
		return "", fmt.Errorf("directory %q changed while it was opened", dir)
	}
	return canonical, nil
}

// canSkip reports whether a subdirectory that failed to list may be left out: it
// disappeared, was replaced by a file, or its path can no longer be resolved. A
// reachable directory that cannot be read still fails the search.
func (w *globWalk) canSkip(dir string, err error) bool {
	if errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ENOTDIR) {
		return true
	}
	_, resolveErr := w.guard.CheckExisting(dir)
	return resolveErr != nil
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
