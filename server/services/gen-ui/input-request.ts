import { isDeepStrictEqual } from "node:util";
import { activeDatabaseBackend, db, postgresRuntime } from "@server/db";
import {
	narratorQuestions,
	narrators,
	narratorToolCalls,
	narratorToolOutputs,
	users,
} from "@server/db/schema";
import { readDbAll, readQueryFirst } from "@server/db/worker-read";
import type { ToolContext } from "@server/lib/agent/types";
import { AppError } from "@server/lib/errors";
import { eventBus } from "@server/lib/event-bus";
import { generateId } from "@server/lib/id";
import type { Locale } from "@server/lib/prompt-i18n";
import { type CanvasLocator, type CanvasRef, isCanvasId, isCanvasRef } from "@shared/canvas";
import {
	GEN_UI_ENTRY,
	type GenUiFileReference,
	readGenUiFileReference,
} from "@shared/gen-ui-files";
import type {
	GenUiRequestDefinition,
	GenUiRequestDetail,
	GenUiRequestReceipt,
	GenUiRequestSubmission,
} from "@shared/gen-ui-request";
import { CANVAS_TOOL_NAME, CANVAS_TOOL_NAMES } from "@shared/gen-ui-tool-policy";
import type { CanvasMessageOrigin } from "@shared/message-origin";
import { QUESTION_ANSWER_MAX_BYTES, QUESTION_SNAPSHOT_MAX_BYTES } from "@shared/question-protocol";
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { assertRuntimeCanAskQuestion, runtimePolicyForContext } from "../agent-runtime/policy";
import type { PgRuntimeTx } from "../agent-runtime/postgres-runtime-queue";
import { notifyHumanAttentionChanged } from "../human-attention-events";
import {
	assertNarratorCanAskQuestion,
	commitInputRequest,
	parseQuestionExecutionPrincipal,
} from "../narrator-question-service";
import { getNarratorMessageRefsPort } from "../narrator-refs/store";
import { isOutlineEnabled } from "../outline/feature";
import { bindPlaceholders, grantPrincipalText, narratorWritableText } from "../read/acl-sql";
import { recordTeamPersonDecision } from "../teams/team-decisions";
import {
	canvasResourceKey,
	getCanvasById,
	markupResourceKey,
	resolveCanvasArtifact,
} from "./canvas-identity";
import { buildGenUiPreview } from "./preview";
import { canvasRoot, sharesCanvasTree, visibleCanvasCall } from "./receipt";
import {
	type CanvasRequestDefinition,
	validateCanvasRequestDefinition,
	validateGenUiRequestAnswer,
	validateGenUiRequestDefinition,
} from "./request-definition";

const missing = () => new AppError("Input request not found", 404, "UI_REQUEST_NOT_FOUND");
const conflict = () => new AppError("This input request has changed", 409, "UI_REQUEST_CHANGED");

/** Receipt placement and startup recovery must use the same store as the claim. */
export function assertInputRequestBackend() {
	if (activeDatabaseBackend !== "sqlite" || getNarratorMessageRefsPort())
		throw new AppError(
			"Input delivery is not available on this backend",
			503,
			"UI_REQUEST_UNAVAILABLE",
		);
}

type Actor = { narratorId: string; userId: string; signal?: AbortSignal };
type Lookup = Actor & { requestId: string };
type Row = typeof narratorQuestions.$inferSelect;
type Reader = Pick<typeof db, "select">;

// Shared by the synchronous SQLite write barrier and PostgreSQL message admission.
function canDrive(userId: string) {
	const writable = bindPlaceholders(narratorWritableText("narrators"), userId);
	const projectWriter = bindPlaceholders(grantPrincipalText("rg"), userId);
	return sql`(users.role = 'admin' or (${writable} and not exists (
		select 1 from project_teams rt left join projects rp on rp.id = rt.project_id
		where rt.narrator_id = narrators.id and (rp.id is null or
			((rp.owner_user_id is null or rp.owner_user_id <> ${userId}) and not exists (
				select 1 from acl_grants rg where rg.scope_type = 'project' and rg.scope_id = rp.id
				and rg.domain_kind is null and rg.capability in ('write','manage') and ${projectWriter}
			)))
	)))`;
}

// Authorization at the actual point of use, not the HTTP check before a Worker read.
function assertActor(tx: Reader, { narratorId, userId, signal }: Actor) {
	signal?.throwIfAborted();
	const row = tx
		.select({
			id: narrators.id,
			type: narrators.type,
			taskBackend: narrators.taskBackend,
			workspaceRevision: narrators.workspaceRevision,
			aclRootNarratorId: narrators.aclRootNarratorId,
		})
		.from(narrators)
		.innerJoin(users, eq(users.id, userId))
		.where(
			and(
				eq(narrators.id, narratorId),
				isNull(narrators.deletedAt),
				ne(narrators.status, "archived"),
				canDrive(userId),
			),
		)
		.limit(1)
		.get();
	if (!row) throw missing();
	return row;
}

