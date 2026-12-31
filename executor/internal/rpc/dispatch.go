package rpc

import (
	"context"
	"fmt"

	"github.com/narrafork/executor/internal/handlers"
	"github.com/narrafork/executor/internal/protocol"
)

// Dispatcher routes an RPC method to the matching handler. Streaming methods
// (exec.start) receive a StreamFunc to push output; non-streaming methods
// ignore it.
type Dispatcher struct {
	h           *handlers.Handlers
	transfers   *handlers.Transfers
	editorReads *editorReads
}

func NewDispatcher(h *handlers.Handlers) *Dispatcher {
	return &Dispatcher{h: h, editorReads: newEditorReads(h)}
}

// CloseEditorReads releases only this connection's read handles.
func (d *Dispatcher) CloseEditorReads() { d.editorReads.close() }

// DiscardEditorRead handles cancellation or transport failure after a read
// returned but before its result was delivered to the consumer.
func (d *Dispatcher) DiscardEditorRead(result any) {
	var id string
	switch read := result.(type) {
	case EditorRawReadOpen:
		id = read.ReadID
	case EditorRawReadChunk:
		id = read.ReadID
	default:
		return
	}
	d.editorReads.closeRead(EditorRawReadClose{ReadID: id, Abort: true})
}

// CancelEditorRead releases a pull cancelled before its handler could start.
func (d *Dispatcher) CancelEditorRead(method string, params map[string]any) {
	if method == protocol.MethodEditorReadChunk {
		id, _ := params["readId"].(string)
		d.editorReads.closeRead(EditorRawReadClose{ReadID: id, Abort: true})
	}
}

// SetTransfers wires the per-connection transfer manager (with its binary
// sender) into the dispatcher. Called by the transport once the connection and
// its SendBinary capability exist.
func (d *Dispatcher) SetTransfers(tr *handlers.Transfers) {
	d.transfers = tr
}

// Transfers exposes the transfer manager for the transport's binary-frame router.
func (d *Dispatcher) Transfers() *handlers.Transfers {
	return d.transfers
}

// Handlers exposes the shared handlers (for constructing Transfers).
func (d *Dispatcher) Handlers() *handlers.Handlers {
	return d.h
}

