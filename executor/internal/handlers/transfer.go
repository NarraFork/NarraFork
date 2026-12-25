package handlers

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/narrafork/executor/internal/protocol"
	"github.com/narrafork/executor/internal/wire"
)

// downloadAckWindow is how many chunks a download sender may keep in flight
// without a receiver ack. NarraFork acks every 16 chunks (or every 200ms), so a
// window of 32 leaves one batch of slack while bounding how much freshly
// received data the receiver can have unwritten in memory.
const downloadAckWindow = 32

// A fixed upload checkpoint belongs to one live receiver across all connections.
// This admission protects only the .nfpart lifetime, not ordinary target writes.
var uploadCheckpoints = struct {
	sync.Mutex
	paths map[string]struct{}
}{paths: make(map[string]struct{})}

func claimUploadCheckpoint(path string) (func(), error) {
	key := fileMutationPathKey(path)
	uploadCheckpoints.Lock()
	if _, occupied := uploadCheckpoints.paths[key]; occupied {
		uploadCheckpoints.Unlock()
		return nil, fmt.Errorf("upload checkpoint is busy for %q", path)
	}
	uploadCheckpoints.paths[key] = struct{}{}
	uploadCheckpoints.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			uploadCheckpoints.Lock()
			delete(uploadCheckpoints.paths, key)
			uploadCheckpoints.Unlock()
		})
	}, nil
}

// BinarySender lets the transfer handler push binary chunk frames back to the
// server. Provided by the transport layer.
type BinarySender interface {
	SendBinary(frame []byte) error
	// BufferedAmount reports the outbound send-buffer size for backpressure.
	BufferedAmount() int
}

// transferSession tracks one in-flight transfer on the executor side.
type transferSession struct {
	transferId      string
	direction       string // "download" (executor sends) | "upload" (executor receives)
	path            string
	partPath        string
	manifestPath    string
	manifestTmpPath string
	chunkSize       int64
	totalChunks     int
	fileSize        int64
	verify          string
	contentIdentity transferContentIdentity

	// Transfer-scoped cancellation, independent of the begin RPC's lifetime.
	ctx    context.Context
	cancel context.CancelFunc

	// Receiver (upload) state.
	recvFile                *os.File
	received                map[int]bool
	recvMu                  sync.Mutex
	releaseUploadCheckpoint func()

	// Sender (download) flow-control state: chunks sent and chunks the receiver
	// confirmed it wrote. `ackSignal` is closed and replaced on every new ack so
	// a sender waiting for window can wake without polling.
	ackMu     sync.Mutex
	sent      int
	acked     map[int]bool
	ackSignal chan struct{}
}

// markChunkSent records one frame handed to the transport.
func (sess *transferSession) markChunkSent() {
	sess.ackMu.Lock()
	sess.sent++
	sess.ackMu.Unlock()
}

// noteAcks records receiver-confirmed chunks and wakes a waiting sender.
func (sess *transferSession) noteAcks(indices []int) {
	sess.ackMu.Lock()
	changed := false
	for _, idx := range indices {
		if idx < 0 || idx >= sess.totalChunks || sess.acked[idx] {
			continue
		}
		sess.acked[idx] = true
		changed = true
	}
	if changed {
		close(sess.ackSignal)
		sess.ackSignal = make(chan struct{})
	}
	sess.ackMu.Unlock()
}

// waitForAckWindow blocks until fewer than `window` sent chunks are unacked.
// Returns false when ctx is cancelled first.
func (sess *transferSession) waitForAckWindow(ctx context.Context, window int) bool {
	for {
		sess.ackMu.Lock()
		inFlight := sess.sent - len(sess.acked)
		signal := sess.ackSignal
		sess.ackMu.Unlock()
		if inFlight < window {
			return true
		}
		select {
		case <-ctx.Done():
			return false
		case <-signal:
		}
	}
}

func (sess *transferSession) releaseCheckpoint() {
	if sess.releaseUploadCheckpoint != nil {
		sess.releaseUploadCheckpoint()
	}
}