type CanvasActor = Actor & { canvas: CanvasLocator };
const unavailable = () =>
	new AppError(
		"Select a completed, interactive canvas from a session in this agent tree.",
		404,
		"UI_REFERENCE_NOT_FOUND",
	);

function validLocator(canvas: CanvasLocator) {
	if (!canvas || typeof canvas !== "object") return false;
	return isCanvasRef(canvas)
		? Object.keys(canvas).every((k) =>
				["canvasId", "narratorId", "toolUseId", "toolCallId"].includes(k),
			)
		: isCanvasId(canvas.canvasId) && Object.keys(canvas).length === 1;
}

function checkedShow(
	tx: Reader,
	canvas: CanvasRef,
	actor: Actor,
	owner: ReturnType<typeof assertActor>,
) {
	const source =
		canvas.narratorId === owner.id
			? owner
			: assertActor(tx, { ...actor, narratorId: canvas.narratorId });
	if (!sharesCanvasTree(owner, source)) throw unavailable();
	// Only the tool host's bounded result proves this was a shown file app. An app
	// directory, a create receipt, or an old blocking form is not an interactive canvas.
	const row = tx
		.select({ output: narratorToolOutputs.outputJson })
		.from(narratorToolCalls)
		.innerJoin(narratorToolOutputs, eq(narratorToolOutputs.toolCallId, narratorToolCalls.id))
		.where(
			and(
				eq(narratorToolCalls.id, canvas.toolCallId),
				eq(narratorToolCalls.narratorId, canvas.narratorId),
				eq(narratorToolCalls.toolUseId, canvas.toolUseId),
				visibleCanvasCall,
				sql`octet_length(${narratorToolOutputs.outputJson}) <= 65536`,
			),
		)
		.limit(1)
		.get();
	return {
		canvas,
		reference: shownReference(row?.output, canvas),
		workspaceRevision: source.workspaceRevision,
	};
}

function shownReference(output: unknown, canvas: CanvasRef) {
	const metadata = (
		output as {
			_metadata?: {
				genUi?: unknown;
				genUiShow?: { version?: unknown; previewOnly?: unknown };
				genUiForm?: unknown;
				genUiInline?: { version?: unknown; canvasId?: unknown; previewOnly?: unknown };
			};
		} | null
	)?._metadata;
	// A private preview is not a pre-ID publication. Never map it by directory to a
	// different, previously published receipt for decisions or conversation actions.
	if (metadata?.genUiShow?.previewOnly === true || metadata?.genUiInline?.previewOnly === true)
		throw unavailable();
	if (metadata?.genUiInline !== undefined) {
		const inline = metadata.genUiInline;
		if (
			inline?.version !== 1 ||
			!canvas.canvasId ||
			(inline.canvasId !== undefined && inline.canvasId !== canvas.canvasId) ||
			metadata.genUiForm !== undefined ||
			metadata.genUi !== undefined
		)
			throw unavailable();
		return null; // Displayable only; the resource key below must also authenticate the markup.
	}
	const ref = readGenUiFileReference(metadata?.genUi);
	if (
		metadata?.genUiShow?.version !== 1 ||
		metadata.genUiForm !== undefined ||
		!ref ||
		ref.entry !== GEN_UI_ENTRY ||
		ref.toolUseId !== canvas.toolUseId ||
		ref.toolCallId !== canvas.toolCallId
	)
		throw unavailable();
	return ref;
}

type CheckedCanvas = ReturnType<typeof checkedShow> & {
	reference: GenUiFileReference;
	rootId: string;
	sourceHash: string | null;
};

function receiptKey(rootId: string, canvas: CanvasRef, ref: GenUiFileReference | null) {
	return ref
		? canvasResourceKey(rootId, ref)
		: markupResourceKey(rootId, canvas.narratorId, canvas.toolCallId);
}

/** A historical triple is evidence for finding the resource, not for bypassing the
 * current source's ACL. Conversely, a publication alone never proves a visible show.
 * Inline previews have a source but no interactive request surface. */
function authorizedResource(
	tx: Reader,
	args: CanvasActor,
	owner = assertActor(tx, args),
): CheckedCanvas | { canvas: CanvasRef; reference: null } {
	const { canvas } = args;
	const rootId = canvasRoot(owner);
	if (!rootId || !validLocator(canvas)) throw unavailable();
	const original = isCanvasRef(canvas) ? checkedShow(tx, canvas, args, owner) : null;
	const artifact = original?.reference
		? resolveCanvasArtifact({ rootId }, original.reference, tx)
		: canvas.canvasId && getCanvasById(canvas.canvasId, tx);
	if (!artifact) {
		// Old links without a publication can still send ordinary messages and
		// finish their existing requests. New requests require a permanent ID.
		if (!original?.reference || canvas.canvasId || original.reference.canvasId) throw unavailable();
		return { ...original, reference: original.reference, rootId, sourceHash: null };
	}
	const current = {
		canvasId: artifact.id,
		narratorId: artifact.narratorId,
		toolUseId: artifact.toolUseId,
		toolCallId: artifact.toolCallId,
	};
	if (
		!isCanvasRef(current) ||
		artifact.rootId !== rootId ||
		(canvas.canvasId && canvas.canvasId !== current.canvasId)
	)
		throw unavailable();
	const sameShow =
		original &&
		original.canvas.toolCallId === current.toolCallId &&
		original.canvas.toolUseId === current.toolUseId &&
		original.canvas.narratorId === current.narratorId;
	if (original && !original.reference && !sameShow) throw unavailable();
	const show = sameShow ? original : checkedShow(tx, current, args, owner);
	if (
		(show.reference?.canvasId && show.reference.canvasId !== artifact.id) ||
		receiptKey(rootId, current, show.reference) !== artifact.resourceKey
	)
		throw unavailable();
	if (!show.reference) return { canvas: current, reference: null };
	return {
		...show,
		reference: show.reference,
		canvas: current,
		rootId,
		sourceHash: artifact.sourceHash,
	};
}

