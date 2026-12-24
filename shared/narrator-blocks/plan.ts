/**
 * plan.ts — the block rows an envelope's stored content and ledger call for
 * (docs/BLOCK_STORAGE-DESIGN.md §4.1, §4.6).
 *
 * The store's sync and the backfill job both turn an envelope into the same rows: the
 * store on the main thread for the one envelope it just wrote, the backfill in a
 * read-only worker for a slice of old envelopes. Planning is pure, so both run this one
 * function and only differ in how they write the result.
 */

import { isBrokenToolOutput, outputToText, toolOutputImages } from "../agent-protocol/tool-output";
import { isClearedToolOutput, isHistoryClearedElement } from "../storage-retention";
import { type DecodableMessage, INTERNAL_READ_TOOL_USE_PREFIX } from "./decode";
import { type BlockDraft, splitEnvelope } from "./storage";
import type { CanonicalBlock } from "./types";

/** A stored ledger attempt, as read from `narrator_tool_calls`. */
export interface PlanLedgerRow {
	toolUseId: string;
	toolName: string;
	inputJson: string | null;
	outputJson: string | null;
	status: string;
}

/** An envelope's stored columns, with its content already parsed. */
export type PlanEnvelope = Omit<DecodableMessage, "contentJson" | "toolCalls"> & {
	contentJson: unknown[];
};

export interface PlannedBlock {
	draft: BlockDraft;
	/** `payload` and `state` as stored. */
	payload: string;
	state: string | null;
	/** Characters this block puts in front of the model. */
	modelChars: number;
	byteSize: number;
	/** The adopted ledger output of a tool block, when it has one. */
	output: unknown;
}

export function parseStored(value: string | null): unknown {
	if (value === null) return null;
	try {
		return JSON.parse(value);
	} catch {
		return value;
	}
}

/**
 * The attempt the model sees per tool use: the newest one. `rows` are a message's
 * non-internal ledger rows in (tool_use_id, execution_attempt, created_at, id) order.
 */
export function adoptedLedger<T extends Pick<PlanLedgerRow, "toolUseId">>(rows: readonly T[]): T[] {
	const latest = new Map<string, T>();
	for (const row of rows) {
		if (row.toolUseId.startsWith(INTERNAL_READ_TOOL_USE_PREFIX)) continue;
		latest.set(row.toolUseId, row);
	}
	return [...latest.values()];
}

function modelChars(block: CanonicalBlock | null): number {
	if (!block) return 0;
	switch (block.kind) {
		case "input":
		case "context":
			return block.modelText?.length ?? 0;
		case "output":
		case "reasoning":
			return block.payload.parts.reduce(
				(sum, part) => sum + (part.type === "text" ? part.text.length : 0),
				0,
			);
		case "tool":
			return JSON.stringify(block.payload.input ?? null).length;
	}
}

const INDEX_RESULT_CHARS = 64 * 1024;
/** Characters of a tool block's input JSON the index keeps: names, paths, commands, patterns. */
const INDEX_INPUT_CHARS = 2 * 1024;
/**
 * Tools whose result is file content already on disk (and in the next Read): their input is
 * indexed, their result is not. Read, Grep, Glob and StructView results were most of the
 * index text on real databases.
 */
const UNINDEXED_RESULT_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Glob", "StructView"]);

/**
 * Version of {@link blockIndexText}'s rules. The store writes the current rules; existing
 * entries follow once the block index rewrite job (`block-index-rewrite.ts`) has gone over
 * every block, which it does once per version.
 *
 * 2: reasoning is not indexed, a tool's input JSON is cut to {@link INDEX_INPUT_CHARS}, and
 *    the results of {@link UNINDEXED_RESULT_TOOLS} are left out.
 */
export const BLOCK_INDEX_TEXT_VERSION = 2;

/**
 * The text a block is found by (§4.6). The reindex job only fills entries the index lacks,
 * trusting the ones the store wrote; a change to this text bumps
 * {@link BLOCK_INDEX_TEXT_VERSION}, and the rewrite job brings existing entries along.
 */
export function blockIndexText(block: CanonicalBlock | null, adoptedOutput?: unknown): string {
	if (
		!block ||
		(block.kind === "tool" && (block.payload.payloadCleared || isClearedToolOutput(adoptedOutput)))
	)
		return "";
	if (block.kind === "context" && isHistoryClearedElement(block.payload.body)) return "";
	switch (block.kind) {
		case "input":
		case "context":
			if (block.modelText) return block.modelText;
			if (block.kind === "context") {
				const body = block.payload.body;
				return [body?.title, body?.text, body?.message, body?.summary]
					.filter((value): value is string => typeof value === "string")
					.join("\n");
			}
			return block.payload.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
		case "output":
			return block.payload.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
		case "reasoning":
			return "";
		case "tool": {
			const result =
				adoptedOutput === undefined || UNINDEXED_RESULT_TOOLS.has(block.subtype)
					? ""
					: outputToText(adoptedOutput).slice(0, INDEX_RESULT_CHARS);
			return [
				block.subtype,
				JSON.stringify(block.payload.input ?? null).slice(0, INDEX_INPUT_CHARS),
				result,
			]
				.filter(Boolean)
				.join("\n");
		}
	}
}

