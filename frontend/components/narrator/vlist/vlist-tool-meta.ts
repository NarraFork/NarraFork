/**
 * vlist-tool-meta.ts — Pure, DOM-free derivation of the per-row TOOL metadata the
 * vlist interaction menu needs for its card-specific (command-style) items.
 *
 * The generic message actions (fork / rollback / delete / compact / askInPassing)
 * are built by vlist-row-actions.ts from the panel handlers. This module supplies
 * the extra facts that only the raw tool call carries, and which the pretext spec
 * deliberately does not (the layout spec only keeps height-relevant fields):
 *
 *   - subagent card  → the child narrator id ("open full session"),
 *                      background/terminal state (detach / cancel background)
 *   - tool call      → Await({type:"agent"}) target + resolved narrator id
 *                      ("view subagent session"), file path (copy path /
 *                      view file), Read-ness
 *
 * Mirrors the chunked path's derivations 1:1:
 *   SubagentCard.tsx:237      subagentNarratorId = activity?.subagentNarratorId
 *   SubagentCard.tsx:271      isBackground = input.background || run_in_background
 *   ToolCallCard.tsx:3482     getAwaitAgentTargetId
 *   ToolCallCard.tsx:3494     getAwaitAgentNarratorId
 *   ToolCallCard.tsx:5714     fileMenuPath = FILE_TOOLS.has(name) ? path : ""
 *
 * Keyed by toolUseId, because a vlist row resolves to a `tc-{toolUseId}` /
 * `sa-{toolUseId}` selection blockId (see vlist-block-target.ts) rather than to a
 * (messageId, blockIndex) pair.
 */

import type { FileTarget } from "@shared/file-reference";
import { messageBody } from "@shared/narrator-blocks/message-blocks";
import { extractField, isTruncated, resolveDisplayText } from "@shared/pretext-layout/tool-detail";
import { agentCardSessionId, readAgentLaunchReceipt } from "@shared/subagent-result-text";
import { scriptCallBlocks } from "../message/script-call-blocks";
import type { ContentBlock, NarratorMsg } from "../narrator-panel-types";
import { isRunningForegroundBash } from "../tool-call/tool-display";
import { toolExecutionFallback, toolFileTarget } from "../tool-call/tool-file-target";
import { firstPopulatedInput } from "../tool-call/tool-input";
import { runningSendTargetNarratorId } from "../trace/trace-row-identity";
import { toolOccurrences } from "./vlist-tool-occurrence";

/** Tools whose input carries a file path worth offering in the menu. */
const FILE_TOOLS = new Set(["Read", "Write", "Edit"]);

/** Same key order as tool-display.ts's getFilePath (file_path → filePath → path). */
function readFilePath(input: unknown): string {
	return extractField(input, "file_path", "filePath", "path");
}

/** Terminal tool-call statuses (no longer running → no detach/cancel). */
const TERMINAL_STATUSES = new Set(["success", "fail", "error", "cancelled"]);

const SUBAGENT_ID_TAG_RE = /<subagent_id>([^<]+)<\/subagent_id>/;

/** The exact questions created by ONE Ask, never its shared task/group block. */
export interface OutlineAskSource {
	questionRootIds: readonly string[];
	questionIds: readonly string[];
}