function checkedResource(tx: Reader, args: CanvasActor, owner = assertActor(tx, args)) {
	const checked = authorizedResource(tx, args, owner);
	return checked.reference ? checked : null;
}

function checkedCanvas(tx: Reader, args: CanvasActor, owner = assertActor(tx, args)) {
	const checked = checkedResource(tx, args, owner);
	if (!checked) throw unavailable();
	return checked;
}

const messageOrigin = (canvas: CanvasRef): CanvasMessageOrigin => ({
	origin: "canvas",
	canvasId: canvas.canvasId ?? null,
	sourceNarratorId: canvas.narratorId,
});

export function assertCanvasAccessTx(args: CanvasActor, tx: Reader): CanvasMessageOrigin {
	return messageOrigin(authorizedResource(tx, args).canvas);
}

/** A message may leave the canvas's agent tree: the sender must be able to drive both ends, as
 * they could by typing it there. Views, forms and decisions stay inside the tree. */
export function assertCanvasMessageTx(args: CanvasActor, tx: Reader): CanvasMessageOrigin {
	assertActor(tx, args);
	const { canvas } = args;
	if (!validLocator(canvas)) throw unavailable();
	const narratorId = isCanvasRef(canvas)
		? canvas.narratorId
		: getCanvasById(canvas.canvasId, tx)?.narratorId;
	if (!narratorId) throw unavailable();
	return messageOrigin(authorizedResource(tx, { ...args, narratorId }).canvas);
}

/** PG can display canvases and send ordinary messages. Validate the current source
 * and destination in one statement on the caller's admission transaction; never
 * touch SQLite's handle or require the SQLite-only question delivery backend. */
export async function assertCanvasAccessPg(
	{ userId, narratorId, signal, canvas }: CanvasActor,
	tx: Pick<PgRuntimeTx, "execute">,
	/** See {@link assertCanvasMessageTx}. */
	anyTree = false,
): Promise<CanvasMessageOrigin> {
	signal?.throwIfAborted();
	if (!validLocator(canvas)) throw unavailable();
	const selected = canvas.canvasId
		? sql`select id as canvas_id, narrator_id, tool_use_id, tool_call_id, root_id, resource_key from artifacts where id = ${canvas.canvasId} and format = 'canvas'`
		: isCanvasRef(canvas)
			? sql`select null::text as canvas_id, ${canvas.narratorId}::text as narrator_id, ${canvas.toolUseId}::text as tool_use_id, ${canvas.toolCallId}::text as tool_call_id, null::text as root_id, null::text as resource_key`
			: null;
	if (!selected) throw unavailable();
	const [row] = await tx.execute(sql`
		with selected as (${selected}), actors as (
			select narrators.id, case when narrators.type = 'subagent' then narrators.acl_root_narrator_id else narrators.id end as root_id
			from narrators join users on users.id = ${userId}
			where narrators.id in (${narratorId}, (select narrator_id from selected))
			and narrators.deleted_at is null and narrators.status <> 'archived' and ${canDrive(userId)}
		)
		select selected.*, source.root_id as live_root, o.output_json
		from selected join actors source on source.id = selected.narrator_id
		join actors destination on destination.id = ${narratorId}
			${anyTree ? sql`` : sql`and destination.root_id = source.root_id`}
		join narrator_tool_calls on narrator_tool_calls.id = selected.tool_call_id
			and narrator_tool_calls.narrator_id = selected.narrator_id and narrator_tool_calls.tool_use_id = selected.tool_use_id
		join narrator_tool_outputs o on o.tool_call_id = selected.tool_call_id
		where ${visibleCanvasCall} and octet_length(o.output_json::text) <= 65536 limit 1`);
	signal?.throwIfAborted();
	if (!row || typeof row.live_root !== "string") throw unavailable();
	const current = {
		canvasId: row.canvas_id ?? undefined,
		narratorId: row.narrator_id,
		toolUseId: row.tool_use_id,
		toolCallId: row.tool_call_id,
	};
	if (
		!isCanvasRef(current) ||
		current.canvasId !== canvas.canvasId ||
		(isCanvasRef(canvas) &&
			(canvas.narratorId !== current.narratorId ||
				canvas.toolCallId !== current.toolCallId ||
				canvas.toolUseId !== current.toolUseId))
	)
		throw unavailable();
	let output = row.output_json;
	if (typeof output === "string") {
		try {
			output = JSON.parse(output);
		} catch {
			throw unavailable();
		}
	}
	const ref = shownReference(output, current);
	const resourceKey = receiptKey(row.live_root, current, ref);
	if (!current.canvasId) {
		// A legacy receipt may point to a publication now shown by another
		// narrator. Re-check that source by permanent ID in this same transaction.
		const [publication] = await tx.execute(sql`
			select id from artifacts where root_id = ${row.live_root}
			and resource_key = ${resourceKey} and format = 'canvas' limit 1`);
		signal?.throwIfAborted();
		if (publication) {
			if (!isCanvasId(publication.id) || (ref?.canvasId && ref.canvasId !== publication.id))
				throw unavailable();
			return assertCanvasAccessPg(
				{ userId, narratorId, signal, canvas: { canvasId: publication.id } },
				tx,
				anyTree,
			);
		}
		if (ref?.canvasId) throw unavailable();
	} else if (
		(ref?.canvasId && ref.canvasId !== canvas.canvasId) ||
		row.root_id !== row.live_root ||
		row.resource_key !== resourceKey
	)
		throw unavailable();
	return messageOrigin(current);
}

