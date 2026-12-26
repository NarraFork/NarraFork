package handlers

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/narrafork/executor/internal/protocol"
)

// FsStat returns existence + type + size for a path.
func (h *Handlers) FsStat(params map[string]any) (any, error) {
	var p protocol.FsStatParams
	decodeParams(params, &p)
	path, err := h.createPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(path)
	if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	result := map[string]any{"exists": false, "isDirectory": false, "isFile": false, "size": int64(0), "resolvedPath": path}
	if err == nil {
		result["exists"], result["isDirectory"], result["isFile"], result["size"] = true, info.IsDir(), info.Mode().IsRegular(), info.Size()
	}
	if p.EditorIdentity {
		rootPath := p.EditorRoot
		if rootPath == "" {
			rootPath = path
			if info == nil || !info.IsDir() {
				rootPath = filepath.Dir(path)
			}
		}
		root, identity, err := h.EditorRootIdentity(rootPath)
		if err != nil {
			return nil, err
		}
		result["canonicalRoot"], result["rootIdentity"], result["runtimeEpoch"] = root, identity, h.EditorEpoch()
		result["mode"] = nil
		if info != nil && info.Mode().IsRegular() {
			result["mode"] = editorPermissionBits(info.Mode())
		}
	}
	return result, nil
}

func (h *Handlers) FsExists(params map[string]any) (any, error) {
	var p protocol.FsPathParams
	decodeParams(params, &p)
	path, err := h.createPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	_, statErr := os.Lstat(path)
	return map[string]any{"exists": statErr == nil}, nil
}

// openReadFile opens the guarded path and, when expectedResolvedPath is supplied,
// proves that the opened object still corresponds to that previously authorized
// canonical identity. The second resolution plus os.SameFile closes races where a
// symlink or parent directory changes after the first resolution but before open.
func (h *Handlers) openReadFile(rawPath, expectedPath string) (*os.File, string, error) {
	rawPath, err := requiredPath("path", rawPath)
	if err != nil {
		return nil, "", err
	}
	resolvedPath, err := h.guard.CheckExisting(rawPath)
	if err != nil {
		return nil, "", err
	}

	if expectedPath != "" {
		expectedPath, err = absolutePath(expectedPath)
		if err != nil {
			return nil, "", fmt.Errorf("invalid expected resolved path: %w", err)
		}
		if !samePath(resolvedPath, expectedPath) {
			return nil, "", fmt.Errorf(
				"resolved path identity mismatch: expected %q, got %q",
				expectedPath,
				resolvedPath,
			)
		}
	}

	flags := os.O_RDONLY
	if expectedPath != "" {
		// POSIX FIFOs swapped in after stat must not hang open before type checking.
		// Windows ignores O_NONBLOCK; its regular-file validation still applies.
		flags |= syscall.O_NONBLOCK
	}
	f, err := os.OpenFile(resolvedPath, flags, 0)
	if err != nil {
		return nil, "", err
	}
	if expectedPath == "" {
		return f, resolvedPath, nil
	}

	openedInfo, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, "", err
	}
	currentResolvedPath, err := h.guard.CheckExisting(rawPath)
	if err != nil {
		f.Close()
		return nil, "", err
	}
	if !samePath(currentResolvedPath, expectedPath) {
		f.Close()
		return nil, "", fmt.Errorf(
			"resolved path identity changed while opening: expected %q, got %q",
			expectedPath,
			currentResolvedPath,
		)
	}
	currentInfo, err := os.Stat(currentResolvedPath)
	if err != nil {
		f.Close()
		return nil, "", err
	}
	if !os.SameFile(openedInfo, currentInfo) {
		f.Close()
		return nil, "", fmt.Errorf("opened file identity no longer matches %q", expectedPath)
	}
	return f, currentResolvedPath, nil
}

// FsRead reads a file, honouring an optional maxBytes cap. When
// expectedResolvedPath is present, no bytes are returned unless openReadFile has
// atomically verified the opened object against that canonical identity.
func (h *Handlers) FsRead(params map[string]any) (any, error) {
	return h.FsReadContext(context.Background(), params)
}