/** Per-row tool facts consumed by VListRowInteraction's menu gating. */
export interface VListToolMeta {
	/** Occurrence owner of question and outline slots. */
	toolCallId?: string;
	messageId?: string;
	ambiguous?: boolean;
	/** Exact owning tool use id, needed for live Bash detachment. */
	toolUseId?: string;
	/** Only executing/running foreground Bash commands, excluding stop calls. */
	isRunningBash?: boolean;
	/** Raw tool name (e.g. "Read", "Await", "Agent"). */
	toolName?: string;
	/** Successful question-creating Ask; absent for legacy/malformed results. */
	outlineAsk?: OutlineAskSource;
	/** Subagent card: the child narrator id, when the activity summary knows it. */
	subagentNarratorId?: string;
	/** Active Await({type:"question"}): the inbox question id. */
	awaitQuestionId?: string;
	/** Message seq of the tool_use that owns awaitQuestionId (latest wait wins). */
	awaitQuestionSeq?: number;
	/** Await({type:"agent"}): the requested target id (id | alias | narratorId). */
	awaitAgentTargetId?: string;
	/** Await({type:"agent"}): the resolved child narrator id, when known. */
	awaitAgentNarratorId?: string;
	/** Send: the addressed narrator id, when the call had exactly one target. */
	sendTargetNarratorId?: string;
	/** File-oriented tools: the input file path (copy path / view file). */
	filePath?: string;
	/** Frozen tool execution target; absent history must not inherit current context. */
	fileTarget?: FileTarget;
	fileNarratorId?: string;
	/** Read tool → offers the authorized file viewer action. */
	isReadTool?: boolean;
	/**
	 * Any file-oriented tool (Read / Write / Edit) with a path → the file can be
	 * opened in a dock panel, which reads the CURRENT on-disk content.
	 */
	isFileTool?: boolean;
	/** Subagent launched in background mode (Agent/Send `background`). */
	isBackground?: boolean;
	/** Tool call reached a terminal status. */
	isTerminal?: boolean;
	/** Result message id — used as the `scrollTo` target when jumping. */
	resultMessageId?: string;
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !isTruncated(value)
		? (value as Record<string, unknown>)
		: {};
}