/** Return the authorized publication identity so legacy links can reuse its open panel. */
export async function assertCanvasAccess(
	args: CanvasActor,
	use: "view" | "message" = "view",
): Promise<string | undefined> {
	if (activeDatabaseBackend === "postgres") {
		if (!postgresRuntime || postgresRuntime.closed)
			throw new AppError("Canvas database is unavailable", 503, "UI_REFERENCE_UNAVAILABLE");
		const { canvasId } = await assertCanvasAccessPg(
			args,
			postgresRuntime.client.db,
			use === "message",
		);
		return canvasId ?? undefined;
	}
	const check = use === "message" ? assertCanvasMessageTx : assertCanvasAccessTx;
	return check(args, db).canvasId ?? undefined;
}

/** Build as the actual user in the *source* workspace. Never accept an earlier
 * published version while a filesystem edit, kit change or failed build is pending. */
async function checkBuild(checked: CheckedCanvas, { userId, signal }: Actor) {
	const { sourceHash } = await buildGenUiPreview(
		checked.canvas.narratorId,
		userId,
		checked.reference,
		signal ?? new AbortController().signal,
	);
	if (!sourceHash || (checked.canvas.canvasId && checked.sourceHash !== sourceHash))
		throw conflict();
	return sourceHash;
}

function recheckCanvas(
	tx: Reader,
	args: CanvasActor,
	expected: CheckedCanvas,
	owner = assertActor(tx, args),
) {
	const current = checkedCanvas(tx, args, owner);
	if (!isDeepStrictEqual(current, expected)) throw conflict();
}

function sourceCall(
	tx: Reader,
	owner: { narratorId: string; toolUseId: string; toolCallId: string },
) {
	return tx
		.select({ attempt: narratorToolCalls.executionAttempt, status: narratorToolCalls.status })
		.from(narratorToolCalls)
		.where(
			and(
				eq(narratorToolCalls.id, owner.toolCallId),
				eq(narratorToolCalls.narratorId, owner.narratorId),
				eq(narratorToolCalls.toolUseId, owner.toolUseId),
				inArray(narratorToolCalls.toolName, CANVAS_TOOL_NAMES),
				isNull(narratorToolCalls.executionOriginToolCallId),
			),
		)
		.limit(1)
		.get();
}

const alreadyOpen = () =>
	new AppError(
		"This canvas already has an open input request. Use the existing request or withdraw it first.",
		409,
		"UI_CANVAS_REQUEST_OPEN",
	);

/** Pre-ID rows form a shrinking, separately indexed set. Compare the *original*
 * bounded receipts by resource key (including the device's path semantics), not
 * just the latest show call. Only the exact question is read on the main thread. */
function resource(checked: CheckedCanvas) {
	const { rootId, reference } = checked;
	return {
		id: checked.canvas.canvasId,
		rootId,
		resourceKey: canvasResourceKey(rootId, reference),
		reference,
	};
}