// Transfers holds active sessions and the binary sender. A single Transfers is
// shared by the connection.
type Transfers struct {
	h        *Handlers
	sender   BinarySender
	ctx      context.Context
	cancel   context.CancelFunc
	mu       sync.Mutex
	sessions map[string]*transferSession
	closed   bool
	// backpressure high-water mark in bytes.
	highWater int
	// Inbound upload chunks are written by one worker on this queue. Bounded, so
	// a full queue blocks the connection read loop and slows the sender down
	// instead of buffering an unbounded stream in memory.
	chunkQueue      chan chunkWriteJob
	chunkStop       chan struct{}
	chunkWriterDone chan struct{}
}

// chunkWriteQueueDepth is how many received chunk frames may wait for their disk
// write. A chunk is ~1 MiB on NarraFork, so this caps queued upload data at
// 8 MiB beyond the write in progress.
const chunkWriteQueueDepth = 8

type chunkWriteJob struct {
	transferId string
	chunkIndex int
	payload    []byte
	// done is set on a barrier job (no chunk): the worker closes it once every
	// job queued ahead of it has been written.
	done chan struct{}
}

func NewTransfers(h *Handlers, sender BinarySender) *Transfers {
	return NewTransfersWithContext(context.Background(), h, sender)
}

// NewTransfersWithContext creates a transfer manager bound to one transport
// connection. Cancelling ctx stops download senders; Close persists upload
// checkpoints and releases all session resources.
func NewTransfersWithContext(ctx context.Context, h *Handlers, sender BinarySender) *Transfers {
	workerCtx, cancel := context.WithCancel(ctx)
	t := &Transfers{
		h:               h,
		sender:          sender,
		ctx:             workerCtx,
		cancel:          cancel,
		sessions:        map[string]*transferSession{},
		highWater:       8 * 1024 * 1024,
		chunkQueue:      make(chan chunkWriteJob, chunkWriteQueueDepth),
		chunkStop:       make(chan struct{}),
		chunkWriterDone: make(chan struct{}),
	}
	go t.runChunkWriter()
	return t
}

func requiredAbsoluteTransferPath(key, raw string) (string, error) {
	raw, err := requiredPath(key, raw)
	if err != nil {
		return "", err
	}
	if !filepath.IsAbs(raw) {
		return "", fmt.Errorf("invalid remote path %q: must be absolute for the executor platform", raw)
	}
	return raw, nil
}

func validateTransferRelPath(rel string) (string, error) {
	if rel == "" {
		return "", fmt.Errorf("invalid transfer manifest relPath: empty path")
	}
	clean := filepath.Clean(rel)
	if filepath.IsAbs(clean) || filepath.VolumeName(clean) != "" {
		return "", fmt.Errorf("invalid transfer manifest relPath %q: must be relative", rel)
	}
	for _, segment := range strings.FieldsFunc(rel, func(r rune) bool { return r == '/' || r == '\\' }) {
		if segment == ".." {
			return "", fmt.Errorf("invalid transfer manifest relPath %q: contains path traversal", rel)
		}
	}
	return filepath.ToSlash(clean), nil
}