function nonEmpty(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

/** Extract `<subagent_id>…</subagent_id>` from a tool result body. */
export function readSubagentIdTag(text: string): string | undefined {
	return nonEmpty(text.match(SUBAGENT_ID_TAG_RE)?.[1]);
}

/**
 * Server-derived child narrator id for a RUNNING Await-agent call.
 *
 * A wait in flight has no output yet, so none of the persisted sources exist; the
 * server resolves the selector and ships the answer in this field (see
 * `AWAIT_AGENT_RESOLVED_FIELD` in server/services/narrator-messages.ts for why it
 * is kept out of `metadata`).
 */
const AWAIT_AGENT_RESOLVED_FIELD = "_awaitAgentNarratorId";

/**
 * The `_metadata` bag a tool call may carry either on its output or on itself.
 * Mirrors ToolCallCard's `toolCall.outputJson?._metadata ?? toolCall._metadata`.
 */
function readMetadata(block: ContentBlock): Record<string, unknown> {
	const record = block as unknown as Record<string, unknown>;
	return asRecord(
		asRecord(record.output)._metadata ?? asRecord(record.outputJson)._metadata ?? record._metadata,
	);
}

/**
 * The Await target id when (and only when) this is an `Await({type:"agent"})`
 * call. Any other await type (bash / task) has no subagent session to open.
 */
export function deriveAwaitAgentTargetId(
	toolName: string | undefined,
	input: unknown,
	metadata: Record<string, unknown>,
): string | undefined {
	if (toolName !== "Await") return undefined;
	const awaitType = extractField(input, "type") || nonEmpty(metadata.awaitType) || "";
	if (awaitType !== "agent") return undefined;
	return nonEmpty(extractField(input, "id") || nonEmpty(metadata.targetId) || "");
}

/**
 * Reserved selectors a subagent uses to address its parent. Mirrors
 * `PARENT_SELECTORS` (server/services/agent-communication.ts).
 *
 * Checked against BOTH fields, because the two carry it in different shapes:
 *
 *  - `id` holds a raw selector only on the mixed-target rejection path, which
 *    echoes the selectors back instead of resolved ids.
 *  - `label` holds it on a SUCCESSFUL parent report: `tryRouteToParent` labels the
 *    target with the selector the model typed while `id` is the parent's real
 *    narrator id. That id is the only reason the label has to be consulted at all
 *    (see `deriveSendTargetNarratorId`).
 */
const RESERVED_SEND_SELECTORS = new Set(["parent", "main", "@parent", "@main"]);

function isReservedSendSelector(value: unknown): boolean {
	return typeof value === "string" && RESERVED_SEND_SELECTORS.has(value.trim().toLowerCase());
}

/**
 * `Send` → the narrator id whose session the card can open.
 *
 * Send's `metadata.targets[]` is the only place this fact lives: a Send does not
 * create child messages, so `_subagentActivity` (a join on `parentToolUseId`) is
 * empty for it — 628 of 649 Send calls in a real database. Without reading the
 * targets, "view session" is hidden on every Send card even though the tool
 * layer deliberately kept the REAL id there for exactly this purpose (see
 * `SendTargetResult.id`).
 *
 * Only a SINGLE-target Send resolves. A fan-out Send addresses several sessions
 * and one menu item cannot say which — the same reason an ambiguous Await
 * selector resolves to nothing rather than guessing (`resolveAgainstRoster`).
 * This also excludes the mixed parent/sibling rejection path, which is the one
 * shape whose `id` holds a raw selector rather than a narrator id (it always has
 * ≥2 targets, since "mixed" requires both kinds).
 *
 * ⚠️ A report to the PARENT resolves to nothing even though its `id` is a perfectly
 * valid narrator id. The affordance this feeds opens a SUBAGENT session panel
 * (`openSubagentPanel` → `SubagentSessionPanelContent`), which titles an untitled
 * narrator "Subagent" and files it under subagent recent tabs. Pointing that at a
 * primary narrator misrepresents what the reader is looking at, and nothing would
 * report the mismatch. The parent's own session is reachable from the subagent
 * panel's own header, which is the honest route.
 */
export function deriveSendTargetNarratorId(
	toolName: string | undefined,
	metadata: Record<string, unknown>,
	input?: unknown,
	resolved?: unknown,
): string | undefined {
	const isTeamSend = toolName === "TeamStatus" && asRecord(input).action === "send";
	if (toolName !== "Send" && !isTeamSend) return undefined;
	const targets = metadata.targets;
	if (targets === undefined) return runningSendTargetNarratorId(input, resolved);
	if (!Array.isArray(targets) || targets.length !== 1) return undefined;
	const target = asRecord(targets[0]);
	if (isReservedSendSelector(target.label)) return undefined;
	const id = nonEmpty(target.id);
	if (!id || isReservedSendSelector(id)) return undefined;
	return id;
}

/**
 * The resolved child narrator id for an Await-agent call, when discoverable.
 *
 * Order matters: the tool's OWN returned metadata is authoritative and wins, then
 * the `<subagent_id>` tag in its output, and only then the server's live
 * resolution of the selector — which is the only source that exists while the wait
 * is still running.
 *
 * ⚠️ The tag is wider than the card's identity row: it holds a LABEL (a valid
 * selector), not the real narrator id. A legacy row whose metadata lacks the id
 * (predating its introduction) still offers the menu jump through this fallback,
 * but its card shows no identity row — classifyAwait deliberately refuses the tag,
 * since printing a selector as if it were the id would mislead copy-paste.
 */
export function deriveAwaitAgentNarratorId(
	block: ContentBlock,
	metadata: Record<string, unknown>,
): string | undefined {
	const fromMetadata = nonEmpty(metadata.subagentId) ?? nonEmpty(metadata.resolvedId);
	if (fromMetadata) return fromMetadata;
	const record = block as unknown as Record<string, unknown>;
	const output = resolveDisplayText(record.output ?? record.outputJson);
	const fromTag = output ? readSubagentIdTag(output) : undefined;
	if (fromTag) return fromTag;
	return nonEmpty(record[AWAIT_AGENT_RESOLVED_FIELD]);
}

/** Fail closed when an old result cannot identify precisely this call's questions. */
export function deriveOutlineAskSource(
	toolName: string | undefined,
	status: string | undefined,
	input: Record<string, unknown>,
	metadata: Record<string, unknown>,
): OutlineAskSource | undefined {
	if (
		toolName !== "Ask" ||
		(status !== "success" && status !== "completed") ||
		"withdraw" in input ||
		"answered" in input ||
		!Array.isArray(input.questions) ||
		input.questions.length === 0 ||
		!Array.isArray(metadata.blockIds)
	)
		return undefined;
	const ids = metadata.blockIds;
	if (!ids.every((id): id is string => typeof id === "string" && id.trim().length > 0))
		return undefined;
	if (new Set(ids).size !== ids.length) return undefined;
	const questionRootIds: string[] = [];
	let offset = 0;
	for (const question of input.questions) {
		const q = asRecord(question);
		if (typeof q.question !== "string" || !q.question.trim()) return undefined;
		if (q.items != null && !Array.isArray(q.items)) return undefined;
		const rootId = ids[offset];
		if (!rootId) return undefined;
		questionRootIds.push(rootId);
		// The server writes each parent immediately followed by its child questions.
		offset += 1 + (Array.isArray(q.items) ? q.items.length : 0);
	}
	if (offset !== ids.length) return undefined;
	return { questionRootIds, questionIds: ids };
}

/** Derive the tool meta for one `tool_use` content block. */
export function deriveToolMeta(block: ContentBlock): VListToolMeta | null {
	if (block.type !== "tool_use") return null;
	const record = block as unknown as Record<string, unknown>;
	const toolName = nonEmpty(block.name) ?? nonEmpty(record.toolName);
	// Same rule as the card's own input fallback: an EMPTY `inputJson` (a streaming
	// placeholder, or a history block that carries only `input`) must not hide the
	// block's real arguments — `??` would stop on `{}` and the menu would lose Copy
	// path / Open in panel for a call the card itself can name (issue #743).
	const input = firstPopulatedInput(record.inputJson, record.input);
	const inputRecord = asRecord(input);
	const metadata = readMetadata(block);
	const activity = asRecord(record._subagentActivity);

	const filePath = toolName && FILE_TOOLS.has(toolName) ? readFilePath(input) : "";
	const status = nonEmpty(record.status);

	const meta: VListToolMeta = {};
	if (toolName) meta.toolName = toolName;
	const outlineAsk = deriveOutlineAskSource(toolName, status, inputRecord, metadata);
	if (outlineAsk) meta.outlineAsk = outlineAsk;
	const toolUseId = nonEmpty(record.id) ?? nonEmpty(record.toolUseId);
	if (toolUseId) meta.toolUseId = toolUseId;
	if (isRunningForegroundBash(toolName, inputRecord, status, metadata)) meta.isRunningBash = true;
	if (
		toolName === "Await" &&
		inputRecord.type === "question" &&
		(status === "running" || status === "executing")
	) {
		meta.awaitQuestionId = nonEmpty(inputRecord.id);
		const seq = record.seq ?? record.messageSeq;
		if (typeof seq === "number" && Number.isFinite(seq)) meta.awaitQuestionSeq = seq;
	}
	const subagentNarratorId =
		toolName === "Agent" || toolName === "Task"
			? agentCardSessionId(
					activity.subagentNarratorId,
					metadata,
					readAgentLaunchReceipt(record.output ?? record.outputJson),
				)
			: nonEmpty(activity.subagentNarratorId);
	if (subagentNarratorId) meta.subagentNarratorId = subagentNarratorId;
	const awaitTargetId = deriveAwaitAgentTargetId(toolName, input, metadata);
	if (awaitTargetId) {
		meta.awaitAgentTargetId = awaitTargetId;
		const awaitNarratorId = deriveAwaitAgentNarratorId(block, metadata);
		if (awaitNarratorId) meta.awaitAgentNarratorId = awaitNarratorId;
	}
	const sendTargetNarratorId = deriveSendTargetNarratorId(
		toolName,
		metadata,
		input,
		(record.output ?? record.outputJson) == null ? record[AWAIT_AGENT_RESOLVED_FIELD] : undefined,
	);
	if (sendTargetNarratorId) meta.sendTargetNarratorId = sendTargetNarratorId;
	if (filePath) {
		meta.filePath = filePath;
		const target = toolFileTarget(block, filePath);
		if (target) meta.fileTarget = target;
		meta.isFileTool = true;
		if (toolName === "Read") meta.isReadTool = true;
	}
	if (inputRecord.background === true || inputRecord.run_in_background === true) {
		meta.isBackground = true;
	}
	if (status && TERMINAL_STATUSES.has(status)) meta.isTerminal = true;
	const resultMessageId = nonEmpty(record.resultMessageId);
	if (resultMessageId) meta.resultMessageId = resultMessageId;
	return meta;
}

/**
 * Build the `toolUseId → VListToolMeta` lookup for a flat message list. Rows
 * without a tool call are absent; the interaction layer then renders only the
 * generic message menu (parity with the chunked path).
 */
export function buildToolMetaIndex(messages: readonly NarratorMsg[]): Map<string, VListToolMeta> {
	const index = new Map<string, VListToolMeta>();
	for (const msg of messages) {
		const body = messageBody(msg);
		if (!body.length) continue;
		const calls = new Map<number, NonNullable<NarratorMsg["toolCalls"]>[number]>();
		if (msg.toolCalls?.length) {
			for (const entries of toolOccurrences(msg).values()) {
				for (const entry of entries)
					if (entry.call && entry.elementIndex != null) calls.set(entry.elementIndex, entry.call);
			}
		}
		for (const [indexInMessage, raw] of body.entries()) {
			if (!raw || typeof raw !== "object" || raw.type !== "tool_use") continue;
			const toolUseId = typeof raw.id === "string" ? raw.id : undefined;
			if (!toolUseId) continue;
			const call = calls.get(indexInMessage);
			const execution = toolExecutionFallback(raw, call);
			// Non-file live lifecycle projections do not grant file identity. Keep
			// their existing input/status updates when streaming blocks lack row refs.
			const liveNonFileCall =
				call &&
				!FILE_TOOLS.has(call.toolName ?? raw.name ?? "") &&
				raw.tcId == null &&
				raw.executionAttempt == null;
			const meta = deriveToolMeta({
				...raw,
				executionDeviceId: raw.executionDeviceId ?? execution?.executionDeviceId,
				executionCwd: raw.executionCwd ?? execution?.executionCwd,
				resolvedFilePath: raw.resolvedFilePath ?? execution?.resolvedFilePath,
				executionTarget: raw.executionTarget ?? execution?.executionTarget,
				// Streaming blocks may still carry empty input and no lifecycle status.
				// The matching tool-call record is the authoritative live projection.
				...(call && (execution || liveNonFileCall)
					? {
							name: call.toolName,
							// 与 message-segments 同一条规则：空对象不算「有值」，否则一份退化成
							// `{}` 的调用会把 raw 块里真实的入参盖掉（issue #743）。
							input: firstPopulatedInput(call.inputJson, raw.input),
							inputJson: firstPopulatedInput(call.inputJson, raw.inputJson),
							status: call.status,
							...(call.toolName === "Ask" || call.toolName === "Agent" || call.toolName === "Task"
								? {
										outputJson: call.outputJson ?? raw.outputJson,
										_metadata: asRecord(call)._metadata ?? raw._metadata,
									}
								: {}),
						}
					: {}),
				seq: typeof raw.seq === "number" ? raw.seq : msg.seq,
			} as ContentBlock);
			if (meta) {
				meta.messageId = msg.id;
				meta.toolCallId = raw.tcId ?? call?.id;
				if (index.has(toolUseId)) meta.ambiguous = true;
				if (meta.fileTarget) meta.fileNarratorId = msg.narratorId;
				index.set(toolUseId, meta);
			}
			for (const call of scriptCallBlocks(msg, raw.tcId)) {
				const callMeta = call.id ? deriveToolMeta({ ...call, seq: msg.seq }) : undefined;
				if (!call.id || !callMeta) continue;
				callMeta.messageId = msg.id;
				callMeta.toolCallId = call.tcId;
				// The script waits for its command; a detached one would leave it without a result.
				callMeta.isRunningBash = undefined;
				if (callMeta.fileTarget) callMeta.fileNarratorId = msg.narratorId;
				index.set(call.id, callMeta);
			}
		}
	}
	return index;
}