// FsReadContext waits for executor-controlled writes before opening the file.
// The wire result and cancellation are preserved; external writers remain outside
// this boundary. The final identity check precedes serialization of protected reads.
func (h *Handlers) FsReadContext(parent context.Context, params map[string]any) (any, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	var p protocol.FsReadParams
	decodeParams(params, &p)
	// The raw check stays strict: a fractional, negative or non-number offset is an
	// error here, where the lenient decode would quietly read from another place.
	offset := intOr(p.Offset, 0)
	read, err := h.guardedRead(parent, guardedReadRequest{
		path:                 p.Path,
		expectedResolvedPath: p.ExpectedResolvedPath,
		timeoutMs:            p.TimeoutMs,
		maxBytes:             p.MaxBytes,
		offset:               offset,
		validate: func() error {
			if raw, exists := params["offset"]; exists {
				n, ok := raw.(float64)
				if !ok || n < 0 || n > 9007199254740991 || float64(offset) != n {
					return fmt.Errorf("invalid read offset")
				}
			}
			return nil
		},
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"dataB64":      base64.StdEncoding.EncodeToString(read.buf),
		"truncated":    read.truncated || read.totalSize > offset+int64(len(read.buf)),
		"totalSize":    read.totalSize,
		"resolvedPath": read.resolvedPath,
	}, nil
}

// FsReadText reads a line range of a UTF-8 text file. Bytes that are not valid
// UTF-8 report encodingUnsupported so the caller can fall back to fs.read; a
// leading UTF-8 BOM is stripped before splitting lines on '\n'.
func (h *Handlers) FsReadText(params map[string]any) (any, error) {
	return h.FsReadTextContext(context.Background(), params)
}

// FsReadTextContext shares fs.read's guarded open, bounded scan and identity
// verification; only the requested lines cross the wire.
func (h *Handlers) FsReadTextContext(parent context.Context, params map[string]any) (any, error) {
	if err := parent.Err(); err != nil {
		return nil, err
	}
	var p protocol.FsReadTextParams
	decodeParams(params, &p)
	offsetLine := intOr(p.OffsetLine, 1)
	limit := intOr(p.Limit, 0)
	_, hasLimit := params["limit"]
	read, err := h.guardedRead(parent, guardedReadRequest{
		path:                 p.Path,
		expectedResolvedPath: p.ExpectedResolvedPath,
		timeoutMs:            p.TimeoutMs,
		maxBytes:             p.MaxBytes,
		offset:               0,
		validate: func() error {
			if raw, exists := params["offsetLine"]; exists {
				n, ok := raw.(float64)
				if !ok || n < 1 || n > 9007199254740991 || float64(offsetLine) != n {
					return fmt.Errorf("invalid offset line")
				}
			}
			if raw, exists := params["limit"]; exists {
				n, ok := raw.(float64)
				if !ok || n < 1 || n > 9007199254740991 || float64(limit) != n {
					return fmt.Errorf("invalid line limit")
				}
			}
			return nil
		},
	})
	if err != nil {
		return nil, err
	}
	truncated := read.truncated || read.totalSize > int64(len(read.buf))
	buf := read.buf
	if !utf8.Valid(buf) {
		return map[string]any{
			"lines":               []string{},
			"totalLines":          int64(0),
			"truncated":           truncated,
			"encodingUnsupported": true,
			"resolvedPath":        read.resolvedPath,
		}, nil
	}
	buf = bytes.TrimPrefix(buf, []byte{0xEF, 0xBB, 0xBF})
	lines := strings.Split(string(buf), "\n")
	totalLines := int64(len(lines))
	start := offsetLine - 1
	if start > totalLines {
		start = totalLines
	}
	end := totalLines
	if hasLimit && start+limit < end {
		end = start + limit
	}
	selected := lines[start:end]
	if selected == nil {
		selected = []string{}
	}
	return map[string]any{
		"lines":        selected,
		"totalLines":   totalLines,
		"truncated":    truncated,
		"resolvedPath": read.resolvedPath,
	}, nil
}

type guardedReadRequest struct {
	path                 string
	expectedResolvedPath string
	timeoutMs            *int64
	maxBytes             *int64
	offset               int64
	validate             func() error
}

type guardedReadResult struct {
	buf          []byte
	truncated    bool
	totalSize    int64
	resolvedPath string
}

// guardedRead is the shared bounded read path for fs.read and fs.readText:
// timeout, path guard, file mutation queue, verified open, cancellation watcher,
// regular-file check, optional byte offset, bounded read and post-read identity
// verification.
func (h *Handlers) guardedRead(parent context.Context, req guardedReadRequest) (*guardedReadResult, error) {
	timeoutMs := intOr(req.timeoutMs, 120000)
	if timeoutMs <= 0 || timeoutMs > 120000 {
		return nil, fmt.Errorf("invalid read timeout")
	}
	ctx, cancel := context.WithTimeout(parent, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	// A pending writer may still be creating the file. Resolve its queue identity
	// without opening a data handle that could become stale while we wait.
	path, err := h.createPath("path", req.path)
	if err != nil {
		return nil, err
	}
	release, err := acquireFileMutation(ctx, path)
	if err != nil {
		return nil, err
	}
	defer release()
	f, resolvedPath, err := h.openReadFile(req.path, req.expectedResolvedPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if !samePath(resolvedPath, path) {
		return nil, fmt.Errorf("resolved path identity changed while waiting for read")
	}
	// Closing on cancellation also unblocks filesystems whose reads are pollable.
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			f.Close()
		case <-done:
		}
	}()
	maxBytes := intOr(req.maxBytes, h.maxRpcBytes)
	if maxBytes <= 0 || maxBytes > h.maxRpcBytes {
		maxBytes = h.maxRpcBytes
	}
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("refusing to read non-regular file")
	}
	check := func() error {
		if err := parent.Err(); err != nil {
			return err
		}
		return ctx.Err()
	}
	if req.validate != nil {
		if err := req.validate(); err != nil {
			return nil, err
		}
	}
	if _, err := f.Seek(req.offset, io.SeekStart); err != nil {
		return nil, err
	}
	buf, probeTruncated, err := readFileChunks(ctx, f, maxBytes, check)
	if err != nil {
		return nil, err
	}
	finalInfo, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if req.expectedResolvedPath != "" {
		currentPath, err := h.guard.CheckExisting(req.path)
		if err != nil {
			return nil, err
		}
		if !samePath(currentPath, resolvedPath) {
			return nil, fmt.Errorf("resolved path changed while reading")
		}
		currentInfo, err := os.Stat(currentPath)
		if err != nil {
			return nil, err
		}
		if !os.SameFile(info, currentInfo) || !os.SameFile(finalInfo, currentInfo) {
			return nil, fmt.Errorf("opened file identity changed while reading")
		}
	}
	if err := check(); err != nil {
		return nil, err
	}
	totalSize := info.Size()
	if finalInfo.Size() > totalSize {
		totalSize = finalInfo.Size()
	}
	if int64(len(buf)) > totalSize {
		totalSize = int64(len(buf))
	}
	return &guardedReadResult{
		buf:          buf,
		truncated:    probeTruncated,
		totalSize:    totalSize,
		resolvedPath: resolvedPath,
	}, nil
}