export async function legacyRequest(
	{
		id,
		resourceKey,
		rootId,
		reference,
	}: { id?: string; resourceKey: string; rootId: string; reference?: GenUiFileReference },
	signal?: AbortSignal,
	assignee?: string,
) {
	const deadlineAt = Date.now() + 5000;
	const limit = 16;
	let after = "";
	while (true) {
		const rows = await readDbAll<{
			requestId: string;
			narratorId: string;
			toolCallId: string;
			toolUseId: string;
			file: string;
		}>(
			db,
			sql`select q.id as requestId, q.narrator_id as narratorId,
			q.canvas_tool_call_id as toolCallId, narrator_tool_calls.tool_use_id as toolUseId,
			json_extract(o.output_json, '$._metadata.genUi') as file
			from narrator_questions q indexed by idx_narrator_questions_legacy_canvas
			join narrator_tool_calls on narrator_tool_calls.id = q.canvas_tool_call_id
			join narrator_tool_outputs o on o.tool_call_id = q.canvas_tool_call_id
			join narrators s on s.id = narrator_tool_calls.narrator_id
			join narrators a on a.id = q.narrator_id
			where q.status = 'open' and q.canvas_id is null and q.canvas_tool_call_id is not null
			and q.canvas_tool_call_id > ${after} and q.origin = 'input_request'
			${assignee === undefined ? sql`` : sql`and q.assigned_user_id = ${assignee}`}
			and case when s.type = 'subagent' then s.acl_root_narrator_id else s.id end = ${rootId}
			and case when a.type = 'subagent' then a.acl_root_narrator_id else a.id end = ${rootId}
			and ${visibleCanvasCall}
			and case when octet_length(o.output_json) <= 65536 and json_valid(o.output_json) then
				json_extract(o.output_json, '$._metadata.genUiShow.version') = 1
				and json_extract(o.output_json, '$._metadata.genUiShow.previewOnly') is not 1
				and json_type(o.output_json, '$._metadata.genUiForm') is null
				and json_type(o.output_json, '$._metadata.genUi') = 'object'
				${
					reference
						? sql`and json_extract(o.output_json, '$._metadata.genUi.deviceId') = ${reference.deviceId}
				and json_extract(o.output_json, '$._metadata.genUi.workspaceKey') = ${reference.workspaceKey}`
						: sql``
				}
			end
			order by q.canvas_tool_call_id limit ${limit}`,
			{ executionPolicy: "worker-required", signal, maxRows: limit, deadlineAt },
		);
		for (const row of rows) {
			after = row.toolCallId;
			const file = readGenUiFileReference(JSON.parse(row.file));
			if (
				file &&
				file.entry === GEN_UI_ENTRY &&
				file.toolCallId === row.toolCallId &&
				file.toolUseId === row.toolUseId &&
				(!file.canvasId || file.canvasId === id) &&
				canvasResourceKey(rootId, file) === resourceKey
			)
				return { requestId: row.requestId, narratorId: row.narratorId };
		}
		if (rows.length < limit) return;
	}
}

export async function openGenUiRequest(ctx: ToolContext, definition: GenUiRequestDefinition) {
	validateGenUiRequestDefinition(definition);
	return openRequest(ctx, definition);
}

export async function openCanvasRequest(
	ctx: ToolContext,
	canvas: CanvasLocator,
	title?: string,
	context = "",
) {
	if (!validLocator(canvas))
		throw new AppError(
			"A canvas request needs an exact canvas reference",
			400,
			"UI_REFERENCE_REQUIRED",
		);
	return openRequest(ctx, { canvas: { ...canvas }, title, context });
}

