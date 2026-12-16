/**
 * Editor provider (`editor.*`) method names and features. The request and result
 * shapes are the editor provider contracts in shared/editor-provider-contracts.ts,
 * mirrored by executor/internal/rpc/editor_contracts.go and pinned by a shared
 * golden fixture; this module only names the methods and features.
 */

/** Bounded raw reads through `editor.read.open/chunk/close`. */
export const FEATURE_EDITOR_RAW_READ_V1 = "editor.raw-read.v1";
/** Staged, durable writes through `editor.stage.*` and `editor.apply`. */
export const FEATURE_EDITOR_DURABLE_WRITE_V1 = "editor.durable-write.v1";
/** A new writer must negotiate actual target-queue ownership, not legacy persistent fences. */
export const FEATURE_EDITOR_TARGET_QUEUE_V1 = "editor.target-queue.v1";

export const EDITOR_FEATURES = {
	FeatureEditorRawReadV1: FEATURE_EDITOR_RAW_READ_V1,
	FeatureEditorDurableWriteV1: FEATURE_EDITOR_DURABLE_WRITE_V1,
	FeatureEditorTargetQueueV1: FEATURE_EDITOR_TARGET_QUEUE_V1,
} as const;

/** Shapes live in shared/editor-provider-contracts.ts. */
export const EDITOR_METHODS = {
	"editor.capabilities": { goName: "MethodEditorCapabilities" },
	"editor.stage.open": { goName: "MethodEditorStageOpen" },
	"editor.stage.append": { goName: "MethodEditorStageAppend" },
	"editor.stage.seal": { goName: "MethodEditorStageSeal" },
	"editor.stage.abort": { goName: "MethodEditorStageAbort" },
	"editor.apply": { goName: "MethodEditorApply" },
	"editor.query": { goName: "MethodEditorQuery" },
	"editor.read.open": { goName: "MethodEditorReadOpen" },
	"editor.read.chunk": { goName: "MethodEditorReadChunk" },
	"editor.read.close": { goName: "MethodEditorReadClose" },
} as const;