// TransferStat returns file/dir metadata, optionally recursively enumerating a
// dir. It lives on Handlers (no binary sender needed) so the dispatcher can call
// it without a per-connection Transfers instance.
func (h *Handlers) TransferStat(params map[string]any) (any, error) {
	var p protocol.TransferStatParams
	decodeParams(params, &p)
	rawPath, err := requiredAbsoluteTransferPath("path", p.Path)
	if err != nil {
		return nil, err
	}
	path, err := h.guard.CheckCreate(rawPath)
	if err != nil {
		return nil, fmt.Errorf("invalid remote path %q: %w", rawPath, err)
	}
	info, statErr := os.Lstat(path)
	if statErr != nil {
		if os.IsNotExist(statErr) {
			return map[string]any{"exists": false, "isDirectory": false, "size": 0, "mtimeMs": 0}, nil
		}
		return nil, statErr
	}
	if !info.IsDir() || !p.Recursive {
		return map[string]any{
			"exists":      true,
			"isDirectory": info.IsDir(),
			"size":        info.Size(),
			"mtimeMs":     info.ModTime().UnixMilli(),
		}, nil
	}

	maxEntries := int(intOr(p.MaxEntries, 50000))
	entries := make([]map[string]any, 0, 128)
	truncated := false
	walkErr := filepath.Walk(path, func(p string, fi os.FileInfo, err error) error {
		if err != nil {
			return nil // skip unreadable entries
		}
		if _, guardErr := h.guard.CheckExisting(p); guardErr != nil {
			if fi.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if fi.IsDir() {
			return nil
		}
		if len(entries) >= maxEntries {
			truncated = true
			return io.EOF // stop walking
		}
		rel, relErr := filepath.Rel(path, p)
		if relErr != nil {
			return fmt.Errorf("build transfer manifest path for %q: %w", p, relErr)
		}
		rel, relErr = validateTransferRelPath(rel)
		if relErr != nil {
			return relErr
		}
		entries = append(entries, map[string]any{
			"relPath":     rel,
			"size":        fi.Size(),
			"mtimeMs":     fi.ModTime().UnixMilli(),
			"isDirectory": false,
		})
		return nil
	})
	if walkErr != nil && walkErr != io.EOF {
		return nil, walkErr
	}
	return map[string]any{
		"exists":      true,
		"isDirectory": true,
		"size":        info.Size(),
		"mtimeMs":     info.ModTime().UnixMilli(),
		"entries":     entries,
		"truncated":   truncated,
	}, nil
}

// Begin starts a transfer session. For "download" the executor is the sender
// and immediately starts pushing chunk frames in a goroutine. For "upload" the
// executor is the receiver and opens the .part file.
//
// The passed ctx bounds only the begin RPC itself; the transfer runs under its
// own session context so streaming survives after begin returns.
func (t *Transfers) Begin(ctx context.Context, params map[string]any) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var p protocol.TransferBeginParams
	assigned := decodeParams(params, &p)
	transferId := p.TransferID
	direction := p.Direction
	rawRemotePath, err := requiredAbsoluteTransferPath("remotePath", p.RemotePath)
	if err != nil {
		return nil, err
	}
	var remotePath string
	switch direction {
	case "download":
		remotePath, err = t.h.guard.CheckExisting(rawRemotePath)
	case "upload":
		remotePath, err = t.h.guard.CheckCreate(rawRemotePath)
	default:
		return nil, fmt.Errorf("unknown transfer direction %q", direction)
	}
	if err != nil {
		return nil, fmt.Errorf("invalid remote path %q: %w", rawRemotePath, err)
	}
	// chunkSize is required by the schema but still defaults when it is absent
	// or not a number; totalChunks and fileSize default to zero either way.
	chunkSize := p.ChunkSize
	if !assigned["chunkSize"] {
		chunkSize = 1024 * 1024
	}
	totalChunks := p.TotalChunks
	fileSize := p.FileSize
	verify := p.Verify
	contentIdentity := contentIdentityOf(p.ContentIdentity)

	sessCtx, sessCancel := context.WithCancel(t.ctx)
	sess := &transferSession{
		transferId:      transferId,
		direction:       direction,
		path:            remotePath,
		chunkSize:       chunkSize,
		totalChunks:     totalChunks,
		fileSize:        fileSize,
		verify:          verify,
		contentIdentity: contentIdentity,
		ctx:             sessCtx,
		cancel:          sessCancel,
		received:        map[int]bool{},
		acked:           map[int]bool{},
		ackSignal:       make(chan struct{}),
	}

	completed := []int{}

	switch direction {
	case "download":
		// Executor sends the file. Verify it exists and is readable.
		info, statErr := os.Stat(remotePath)
		if statErr != nil {
			sessCancel()
			return nil, statErr
		}
		sess.fileSize = info.Size()
		// Non-number entries are skipped and fractions truncated, as before.
		for _, idx := range p.CompletedChunks {
			if idx >= 0 && idx < sess.totalChunks {
				sess.received[idx] = true
			}
		}
		if registerErr := t.register(ctx, sess); registerErr != nil {
			sessCancel()
			return nil, registerErr
		}
		// Kick off sending in the background under the session ctx; the terminal
		// RPC result is the begin ack, so we don't block it on the whole transfer.
		go t.sendFile(sess.ctx, sess)

	case "upload":
		// Executor receives the file. Validate every derived sidecar path before
		// opening it, since a pre-created sidecar symlink could otherwise escape.
		sess.partPath, err = t.h.guard.CheckCreate(remotePath + ".nfpart")
		if err == nil {
			sess.manifestPath, err = t.h.guard.CheckCreate(remotePath + ".nfmeta")
		}
		if err == nil {
			sess.manifestTmpPath, err = t.h.guard.CheckCreate(remotePath + ".nfmeta.tmp")
		}
		if err != nil {
			sessCancel()
			return nil, err
		}
		releaseCheckpoint, claimErr := claimUploadCheckpoint(sess.partPath)
		if claimErr != nil {
			sessCancel()
			return nil, claimErr
		}
		sess.releaseUploadCheckpoint = releaseCheckpoint
		registered := false
		defer func() {
			if !registered {
				sess.releaseCheckpoint()
			}
		}()
		if mkErr := os.MkdirAll(filepath.Dir(remotePath), 0o755); mkErr != nil {
			sessCancel()
			return nil, mkErr
		}
		currentPart, pathErr := t.h.guard.CheckCreate(sess.partPath)
		if pathErr != nil || !samePath(currentPart, sess.partPath) {
			sessCancel()
			if pathErr != nil {
				return nil, pathErr
			}
			return nil, fmt.Errorf("upload checkpoint path changed before opening")
		}
		_, partStatErr := os.Stat(sess.partPath)
		_, manifestStatErr := os.Stat(sess.manifestPath)
		hadSidecars := partStatErr == nil || manifestStatErr == nil
		manifest := loadManifest(sess.manifestPath, chunkSize, fileSize, contentIdentity)
		if manifest == nil {
			removeManifest(sess.manifestPath)
			_ = os.Remove(sess.manifestTmpPath)
		}

		f, openErr := os.OpenFile(sess.partPath, os.O_RDWR|os.O_CREATE, 0o644)
		if openErr != nil {
			sessCancel()
			return nil, openErr
		}
		sess.recvFile = f
		if manifest == nil {
			if truncateErr := f.Truncate(0); truncateErr != nil {
				_ = f.Close()
				sessCancel()
				return nil, truncateErr
			}
		} else {
			for _, idx := range manifest.CompletedChunks {
				if idx >= 0 && idx < totalChunks {
					sess.received[idx] = true
					completed = append(completed, idx)
				}
			}
		}
		if registerErr := t.register(ctx, sess); registerErr != nil {
			_ = f.Close()
			sess.recvFile = nil
			sessCancel()
			return nil, registerErr
		}
		registered = true
		return map[string]any{
			"completedChunks": completed,
			"restarted":       manifest == nil && hadSidecars,
		}, nil
	}

	return map[string]any{"completedChunks": completed, "restarted": false}, nil
}