/** Uploads and images a block references, by role (§4.1). */
export function blockAssets(
	draft: BlockDraft,
	adoptedOutput: unknown,
): Array<[assetId: string, role: string]> {
	const assets: Array<[string, string]> = [];
	if (
		draft.payload.raw.some(isHistoryClearedElement) ||
		(draft.canonical?.kind === "tool" && draft.canonical.payload.payloadCleared) ||
		isClearedToolOutput(adoptedOutput)
	)
		return assets;
	for (const element of draft.payload.raw) {
		if (!element || typeof element !== "object") continue;
		const raw = element as Record<string, unknown>;
		if (raw.type === "tool_loaded" && typeof raw.definitionSnapshotRef === "string")
			assets.push([raw.definitionSnapshotRef, "epoch_snapshot"]);
		if (raw.type === "context_update" && typeof raw.snapshotRef === "string")
			assets.push([raw.snapshotRef, "epoch_snapshot"]);
		const epoch = raw.epoch;
		if (epoch && typeof epoch === "object") {
			const prefix = (epoch as Record<string, unknown>).prefix;
			if (prefix && typeof prefix === "object") {
				const refs = prefix as Record<string, unknown>;
				for (const hash of [refs.contract, refs.tools])
					if (typeof hash === "string") assets.push([hash, "epoch_snapshot"]);
				if (Array.isArray(refs.parts))
					for (const part of refs.parts)
						if (part && typeof part.hash === "string") assets.push([part.hash, "epoch_snapshot"]);
			}
		}
		if (raw.type === "image" && typeof raw.imageId === "string")
			assets.push([raw.imageId, "input_image"]);
		else if (raw.type === "text_file" && typeof raw.fileId === "string")
			assets.push([raw.fileId, "input_file"]);
		else if (raw.type === "image_generation" && typeof raw.savedPath === "string")
			assets.push([raw.savedPath, "output_image"]);
	}
	if (draft.kind === "tool" && !isBrokenToolOutput(adoptedOutput))
		for (const image of toolOutputImages(adoptedOutput)) assets.push([image.imageId, "tool_image"]);
	return [...new Map(assets.map((asset) => [asset[0], asset])).values()];
}

/**
 * The blocks an envelope's content and adopted ledger split into, with each call's stored
 * result, before any of them is serialized: what `planEnvelopeBlocks` plans, block by block.
 */
export function splitPlannedEnvelope(
	envelope: PlanEnvelope,
	ledger: readonly PlanLedgerRow[],
	options: { streaming?: boolean } = {},
): { drafts: BlockDraft[]; outputs: ReadonlyMap<string, unknown> } {
	const outputs = new Map(ledger.map((call) => [call.toolUseId, parseStored(call.outputJson)]));
	const drafts = splitEnvelope(
		{
			...envelope,
			toolCalls: ledger.map((call) => ({
				toolUseId: call.toolUseId,
				toolName: call.toolName,
				inputJson: parseStored(call.inputJson),
				outputJson: parseStored(call.outputJson),
				status: call.status,
			})),
		},
		{ streaming: options.streaming },
	).blocks;
	return { drafts, outputs };
}

/** One block as stored: its draft serialized, sized and counted. */
export function planBlock(draft: BlockDraft, outputs: ReadonlyMap<string, unknown>): PlannedBlock {
	const payload = JSON.stringify(draft.payload);
	const state = draft.state === null ? null : JSON.stringify(draft.state);
	return {
		draft,
		payload,
		state,
		modelChars: modelChars(draft.canonical),
		byteSize: utf8Bytes(payload) + utf8Bytes(state ?? "") + utf8Bytes(draft.modelText ?? ""),
		output: draft.wireId ? outputs.get(draft.wireId) : undefined,
	};
}

/**
 * The rows an envelope's content and adopted ledger call for, in ordinal order, with the
 * envelope's `body_bytes` (the sum of their stored sizes).
 */
export function planEnvelopeBlocks(
	envelope: PlanEnvelope,
	ledger: readonly PlanLedgerRow[],
	options: { streaming?: boolean } = {},
): { blocks: PlannedBlock[]; bodyBytes: number } {
	const { drafts, outputs } = splitPlannedEnvelope(envelope, ledger, options);
	let bodyBytes = 0;
	const blocks = drafts.map((draft) => {
		const block = planBlock(draft, outputs);
		bodyBytes += block.byteSize;
		return block;
	});
	return { blocks, bodyBytes };
}

function utf8Bytes(text: string): number {
	return text ? Buffer.byteLength(text) : 0;
}