/** The tool returns the committed request id, not an answer or a live Promise. */
async function openRequest(
	ctx: ToolContext,
	input: GenUiRequestDefinition | { canvas: CanvasLocator; title?: string; context: string },
) {
	assertInputRequestBackend();
	const { narratorId, userId, currentToolUseId: toolUseId, toolCallBinding: binding, signal } = ctx;
	if (
		ctx.bot ||
		!userId ||
		!toolUseId ||
		!binding?.toolCallId ||
		!Number.isSafeInteger(binding.attempt) ||
		binding.attempt < 1
	)
		throw new Error(
			"An input request requires a signed-in initiator and a persistent tool attempt.",
		);
	assertRuntimeCanAskQuestion(runtimePolicyForContext(ctx));
	const principal = parseQuestionExecutionPrincipal({
		version: 1,
		userId,
		scheduledTaskId: ctx.scheduledTaskId,
		crossRecallRestricted: ctx.crossRecallRestricted,
	});
	if (!principal) throw new Error("Missing execution principal");
	const owner = { narratorId, toolUseId, toolCallId: binding.toolCallId };
	await assertNarratorCanAskQuestion(narratorId);
	const actor = { narratorId, userId, signal };
	const checked =
		"canvas" in input ? checkedCanvas(db, { ...actor, canvas: input.canvas }) : undefined;
	if (checked) {
		if (!checked.canvas.canvasId) throw unavailable();
		await checkBuild(checked, actor);
	}
	const legacy = checked && (await legacyRequest(resource(checked), signal));
	await ctx.recheckAuthorization?.();
	ctx.assertWorkspaceCurrent?.();
	ctx.assertFinalExecutionPermission?.();
	const result = db.transaction((tx) => {
		const narrator = assertActor(tx, { narratorId, userId, signal });
		if (isOutlineEnabled() && narrator.taskBackend === "outline" && narrator.type !== "subagent")
			throw new Error("Use Ask under the relevant outline task instead.");
		const call = sourceCall(tx, owner);
		if (!call || call.attempt !== binding.attempt) throw conflict();
		let definition: GenUiRequestDefinition | CanvasRequestDefinition;
		if ("canvas" in input) {
			if (!checked) throw conflict();
			recheckCanvas(tx, { ...actor, canvas: input.canvas }, checked, narrator);
			definition = {
				version: 1,
				canvas: checked.canvas,
				title: input.title ?? (checked.reference.title.trim().slice(0, 80) || "Canvas"),
				context: input.context,
			};
			validateCanvasRequestDefinition(definition);
		} else definition = input;
		const canvasId = checked?.canvas.canvasId ?? null;
		const canvasToolCallId = checked?.canvas.toolCallId ?? null;
		const previous = tx
			.select({
				id: narratorQuestions.id,
				canvasId: narratorQuestions.canvasId,
				canvasToolCallId: narratorQuestions.canvasToolCallId,
				definition:
					sql`case when octet_length(${narratorQuestions.questionsJson}) <= ${QUESTION_SNAPSHOT_MAX_BYTES} then ${narratorQuestions.questionsJson} end`.mapWith(
						narratorQuestions.questionsJson,
					),
				status: narratorQuestions.status,
				origin: narratorQuestions.origin,
				narratorId: narratorQuestions.narratorId,
				toolUseId: narratorQuestions.toolUseId,
				principal: narratorQuestions.executionPrincipalJson,
			})
			.from(narratorQuestions)
			.where(eq(narratorQuestions.toolCallId, owner.toolCallId))
			.limit(1)
			.get();
		if (previous) {
			if (
				previous.origin !== "input_request" ||
				previous.narratorId !== narratorId ||
				previous.toolUseId !== toolUseId ||
				!isDeepStrictEqual(parseQuestionExecutionPrincipal(previous.principal), principal)
			)
				throw conflict();
			if (canvasId) {
				// A later show can change the source triple and default title, not the
				// identity or the original evidence of an already committed request.
				const saved = previous.definition as CanvasRequestDefinition;
				if (
					(previous.canvasId ?? (legacy?.requestId === previous.id ? canvasId : null)) !==
						canvasId ||
					!previous.canvasToolCallId ||
					previous.canvasToolCallId !== saved?.canvas?.toolCallId ||
					(saved.canvas.canvasId !== undefined && saved.canvas.canvasId !== canvasId) ||
					(input.title !== undefined && input.title !== saved.title) ||
					input.context !== saved.context
				)
					throw conflict();
				validateCanvasRequestDefinition(saved);
			} else if (
				previous.canvasId ||
				previous.canvasToolCallId ||
				!isDeepStrictEqual(previous.definition, definition)
			)
				throw conflict();
			return { requestId: previous.id, status: previous.status, created: false };
		}
		if (call.status !== "running") throw conflict();
		if (
			legacy &&
			tx
				.select({ id: narratorQuestions.id })
				.from(narratorQuestions)
				.where(
					and(
						eq(narratorQuestions.id, legacy.requestId),
						eq(narratorQuestions.status, "open"),
						isNull(narratorQuestions.canvasId),
					),
				)
				.limit(1)
				.get()
		)
			throw alreadyOpen();
		const requestId = generateId();
		const inserted = tx
			.insert(narratorQuestions)
			.values({
				...owner,
				canvasId,
				canvasToolCallId,
				id: requestId,
				origin: "input_request",
				status: "open",
				assignedUserId: userId,
				executionPrincipalJson: principal,
				questionsJson: definition,
				context: definition.context,
				summaryJson: [{ id: "form", header: definition.title }],
				createdAt: new Date().toISOString(),
			})
			// The partial unique index serializes requests across the entire tree, not
			// just for this caller. A conflict does not reveal the other request's identity.
			.onConflictDoNothing()
			.returning({ id: narratorQuestions.id })
			.get();
		if (!inserted) throw canvasId ? alreadyOpen() : conflict();
		return { requestId, status: "open", created: true };
	});
	if (result.created) {
		notifyHumanAttentionChanged();
		// An already open preview needs to pin the first assignment, not to query on
		// every unrelated inbox update. The private endpoint remains the only authority.
		if (checked?.canvas.canvasId) {
			const { narratorId, canvasId } = checked.canvas;
			eventBus.emit({
				type: "narrator:ws_broadcast",
				narratorId,
				message: { type: "canvas_request_changed", narratorId, canvasId },
			});
		}
	}
	return { requestId: result.requestId, status: result.status };
}

function match({ narratorId, userId, requestId }: Lookup) {
	return and(
		eq(narratorQuestions.id, requestId),
		eq(narratorQuestions.narratorId, narratorId),
		eq(narratorQuestions.assignedUserId, userId),
		eq(narratorQuestions.origin, "input_request"),
	);
}