func (t *Transfers) register(ctx context.Context, sess *transferSession) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	// The begin RPC owns setup until this handoff. In particular, a cancel +
	// abort that arrived before registration must not leave a live receiver.
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := t.ctx.Err(); err != nil {
		return err
	}
	if t.closed {
		return fmt.Errorf("transfer manager is closed")
	}
	if _, exists := t.sessions[sess.transferId]; exists {
		return fmt.Errorf("transfer %q already exists", sess.transferId)
	}
	t.sessions[sess.transferId] = sess
	return nil
}

func (t *Transfers) get(transferId string) *transferSession {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.sessions[transferId]
}

func (t *Transfers) take(transferId string) *transferSession {
	t.mu.Lock()
	defer t.mu.Unlock()
	sess := t.sessions[transferId]
	if sess != nil {
		delete(t.sessions, transferId)
	}
	return sess
}

func (t *Transfers) removeOwned(sess *transferSession) {
	t.mu.Lock()
	if t.sessions[sess.transferId] == sess {
		delete(t.sessions, sess.transferId)
	}
	t.mu.Unlock()
	sess.cancel()
}

// Close cancels every active session owned by this connection. Uploads retain
// their .nfpart file and a current manifest so a later connection can resume;
// download goroutines are cancelled and can no longer use the old sender.
func (t *Transfers) Close() {
	t.mu.Lock()
	if t.closed {
		t.mu.Unlock()
		return
	}
	t.closed = true
	t.mu.Unlock()

	// Chunk frames already read from the wire belong to the checkpoint saved
	// below: let their writes land while the sessions are still resolvable, then
	// stop the writer. The barrier ignores the connection context, which is
	// usually already cancelled by the time a connection closes.
	barrier := make(chan struct{})
	t.chunkQueue <- chunkWriteJob{done: barrier}
	<-barrier
	close(t.chunkStop)
	<-t.chunkWriterDone
	t.cancel()

	t.mu.Lock()
	sessions := make([]*transferSession, 0, len(t.sessions))
	for id, sess := range t.sessions {
		sessions = append(sessions, sess)
		delete(t.sessions, id)
	}
	t.mu.Unlock()
	for _, sess := range sessions {
		sess.cancel()
		if sess.direction != "upload" {
			continue
		}
		sess.recvMu.Lock()
		if sess.recvFile != nil {
			_ = sess.recvFile.Sync()
			saveManifest(
				sess.manifestPath,
				sess.manifestTmpPath,
				sess.chunkSize,
				sess.fileSize,
				sess.contentIdentity,
				sess.received,
			)
			_ = sess.recvFile.Close()
			sess.recvFile = nil
		}
		sess.recvMu.Unlock()
		sess.releaseCheckpoint()
	}
}