// Dispatch executes a request and returns its result payload or an error.
// ctx is cancelled if the server sends rpc_cancel for this request id.
func (d *Dispatcher) Dispatch(
	ctx context.Context,
	method string,
	params map[string]any,
	stream handlers.StreamFunc,
) (any, error) {
	switch method {
	case protocol.MethodSystemPing:
		return map[string]any{"ok": true}, nil
	case protocol.MethodEditorCapabilities, protocol.MethodEditorStageOpen,
		protocol.MethodEditorStageAppend, protocol.MethodEditorStageSeal,
		protocol.MethodEditorStageAbort, protocol.MethodEditorQuery:
		return d.h.EditorDispatch(ctx, method, params)
	case protocol.MethodEditorApply:
		var req EditorApplyRequest
		if err := decodeEditorParams(params, &req); err != nil {
			return nil, err
		}
		if err := d.editorReads.bind(req.Identity); err != nil {
			return nil, err
		}
		return d.h.EditorDispatch(ctx, method, params)
	case protocol.MethodEditorReadOpen:
		var req EditorRawReadPreflight
		if err := decodeEditorParams(params, &req); err != nil {
			return nil, err
		}
		return d.editorReads.open(ctx, req)
	case protocol.MethodEditorReadChunk:
		var req EditorRawReadChunkRequest
		if err := decodeEditorParams(params, &req); err != nil {
			id, _ := params["readId"].(string)
			d.editorReads.closeRead(EditorRawReadClose{ReadID: id, Abort: true})
			return nil, err
		}
		return d.editorReads.chunk(ctx, req)
	case protocol.MethodEditorReadClose:
		var req EditorRawReadClose
		if err := decodeEditorParams(params, &req); err != nil {
			return nil, err
		}
		return d.editorReads.closeRead(req)
	case protocol.MethodFsStat:
		return d.h.FsStat(params)
	case protocol.MethodFsExists:
		return d.h.FsExists(params)
	case protocol.MethodFsRead:
		return d.h.FsReadContext(ctx, params)
	case protocol.MethodFsReadLines:
		return d.h.FsReadLines(ctx, params)
	case protocol.MethodFsWrite:
		return d.h.FsWriteContext(ctx, params)
	case protocol.MethodFsWriteConditional:
		return d.h.FsWriteConditional(ctx, params)
	case protocol.MethodFsRemove:
		return d.h.FsRemoveContext(ctx, params)
	case protocol.MethodFsMkdirp:
		return d.h.FsMkdirp(params)
	case protocol.MethodFsMkdirExclusive:
		return d.h.FsMkdirExclusive(ctx, params)
	case protocol.MethodFsList:
		return d.h.FsList(params)
	case protocol.MethodGlob:
		return d.h.GlobContext(ctx, params)
	case protocol.MethodGrep:
		return d.h.Grep(params)
	case protocol.MethodExecStart:
		return d.h.ExecStart(ctx, params, stream)
	case protocol.MethodGitStatus:
		return d.h.GitStatus(params)
	case protocol.MethodGitDiff:
		return d.h.GitDiff(params)
	case protocol.MethodGitWorkspace:
		return d.h.GitWorkspace(ctx, params)
	case protocol.MethodPtyOpen:
		return d.h.PtyOpen(ctx, params, stream)
	case protocol.MethodPtyWrite:
		return d.h.PtyWrite(params)
	case protocol.MethodPtyResize:
		return d.h.PtyResize(params)
	case protocol.MethodPtyKill:
		return d.h.PtyKill(params)
	case protocol.MethodSessionOpen:
		return d.h.SessionOpen(params)
	case protocol.MethodSessionAttach:
		return d.h.SessionAttach(ctx, params, stream)
	case protocol.MethodSessionWrite:
		return d.h.SessionWrite(params)
	case protocol.MethodSessionResize:
		return d.h.SessionResize(params)
	case protocol.MethodSessionKill:
		return d.h.SessionKill(params)
	case protocol.MethodSessionInfo:
		return d.h.SessionInfo(params)
	case protocol.MethodSessionList:
		return d.h.SessionList(params)
	case protocol.MethodSessionRelease:
		return d.h.SessionRelease(params)
	case protocol.MethodExecutorReexec:
		return d.h.ExecutorReexec(params)
	case protocol.MethodExecutorDrain:
		return d.h.ExecutorDrain(params)
	case protocol.MethodExecutorProxyEnv:
		return d.h.ExecutorProxyEnv(params)
	case protocol.MethodExecutorUpgradeBegin:
		return d.h.ExecutorUpgradeBegin(params)
	case protocol.MethodExecutorUpgradeChunk:
		return d.h.ExecutorUpgradeChunk(params)
	case protocol.MethodExecutorUpgradeCommit:
		return d.h.ExecutorUpgradeCommit(params)
	case protocol.MethodTransferStat:
		return d.h.TransferStat(params)
	case protocol.MethodTransferBegin:
		if d.transfers == nil {
			return nil, fmt.Errorf("transfers not available")
		}
		return d.transfers.Begin(ctx, params)
	case protocol.MethodTransferAck:
		if d.transfers == nil {
			return nil, fmt.Errorf("transfers not available")
		}
		return d.transfers.Ack(params)
	case protocol.MethodTransferComplete:
		if d.transfers == nil {
			return nil, fmt.Errorf("transfers not available")
		}
		return d.transfers.Complete(ctx, params)
	case protocol.MethodTransferAbort:
		if d.transfers == nil {
			return nil, fmt.Errorf("transfers not available")
		}
		return d.transfers.Abort(params)
	default:
		return nil, fmt.Errorf("unknown method: %s", method)
	}
}