async function readRequest(args: Lookup) {
	assertInputRequestBackend();
	const row = await readQueryFirst(
		db
			.select()
			.from(narratorQuestions)
			.where(
				and(
					match(args),
					sql`octet_length(${narratorQuestions.questionsJson}) <= ${QUESTION_SNAPSHOT_MAX_BYTES}`,
					sql`coalesce(octet_length(${narratorQuestions.answersJson}),0) <= ${QUESTION_ANSWER_MAX_BYTES}`,
				),
			)
			.limit(1),
		{ executionPolicy: "worker-required", signal: args.signal, maxRows: 1, timeoutMs: 5000 },
	);
	if (!row) throw missing();
	const definition = row.questionsJson as GenUiRequestDefinition | CanvasRequestDefinition;
	if (
		!definition ||
		definition.version !== 1 ||
		typeof definition.title !== "string" ||
		typeof definition.context !== "string"
	)
		throw missing();
	if ("canvas" in definition) {
		validateCanvasRequestDefinition(definition);
		if (definition.canvas.toolCallId !== row.canvasToolCallId) throw missing();
		if (definition.canvas.canvasId !== undefined && definition.canvas.canvasId !== row.canvasId)
			throw conflict();
	} else if (
		row.canvasId !== null ||
		row.canvasToolCallId !== null ||
		typeof definition.source !== "string"
	)
		throw missing();
	return { row, definition };
}

function checkCurrent(args: Lookup, row: Row) {
	const owner = assertActor(db, args);
	const current = db
		.select({
			status: narratorQuestions.status,
			assignmentVersion: narratorQuestions.assignmentVersion,
			answerMessageId: narratorQuestions.answerMessageId,
			canvasId: narratorQuestions.canvasId,
			canvasToolCallId: narratorQuestions.canvasToolCallId,
			toolCallId: narratorQuestions.toolCallId,
			toolUseId: narratorQuestions.toolUseId,
		})
		.from(narratorQuestions)
		.where(match(args))
		.limit(1)
		.get();
	if (!current || !sourceCall(db, row)) throw missing();
	if (
		row.status !== current.status ||
		row.assignmentVersion !== current.assignmentVersion ||
		row.answerMessageId !== current.answerMessageId ||
		row.canvasId !== current.canvasId ||
		row.canvasToolCallId !== current.canvasToolCallId ||
		row.toolCallId !== current.toolCallId ||
		row.toolUseId !== current.toolUseId
	)
		throw conflict();
	return owner;
}

/** The caller supplies a canvas, never an arbitrary recipient. The path narrator
 * may be the earlier source; verify its tree but always answer the original asker. */
export async function getCanvasRequest({
	canvas,
	narratorId,
	userId,
	signal,
}: Omit<CanvasActor, "narratorId"> & { narratorId?: string }): Promise<GenUiRequestDetail | null> {
	if (!validLocator(canvas)) throw missing();
	const source =
		narratorId ??
		(isCanvasRef(canvas)
			? canvas.narratorId
			: activeDatabaseBackend === "sqlite"
				? getCanvasById(canvas.canvasId)?.narratorId
				: null);
	if (!source) throw missing();
	const actor = { narratorId: source, userId, signal, canvas };
	if (activeDatabaseBackend === "postgres" || getNarratorMessageRefsPort()) {
		await assertCanvasAccess(actor);
		return null;
	}
	let checked: CheckedCanvas | null;
	try {
		checked = checkedResource(db, actor);
		if (!checked) return null;
	} catch (error) {
		// Older clients probe every triple, even if it was never an interactive show.
		if (!canvas.canvasId && error instanceof AppError && error.code === "UI_REFERENCE_NOT_FOUND")
			return null;
		throw error;
	}
	const { canvasId } = checked.canvas;
	const bound =
		canvasId &&
		(await readQueryFirst(
			db
				.select({ requestId: narratorQuestions.id, narratorId: narratorQuestions.narratorId })
				.from(narratorQuestions)
				.where(
					and(
						eq(narratorQuestions.canvasId, canvasId),
						sql`${narratorQuestions.status} = 'open'`,
						eq(narratorQuestions.origin, "input_request"),
						eq(narratorQuestions.assignedUserId, userId),
					),
				)
				.limit(1),
			{ executionPolicy: "worker-required", signal, maxRows: 1, timeoutMs: 5000 },
		));
	const request = bound || (await legacyRequest(resource(checked), signal, userId));
	if (!request) return null;
	const detail = await getGenUiRequest({ ...request, userId, signal });
	if (detail.status !== "open") return null;
	const current = checkedCanvas(db, actor);
	if (!isDeepStrictEqual(detail.canvas, current.canvas)) throw conflict();
	return detail;
}

function requestLocator(row: Row, definition: CanvasRequestDefinition): CanvasLocator {
	return row.canvasId === null ? definition.canvas : { canvasId: row.canvasId };
}