// sendFile reads the source file and pushes chunk frames (download direction).
func (t *Transfers) sendFile(ctx context.Context, sess *transferSession) {
	defer t.removeOwned(sess)
	path, err := t.h.guard.CheckExisting(sess.path)
	if err != nil {
		return
	}
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()

	for i := 0; i < sess.totalChunks; i++ {
		if ctx.Err() != nil {
			return
		}
		if sess.received[i] {
			continue
		}
		if !sess.waitForAckWindow(ctx, downloadAckWindow) {
			return
		}
		offset := int64(i) * sess.chunkSize
		length := sess.chunkSize
		if remaining := sess.fileSize - offset; remaining < length {
			length = remaining
		}
		if length <= 0 {
			return
		}
		// Read the chunk straight into the frame's payload region: the read is the
		// only copy of the bytes.
		frame, payload, frameErr := wire.PrepareChunkFrame(
			wire.ChunkFrameHeader{TransferID: sess.transferId, ChunkIndex: i},
			int(length),
		)
		if frameErr != nil {
			return
		}
		// ReadAt must fill the entire advertised chunk, including the smaller
		// final chunk. A source truncated mid-transfer must never send its tail.
		if n, readErr := f.ReadAt(payload, offset); readErr != nil || n != len(payload) {
			return
		}
		// Backpressure: wait for the send buffer to drain.
		for t.sender.BufferedAmount() > t.highWater {
			select {
			case <-ctx.Done():
				return
			case <-time.After(5 * time.Millisecond):
			}
		}
		if sendErr := t.sender.SendBinary(frame); sendErr != nil {
			return
		}
		sess.markChunkSent()
	}
}

// WriteChunk queues an inbound chunk frame (upload direction). The disk write runs
// on the manager's chunk writer instead of the connection read loop, so a slow
// receiver cannot head-of-line block JSON RPCs that arrive behind the chunk
// stream. A full queue blocks the read loop, which turns a slow disk into TCP
// backpressure for the sender.
func (t *Transfers) WriteChunk(transferId string, chunkIndex int, payload []byte) {
	select {
	case t.chunkQueue <- chunkWriteJob{transferId: transferId, chunkIndex: chunkIndex, payload: payload}:
	case <-t.ctx.Done():
	}
}

func (t *Transfers) runChunkWriter() {
	defer close(t.chunkWriterDone)
	for {
		select {
		case <-t.chunkStop:
			return
		case job := <-t.chunkQueue:
			if job.done != nil {
				close(job.done)
				continue
			}
			t.writeChunk(job.transferId, job.chunkIndex, job.payload)
		}
	}
}