func readFileChunks(ctx context.Context, reader io.Reader, maxBytes int64, check func() error) ([]byte, bool, error) {
	buf := make([]byte, maxBytes+1)
	n := 0
	for n < len(buf) {
		if err := check(); err != nil {
			return nil, false, err
		}
		end := n + 64*1024
		if end > len(buf) {
			end = len(buf)
		}
		count, err := reader.Read(buf[n:end])
		n += count
		if err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			if ctx.Err() != nil {
				return nil, false, ctx.Err()
			}
			return nil, false, err
		}
		if count == 0 {
			return nil, false, io.ErrNoProgress
		}
	}
	if err := check(); err != nil {
		return nil, false, err
	}
	truncated := int64(n) > maxBytes
	if truncated {
		n = int(maxBytes)
	}
	return buf[:n], truncated, nil
}

// FsWrite writes base64 content to a path (creating parent dirs). When
// expectedResolvedPath is present, the lexical path must still resolve to the
// previously authorized canonical create/existing identity.
func (h *Handlers) FsWrite(params map[string]any) (any, error) {
	return h.FsWriteContext(context.Background(), params)
}

func (h *Handlers) FsWriteContext(ctx context.Context, params map[string]any) (any, error) {
	if raw, present := params["exclusive"]; present {
		exclusive, ok := raw.(bool)
		if !ok {
			return nil, fmt.Errorf("invalid exclusive flag")
		}
		if exclusive {
			return h.fsWriteExclusive(ctx, params)
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var p protocol.FsWriteParams
	decodeParams(params, &p)
	rawPath, err := requiredPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	path, err := h.guard.CheckCreate(rawPath)
	if err != nil {
		return nil, err
	}
	expectedPath := p.ExpectedResolvedPath
	if expectedPath != "" {
		expectedPath, err = absolutePath(expectedPath)
		if err != nil {
			return nil, fmt.Errorf("invalid expected resolved path: %w", err)
		}
		guardedExpected, guardErr := h.guard.CheckCreate(expectedPath)
		if guardErr != nil {
			return nil, fmt.Errorf("expected resolved path is not allowed: %w", guardErr)
		}
		if !samePath(path, guardedExpected) || !samePath(guardedExpected, expectedPath) {
			return nil, fmt.Errorf(
				"resolved path identity mismatch before write: expected %q, got %q",
				expectedPath,
				path,
			)
		}
		path = guardedExpected
	}
	release, err := acquireFileMutation(ctx, path)
	if err != nil {
		return nil, err
	}
	defer release()
	// A queued operation must never follow a changed alias into a different
	// file's queue. Revalidate authorization and keep the admitted identity.
	resolved, err := h.guard.CheckCreate(rawPath)
	if err != nil {
		return nil, err
	}
	if !samePath(resolved, path) {
		return nil, fmt.Errorf("resolved path identity changed while waiting for write")
	}
	data, err := base64.StdEncoding.DecodeString(p.DataB64)
	if err != nil {
		return nil, fmt.Errorf("invalid base64 content: %w", err)
	}
	if int64(len(data)) > h.maxRpcBytes {
		return nil, fmt.Errorf("write exceeds max RPC bytes (%d)", h.maxRpcBytes)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.WriteFile(path, data, 0o644); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// FsWriteConditional checks content and canonical identity before a platform-native
// replacement. Windows additionally verifies merged permissions and keeps recovery
// material if a native replacement cannot be safely rolled back.
// Rechecks reduce external races but cannot exclude an external writer between the
// final check and rename. Never advertised as OS CAS. Cancellation after rename
// may lose the reply; callers must not retry automatically.
func (h *Handlers) FsWriteConditional(ctx context.Context, params map[string]any) (any, error) {
	const limit = 2000000
	var p protocol.FsConditionalWriteParams
	assigned := decodeParams(params, &p)
	timeoutMs := intOr(p.TimeoutMs, 30000)
	if timeoutMs <= 0 || timeoutMs > 30000 {
		return nil, fmt.Errorf("invalid conditional write timeout")
	}
	ctx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	raw, err := requiredPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	expectedPath, err := requiredPath("expectedResolvedPath", p.ExpectedResolvedPath)
	if err != nil {
		return nil, err
	}
	expectedPath, err = absolutePath(expectedPath)
	if err != nil {
		return nil, err
	}
	path, err := h.guard.CheckCreate(raw)
	if err != nil {
		return nil, err
	}
	if !samePath(path, expectedPath) {
		return map[string]any{"applied": false, "conflict": true}, nil
	}
	release, err := acquireFileMutation(ctx, path)
	if err != nil {
		return nil, err
	}
	defer release()
	// ok is false when the field was missing or not a string; both stay errors.
	decode := func(key, raw string, ok bool) ([]byte, error) {
		if !ok || len(raw) > base64.StdEncoding.EncodedLen(limit) {
			return nil, fmt.Errorf("invalid or oversized %s", key)
		}
		data, err := base64.StdEncoding.DecodeString(raw)
		if err != nil || len(data) > limit || int64(len(data)) > h.maxRpcBytes {
			return nil, fmt.Errorf("invalid or oversized %s", key)
		}
		return data, nil
	}
	data, err := decode("dataB64", p.DataB64, assigned["dataB64"])
	if err != nil {
		return nil, err
	}
	var expected []byte
	// Absent is an error, null means the file must not exist, and a value that is
	// not a string fails the decode below, exactly as before.
	if _, present := params["expectedDataB64"]; !present {
		return nil, fmt.Errorf("expectedDataB64 required")
	}
	expectedMissing := p.ExpectedDataB64.IsNull()
	if !expectedMissing {
		value, ok := "", p.ExpectedDataB64.Value != nil
		if ok {
			value = *p.ExpectedDataB64.Value
		}
		expected, err = decode("expectedDataB64", value, ok)
		if err != nil {
			return nil, err
		}
	}
	var originalMetadata conditionalMetadata
	var originalInfo os.FileInfo
	conflict := func() (bool, os.FileMode, error) {
		if err := ctx.Err(); err != nil {
			return false, 0, err
		}
		resolved, err := h.guard.CheckCreate(raw)
		if err != nil {
			return false, 0, err
		}
		if !samePath(resolved, expectedPath) {
			return true, 0, nil
		}
		f, _, err := h.openReadFile(p.Path, p.ExpectedResolvedPath)
		if errors.Is(err, os.ErrNotExist) {
			return !expectedMissing || originalInfo != nil, 0o644, nil
		}
		if err != nil {
			return false, 0, err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil {
			return false, 0, err
		}
		if !info.Mode().IsRegular() {
			return false, 0, fmt.Errorf("conditional write requires regular file")
		}
		if expectedMissing || info.Size() > limit {
			return true, info.Mode(), nil
		}
		observed, err := io.ReadAll(io.LimitReader(f, limit+1))
		if err != nil {
			return false, 0, err
		}
		if err := ctx.Err(); err != nil {
			return false, 0, err
		}
		if !bytes.Equal(observed, expected) {
			return true, 0, nil
		}
		if originalInfo != nil {
			if !os.SameFile(originalInfo, info) {
				return true, 0, nil
			}
			if err := originalMetadata.matches(f); err != nil {
				if errors.Is(err, errConditionalMetadataChanged) {
					return true, 0, nil
				}
				return false, 0, err
			}
		} else {
			originalMetadata, err = captureConditionalMetadata(f, ctx)
			if err != nil {
				if errors.Is(err, errConditionalMetadataChanged) {
					return true, 0, nil
				}
				return false, 0, err
			}
			originalInfo = info
		}
		return false, info.Mode().Perm(), nil
	}
	changed, mode, err := conflict()
	if err != nil {
		return nil, err
	}
	if changed {
		return map[string]any{"applied": false, "conflict": true}, nil
	}
	// Parent must already exist; implicit mkdir could alter authorization identity.
	tmp, err := os.CreateTemp(filepath.Dir(path), ".nf-conditional-*")
	if err != nil {
		return nil, err
	}
	var tmpInfo os.FileInfo
	defer func() {
		// Windows CreateTemp does not share DELETE. Close before opening the
		// identity-bound cleanup handle, including on pre-commit failures.
		tmp.Close()
		if tmpInfo != nil {
			// Native commit can consume the pathname; preserve any new occupant.
			removeConditionalTemporary(tmp.Name(), tmpInfo)
		}
	}()
	tmpInfo, err = tmp.Stat()
	if err != nil {
		return nil, fmt.Errorf("cannot bind temporary identity; retained %q: %w", tmp.Name(), err)
	}
	if _, err := tmp.Write(data); err != nil {
		return nil, err
	}
	// Apply metadata only after writing: chown/writes can clear special bits and
	// security attributes. Unsupported preservation fails before touching path.
	if originalMetadata != nil {
		if err := originalMetadata.apply(tmp); err != nil {
			return nil, err
		}
	} else if err := tmp.Chmod(mode); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := tmp.Sync(); err != nil {
		return nil, err
	}
	if err := tmp.Close(); err != nil {
		return nil, err
	}
	changed, _, err = conflict()
	if err != nil {
		return nil, err
	}
	if changed {
		return map[string]any{"applied": false, "conflict": true}, nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := commitConditionalReplacement(ctx, path, tmp.Name(), originalInfo, originalMetadata, data); err != nil {
		if errors.Is(err, errConditionalMetadataChanged) {
			return map[string]any{"applied": false, "conflict": true}, nil
		}
		return nil, err
	}
	return map[string]any{"applied": true}, nil
}

// FsRemove removes one file. Missing paths are a no-op; directories are rejected.
func (h *Handlers) FsRemove(params map[string]any) (any, error) {
	return h.FsRemoveContext(context.Background(), params)
}

// fileRemovalMutationPath shares Windows 8.3 aliases of ordinary files with
// writes. It is only a queue key: removal still unlinks the authorized directory
// entry, and a final symlink/reparse point is never replaced by its referent.
func fileRemovalMutationPath(path string) (string, error) {
	if filepath.Separator != '\\' {
		return path, nil
	}
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return path, nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return path, nil
	}
	resolved, err := canonicalGuardPath(path)
	if os.IsNotExist(err) {
		return path, nil
	}
	return resolved, err
}

func (h *Handlers) FsRemoveContext(ctx context.Context, params map[string]any) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var p protocol.FsPathParams
	decodeParams(params, &p)
	rawPath, err := requiredPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	path, err := h.guard.CheckRemove(rawPath)
	if err != nil {
		return nil, err
	}
	queuePath, err := fileRemovalMutationPath(path)
	if err != nil {
		return nil, err
	}
	release, err := acquireFileMutation(ctx, queuePath)
	if err != nil {
		return nil, err
	}
	defer release()
	resolved, err := h.guard.CheckRemove(rawPath)
	if err != nil {
		return nil, err
	}
	if !samePath(resolved, path) {
		return nil, fmt.Errorf("resolved path identity changed while waiting for remove")
	}
	info, err := os.Lstat(path)
	if err != nil {
		if os.IsNotExist(err) {
			return map[string]any{}, nil
		}
		return nil, err
	}
	if info.IsDir() {
		return nil, fmt.Errorf("refusing to remove directory %q", path)
	}
	resolvedQueuePath, err := fileRemovalMutationPath(resolved)
	if err != nil {
		return nil, err
	}
	if !samePath(resolvedQueuePath, queuePath) {
		return nil, fmt.Errorf("remove target identity changed while waiting")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := os.Remove(path); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// FsMkdirExclusive never accepts an existing directory as a successful creation.
func (h *Handlers) FsMkdirExclusive(parent context.Context, params map[string]any) (any, error) {
	return h.fsMkdirExclusiveWithParent(parent, params, openExclusiveParent)
}

func (h *Handlers) fsMkdirExclusiveWithParent(parent context.Context, params map[string]any, bind exclusiveParentOpener) (any, error) {
	ctx, cancel, err := exclusiveCreateContext(parent, params)
	if err != nil {
		return nil, err
	}
	defer cancel()
	path, err := h.exclusiveCreatePath(params)
	if err != nil {
		return nil, err
	}
	root, leaf, err := bind(ctx, path)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := root.Mkdir(leaf, 0o700); err != nil {
		if os.IsExist(err) {
			return map[string]any{"created": false}, nil
		}
		return nil, err
	}
	return map[string]any{"created": true}, nil
}

func (h *Handlers) FsMkdirp(params map[string]any) (any, error) {
	var p protocol.FsPathParams
	decodeParams(params, &p)
	path, err := h.createPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(path, 0o755); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

// maxSymlinkProbes bounds the extra stat calls one FsList may spend classifying
// symlinks. Only symlinked entries are probed, so an ordinary directory costs
// nothing; the cap protects against a directory holding tens of thousands of links
// (each stat is a syscall, and a round trip on a network filesystem).
const maxSymlinkProbes = 1000

// FsList lists one directory level.
//
// Symlinks need an extra resolution step because os.ReadDir reports lstat-derived
// types: a link pointing at a directory answers IsDir() == false. Reporting those
// as non-directories made every symlinked directory invisible in the interactive
// directory picker, which only shows entries with isDirectory == true.
//
// Resolution goes through the PathGuard rather than a bare os.Stat: a symlink may
// point outside allowRoots, and such an entry would be refused the moment the user
// tried to descend into it. Dropping it here is more honest than offering an entry
// that cannot be opened. Links that dangle, cycle, or resolve outside the guard are
// skipped without failing the listing.
func (h *Handlers) FsList(params map[string]any) (any, error) {
	var p protocol.FsPathParams
	decodeParams(params, &p)
	path, err := h.existingPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	dirEntries, err := os.ReadDir(path)
	if err != nil {
		return nil, err
	}
	entries := make([]map[string]any, 0, len(dirEntries))
	probesLeft := maxSymlinkProbes
	for _, e := range dirEntries {
		if h.guard.privatePath(filepath.Join(path, e.Name())) {
			continue
		}
		if e.Type()&os.ModeSymlink == 0 {
			entries = append(entries, map[string]any{
				"name":        e.Name(),
				"isDirectory": e.IsDir(),
				"isSymlink":   false,
			})
			continue
		}
		if probesLeft <= 0 {
			continue
		}
		probesLeft--
		resolved, guardErr := h.guard.CheckExisting(filepath.Join(path, e.Name()))
		if guardErr != nil {
			// Dangling link, or a target outside an allowed root.
			continue
		}
		info, statErr := os.Stat(resolved)
		if statErr != nil {
			continue
		}
		entries = append(entries, map[string]any{
			"name":        e.Name(),
			"isDirectory": info.IsDir(),
			"isSymlink":   true,
		})
	}
	return map[string]any{"entries": entries}, nil
}