export async function getGenUiRequest(args: Lookup): Promise<GenUiRequestDetail> {
	const { row, definition } = await readRequest(args);
	const owner = checkCurrent(args, row);
	// Never disclose a revoked canvas address on a closed request. A retry still
	// needs its receipt even if the original canvas has since been archived.
	let content: Pick<GenUiRequestDetail, "source" | "size" | "canvas" | "contentVersion"> = {};
	if (row.status === "open") {
		if ("canvas" in definition) {
			const actor = { ...args, canvas: requestLocator(row, definition) };
			const checked = checkedCanvas(db, actor, owner);
			let contentVersion = checked.sourceHash;
			if (!checked.canvas.canvasId) {
				// An unpublished historical request has no revision pointer to read.
				contentVersion = await checkBuild(checked, actor);
				recheckCanvas(db, actor, checked, checkCurrent(args, row));
			}
			if (!contentVersion) throw conflict();
			if (row.canvasId === null && checked.canvas.canvasId) {
				// Upgrade only the checked assignment, never rewrite its frozen receipt.
				const canvasId = checked.canvas.canvasId;
				const bound = db
					.update(narratorQuestions)
					.set({ canvasId })
					.where(
						and(
							match(args),
							isNull(narratorQuestions.canvasId),
							eq(narratorQuestions.status, "open"),
							eq(narratorQuestions.assignmentVersion, row.assignmentVersion),
							eq(narratorQuestions.canvasToolCallId, definition.canvas.toolCallId),
							sql`not exists (select 1 from narrator_questions q where q.canvas_id = ${canvasId} and q.status = 'open')`,
						),
					)
					.returning({ id: narratorQuestions.id })
					.get();
				if (!bound) throw conflict();
				notifyHumanAttentionChanged();
			}
			content = { canvas: checked.canvas, contentVersion };
		} else {
			validateGenUiRequestDefinition(definition);
			content = { source: definition.source, size: definition.size };
		}
	}
	return {
		requestId: row.id,
		narratorId: row.narratorId,
		toolUseId: row.toolUseId,
		toolCallId: row.toolCallId,
		revision: definition.version,
		assignmentVersion: row.assignmentVersion,
		status: row.status,
		title: definition.title,
		context: definition.context,
		...content,
		submissionId: row.decidedBy === args.userId ? row.submissionId : null,
		answerMessageId: row.answerMessageId,
		decidedAt: row.decidedAt,
	};
}

export async function submitGenUiRequest(
	args: Lookup & { submission: GenUiRequestSubmission; locale?: Locale },
): Promise<GenUiRequestReceipt> {
	const { submission, requestId, userId, narratorId } = args;
	if (submission.status !== "submitted" && submission.status !== "closed")
		throw new AppError("Invalid submission", 400, "UI_REQUEST_INVALID");
	const { row, definition } = await readRequest(args);
	if (
		submission.revision !== definition.version ||
		submission.assignmentVersion !== row.assignmentVersion
	)
		throw conflict();
	const { submissionId, assignmentVersion } = submission;
	const answer =
		submission.status === "submitted"
			? { message: submission.message, fields: submission.fields }
			: null;
	const status = answer ? "answered" : "dismissed";
	const receipt = (answerMessageId: string): GenUiRequestReceipt => ({
		ok: true,
		requestId,
		status,
		submissionId,
		answerMessageId,
	});
	// Never re-schedule or write an event on a retry, even if two copies raced in flight.
	const replay = (saved: Row) => {
		checkCurrent(args, saved);
		if (
			saved.status !== status ||
			saved.decidedBy !== userId ||
			saved.submissionId !== submissionId ||
			saved.assignmentVersion !== assignmentVersion ||
			!saved.answerMessageId ||
			!isDeepStrictEqual(saved.answersJson, answer)
		)
			throw conflict();
		return receipt(saved.answerMessageId);
	};
	if (row.status !== "open") return replay(row);
	if (answer) {
		try {
			validateGenUiRequestAnswer(definition, answer.fields, answer.message);
		} catch {
			throw new AppError("Invalid input request answer", 400, "UI_REQUEST_INVALID");
		}
	}
	const actor =
		"canvas" in definition ? { ...args, canvas: requestLocator(row, definition) } : undefined;
	const checked = actor && checkedCanvas(db, actor);
	if (checked) {
		// Both submit and dismiss must refer to the frame the person actually saw.
		// Do not fill in missing versions from today's publication on an old client.
		if (
			!submission.contentVersion ||
			(checked.canvas.canvasId && submission.contentVersion !== checked.sourceHash) ||
			submission.contentVersion !== (await checkBuild(checked, args))
		)
			throw conflict();
	} else if (submission.contentVersion !== undefined) throw conflict();
	const result = await commitInputRequest(row, args, {
		submissionId,
		assignmentVersion,
		answer,
		assertAuthorized(tx) {
			if (actor && checked) recheckCanvas(tx, actor, checked);
			else assertActor(tx, args);
			if (!sourceCall(tx, row)) throw missing();
		},
	});
	if (!result.ok || !result.record.answerMessageId) return replay((await readRequest(args)).row);
	recordTeamPersonDecision({
		requestId,
		questionId: requestId,
		userId,
		target: { narratorId, toolName: CANVAS_TOOL_NAME },
		decision: answer ? "allow" : "deny",
		kind: answer ? "question.answered" : "question.dismissed",
	});
	return receipt(result.record.answerMessageId);
}