// drainChunkWrites blocks until every chunk frame already queued has been
// written. Complete and Abort call it so a finalize request that arrives behind
// the last chunk cannot overtake that chunk's queued write.
func (t *Transfers) drainChunkWrites(ctx context.Context) bool {
	done := make(chan struct{})
	select {
	case t.chunkQueue <- chunkWriteJob{done: done}:
	case <-ctx.Done():
		return false
	case <-t.ctx.Done():
		return false
	}
	select {
	case <-done:
		return true
	case <-ctx.Done():
		return false
	case <-t.ctx.Done():
		return false
	}
}

func (t *Transfers) writeChunk(transferId string, chunkIndex int, payload []byte) {
	sess := t.get(transferId)
	if sess == nil || chunkIndex < 0 || chunkIndex >= sess.totalChunks {
		return
	}
	offset := int64(chunkIndex) * sess.chunkSize
	expectedLength := sess.chunkSize
	if remaining := sess.fileSize - offset; remaining < expectedLength {
		expectedLength = remaining
	}
	if expectedLength < 0 || int64(len(payload)) != expectedLength {
		return
	}
	sess.recvMu.Lock()
	defer sess.recvMu.Unlock()
	if sess.recvFile == nil || sess.received[chunkIndex] {
		return
	}
	if _, err := sess.recvFile.WriteAt(payload, offset); err != nil {
		return
	}
	sess.received[chunkIndex] = true

	// Persist the resume manifest periodically (every 32 chunks) and fsync so a
	// crash mid-transfer leaves a recoverable state. Cheap relative to the write.
	if len(sess.received)%32 == 0 {
		_ = sess.recvFile.Sync()
		manifestPath, manifestErr := t.h.guard.CheckCreate(sess.manifestPath)
		manifestTmpPath, tmpErr := t.h.guard.CheckCreate(sess.manifestTmpPath)
		if manifestErr == nil && tmpErr == nil {
			saveManifest(
				manifestPath,
				manifestTmpPath,
				sess.chunkSize,
				sess.fileSize,
				sess.contentIdentity,
				sess.received,
			)
		}
	}
}

// Ack (download direction): the receiver confirms the chunks it wrote to disk.
// Acks advance the sender's flow-control window; a session that already ended
// has nothing waiting, so an ack after Complete/Abort is simply dropped.
func (t *Transfers) Ack(params map[string]any) (any, error) {
	var p protocol.TransferAckParams
	decodeParams(params, &p)
	if sess := t.get(p.TransferID); sess != nil {
		sess.noteAcks(p.ChunkIndices)
	}
	return map[string]any{}, nil
}

// Complete verifies the upload and renames .part → dst. The RPC context is a
// child of the connection context, so it already observes both cancellation
// and disconnects. A started rename holds its slot until real IO returns.
func (t *Transfers) Complete(ctx context.Context, params map[string]any) (any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// The finalize request travels behind the chunk stream, so every chunk it
	// depends on is already queued: wait for those writes before taking the session.
	if !t.drainChunkWrites(ctx) {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		return nil, fmt.Errorf("transfer manager is closed")
	}
	var p protocol.TransferCompleteParams
	decodeParams(params, &p)
	transferId := p.TransferID
	sess := t.take(transferId)
	if sess == nil {
		return map[string]any{"ok": true, "fileSize": 0}, nil
	}
	defer sess.releaseCheckpoint()
	sess.cancel()

	if sess.direction != "upload" {
		return map[string]any{"ok": true, "fileSize": sess.fileSize}, nil
	}

	sess.recvMu.Lock()
	if sess.recvFile != nil {
		_ = sess.recvFile.Sync()
		_ = sess.recvFile.Close()
		sess.recvFile = nil
	}
	sess.recvMu.Unlock()

	partPath, pathErr := t.h.guard.CheckExisting(sess.partPath)
	if pathErr != nil {
		return map[string]any{"ok": false, "fileSize": 0, "error": pathErr.Error()}, nil
	}
	destinationPath, pathErr := t.h.guard.CheckCreate(sess.path)
	if pathErr != nil {
		return map[string]any{"ok": false, "fileSize": 0, "error": pathErr.Error()}, nil
	}

	info, statErr := os.Stat(partPath)
	if statErr != nil {
		return map[string]any{"ok": false, "fileSize": 0, "error": statErr.Error()}, nil
	}
	if sess.fileSize > 0 && info.Size() != sess.fileSize {
		return map[string]any{
			"ok":       false,
			"fileSize": info.Size(),
			"error":    fmt.Sprintf("size mismatch: got %d expected %d", info.Size(), sess.fileSize),
		}, nil
	}

	wantHash := p.Sha256
	if sess.contentIdentity.valid() {
		if wantHash != "" && wantHash != sess.contentIdentity.Digest {
			return map[string]any{
				"ok": false, "fileSize": info.Size(), "error": "content identity changed during upload",
			}, nil
		}
		wantHash = sess.contentIdentity.Digest
	}
	if wantHash != "" {
		got, hashErr := hashFileSha256(ctx, partPath)
		if hashErr != nil {
			return map[string]any{"ok": false, "fileSize": info.Size(), "error": hashErr.Error()}, nil
		}
		if got != wantHash {
			return map[string]any{"ok": false, "fileSize": info.Size(), "error": "sha256 mismatch"}, nil
		}
	}

	release, lockErr := acquireFileMutation(ctx, destinationPath)
	if lockErr != nil {
		return nil, lockErr
	}
	defer release()
	// Revalidate without moving this operation into another path's queue.
	resolved, pathErr := t.h.guard.CheckCreate(sess.path)
	if pathErr != nil {
		return nil, pathErr
	}
	if !samePath(resolved, destinationPath) {
		return nil, fmt.Errorf("transfer destination identity changed while waiting for commit")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if renErr := os.Rename(partPath, destinationPath); renErr != nil {
		return map[string]any{"ok": false, "fileSize": info.Size(), "error": renErr.Error()}, nil
	}
	removeManifest(sess.manifestPath)
	return map[string]any{"ok": true, "fileSize": info.Size()}, nil
}

// Abort cancels a transfer. preservePartial keeps the durable checkpoint so a
// later begin request can resume with a new transfer id.
func (t *Transfers) Abort(params map[string]any) (any, error) {
	var p protocol.TransferAbortParams
	decodeParams(params, &p)
	transferId := p.TransferID
	preserve := p.PreservePartial
	if sess := t.get(transferId); sess != nil && sess.direction == "upload" {
		// An abort travels behind the chunk stream like a complete does: writes queued
		// before it belong to the checkpoint being saved or discarded.
		t.drainChunkWrites(t.ctx)
	}
	sess := t.take(transferId)
	if sess == nil {
		return map[string]any{}, nil
	}
	defer sess.releaseCheckpoint()
	sess.cancel()
	sess.recvMu.Lock()
	if sess.recvFile != nil {
		_ = sess.recvFile.Sync()
		if preserve {
			saveManifest(
				sess.manifestPath,
				sess.manifestTmpPath,
				sess.chunkSize,
				sess.fileSize,
				sess.contentIdentity,
				sess.received,
			)
		}
		_ = sess.recvFile.Close()
		sess.recvFile = nil
	}
	sess.recvMu.Unlock()
	if !preserve {
		_ = os.Remove(sess.partPath)
		removeManifest(sess.manifestPath)
	}
	return map[string]any{}, nil
}

// completedChunksSorted returns received chunk indices in order (for resume).
func (sess *transferSession) completedChunksSorted() []int {
	sess.recvMu.Lock()
	defer sess.recvMu.Unlock()
	out := make([]int, 0, len(sess.received))
	for i := range sess.received {
		out = append(out, i)
	}
	sort.Ints(out)
	return out
}

func hashFileSha256(ctx context.Context, path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	buf := make([]byte, 256*1024) // 256 KiB per read to check ctx periodically
	for {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		n, readErr := f.Read(buf)
		if n > 0 {
			h.Write(buf[:n])
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			return "", readErr
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}
