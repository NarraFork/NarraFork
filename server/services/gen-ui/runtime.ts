import type { ExecutionBackend } from "@server/lib/agent/execution/backend";
import { getToolBackend } from "@server/lib/agent/execution/tool-backend";
import type { GenUiInput } from "@server/lib/agent/tools/gen-ui";
import type { ToolContext, ToolResult } from "@server/lib/agent/types";
import { generateId } from "@server/lib/id";
import { createExecutionTargetContext } from "@server/services/execution-policy/target-context";
import { LocalFileValidationError } from "@server/services/file-change-local-io";
import {
	assertLocalFileChangeAdmission,
	boundedFileHistory,
	executeLocalFileChange,
	type LocalFileChangeRequest,
	withFileHistoryNotice,
} from "@server/services/file-change-runtime";
import { withFileWrite } from "@server/services/file-write-queue";
import { canvasHref, type CanvasLocator, canvasLocator, parseCanvasHref } from "@shared/canvas";
import { GEN_UI_DIRECTORY, GEN_UI_ENTRY, type GenUiFileReference } from "@shared/gen-ui-files";
import type { GenUiRequestDefinition } from "@shared/gen-ui-request";
import { isGenUiReadAction } from "@shared/gen-ui-tool-policy";
import { assertRuntimeCanAskQuestion, runtimePolicyForContext } from "../agent-runtime/policy";
import { checkedIdentity, uiError, validateDirectory, workspaceKey, workspaceRoot } from "./files";
import { describeGenUiFormOutcome, waitForGenUiForm } from "./form-wait";
import {
	executeKitAction,
	FILE_APP_GUIDANCE,
	kitNoticeFor,
	type KitToolEnvironment,
} from "./kit-runtime";
import { isArtifactStorageError } from "./publication-error";

const TEMPLATE = `import { useState } from "react";
import { Button, Stack, Text, Title } from "@mantine/core";

export default function App() {
	const [count, setCount] = useState(0);
	return (
		<Stack p="md">
			<Title order={2}>Canvas</Title>
			<Text>Edit App.tsx, then show this directory again.</Text>
			<Button onClick={() => setCount(count + 1)}>Clicked {count} times</Button>
		</Stack>
	);
}
`;

export interface UiToolDependencies {
	recordCanvas?(
		input: Parameters<typeof import("../artifacts").recordCanvasArtifact>[0],
	): Promise<{ id: string }>;
	openCanvasRequest?(
		ctx: ToolContext,
		canvas: CanvasLocator,
		title?: string,
		context?: string,
	): Promise<{ requestId: string; status: string }>;
	openRequest?(
		ctx: ToolContext,
		definition: GenUiRequestDefinition,
	): Promise<{ requestId: string; status: string }>;
	nextId(): string;
	authorizeWrite(ctx: ToolContext, backend: ExecutionBackend, path: string): Promise<void>;
	authorizeRead(ctx: ToolContext, backend: ExecutionBackend, path: string): Promise<void>;
	admitCreate: typeof assertLocalFileChangeAdmission;
	change(request: LocalFileChangeRequest): Promise<ToolResult | undefined>;
	snapshot(ctx: ToolContext, backend: ExecutionBackend, path: string): Promise<void>;
	track(
		ctx: ToolContext,
		backend: ExecutionBackend,
		path: string,
		evidenceRecorded: boolean,
	): Promise<void>;
}
const defaults: UiToolDependencies = {
	nextId: generateId,
	admitCreate: assertLocalFileChangeAdmission,
	change: executeLocalFileChange,
	async authorizeWrite(ctx, backend, path) {
		const { executionPolicyEngine } = await import("@server/services/execution-policy/engine");
		const context = await createExecutionTargetContext({
			backend,
			target: {
				deviceId: backend.deviceId,
				backendKind: backend.kind,
				cwd: ctx.workspaceContext?.cwd ?? ctx.cwd,
				lexicalPath: path,
				canonicalPath: path,
				runtimeGeneration: ctx.executionTarget?.runtimeGeneration,
				selectionSource: "explicit",
			},
		});
		const policy = await executionPolicyEngine.compile(ctx.narratorId, context);
		if (policy.evaluatePath({ path, operation: "full" }).decision === "deny")
			throw uiError("File policy denies UI creation", 403);
	},
	async authorizeRead(ctx, backend, path) {
		const { fileReferenceService } = await import("@server/services/file-reference-service");
		const [target] = await fileReferenceService.resolveFileReferences(
			ctx.narratorId,
			ctx.userId ?? "",
			[{ deviceId: backend.deviceId, path }],
			ctx.signal,
		);
		if (!target || !backend.paths.equals(target.path, path))
			throw uiError("Read authorization identity changed", 409);
	},
	async snapshot(ctx, backend, path) {
		if (backend.kind === "local") return;
		const { ensureFileSnapshot } = await import("@server/services/file-snapshot-service");
		await ensureFileSnapshot(
			ctx.narratorId,
			backend.deviceId,
			path,
			async () => ({ content: null, encoding: "utf-8", isBinary: false }),
			"required",
		);
	},
	async track(ctx, backend, path, evidenceRecorded) {
		const { trackFileChange } = await import("@server/lib/agent/tools/track-file-change");
		await trackFileChange(
			ctx,
			path,
			"write",
			backend,
			evidenceRecorded ? null : { added: TEMPLATE.split("\n").length - 1, removed: 0 },
			{ evidenceRecorded },
		);
	},
};

export async function executeGenUiTool(
	input: GenUiInput,
	ctx: ToolContext,
	dependencies: Partial<UiToolDependencies> = {},
): Promise<ToolResult> {
	const deps = { ...defaults, ...dependencies };
	const workspace = ctx.workspaceContext ? structuredClone(ctx.workspaceContext) : undefined;
	if (
		!ctx.userId ||
		!workspace ||
		!ctx.executionTarget ||
		!ctx.currentToolUseId ||
		!ctx.toolCallBinding
	)
		throw uiError("UI requires a frozen workspace and persistent tool identity", 409);
	const { userId, narratorId } = ctx;
	const liveContext = ctx;
	const backend = getToolBackend(ctx);
	const target = Object.freeze({ ...ctx.executionTarget });
	const binding = Object.freeze({ ...ctx.toolCallBinding });
	const toolUseId = ctx.currentToolUseId;
	ctx = {
		...ctx,
		toolCallBinding: binding,
		executionTarget: target,
		workspaceContext: workspace,
		signal:
			input.action === "create"
				? AbortSignal.any([ctx.signal, AbortSignal.timeout(30_000)])
				: ctx.signal,
	};
	const assertCurrent = () => {
		ctx.signal.throwIfAborted();
		ctx.assertWorkspaceCurrent?.();
		if (liveContext.workspaceContext?.revision !== workspace.revision)
			throw uiError("Workspace changed during UI tool execution", 409);
		ctx.assertFinalExecutionPermission?.();
	};
	const check = async () => {
		ctx.signal.throwIfAborted();
		ctx.assertWorkspaceCurrent?.();
		await ctx.recheckAuthorization?.();
		await createExecutionTargetContext({ backend, target });
		assertCurrent();
	};
	const policy = runtimePolicyForContext(ctx);
	const previewOnly = ctx.genUiPreviewOnly || policy.tools.readOnly || policy.readOnlyGitShell;
	if (previewOnly && !isGenUiReadAction(input))
		throw uiError("Creating or changing a Canvas requires an implementation session.", 403);
	if (input.action === "request") {
		if (
			("path" in input && input.path !== undefined) ||
			("wait" in input && input.wait !== undefined)
		)
			throw uiError("A request takes only frozen markup and never waits", 400);
		assertRuntimeCanAskQuestion(policy);
		if (ctx.bot) throw uiError("Bots cannot open UI questions", 403);
		if (
			!ctx.narratorId?.trim() ||
			!ctx.userId?.trim() ||
			!toolUseId.trim() ||
			!binding.toolCallId?.trim() ||
			!Number.isSafeInteger(binding.attempt) ||
			binding.attempt < 1
		)
			throw uiError("A request needs a persistent narrator and tool identity", 409);
		// Both paths create the same kind of asynchronous receipt. A canvas already owns
		// its controls; only the verified reference belongs in this request.
		await check();
		let opened: { requestId: string; status: string };
		if ("canvas" in input) {
			const ref = parseCanvasHref(input.canvas);
			if (!ref || "source" in input || "size" in input)
				throw uiError("Use a canvas link returned by show", 400);
			const open = deps.openCanvasRequest ?? (await import("./input-request")).openCanvasRequest;
			opened = await open(ctx, canvasLocator(ref), input.title, input.context);
		} else {
			const { title, context, source, size } = input;
			const open = deps.openRequest ?? (await import("./input-request")).openGenUiRequest;
			opened = await open(
				ctx,
				Object.freeze({
					version: 1,
					title,
					context,
					source,
					...(size === undefined ? {} : { size }),
				}),
			);
		}
		const { requestId, status } = opened;
		return {
			output: `Request receipt (not an answer): ${JSON.stringify({ requestId, status })}. Continue independent work. Do not repeat or poll. Use Question({action:"get",id:requestId}) to review it and Question({action:"resolve",id:requestId,answerMessageId,note}) after handling the user's reply.`,
			metadata: { genUiRequest: { version: 1, requestId } },
		};
	}
	await check();
	if (input.action === "artifact") {
		const { addFileArtifact, updateAgentArtifact, readArtifactHandoff } =
			await import("@server/services/artifacts");
		const identity = { narratorId, userId, signal: ctx.signal };
		if ("writeBack" in input) {
			const { artifactId, handoffId, path, title, description, usage } = input;
			const updated = await addFileArtifact({
				...identity,
				artifactId,
				handoffId,
				path,
				title,
				description,
				usage,
			});
			return { output: `Artifact updated: ${updated.id}` };
		}
		if ("handoffId" in input) {
			const { artifactId, handoffId, path, offset } = input;
			const output = await readArtifactHandoff({
				...identity,
				artifactId,
				handoffId,
				path,
				offset,
			});
			await check();
			return { output };
		}
		const { title, description, usage } = input;
		const info = { ...identity, title, description, usage };
		const result =
			"artifactId" in input
				? await updateAgentArtifact({ ...info, artifactId: input.artifactId })
				: await addFileArtifact({ ...info, path: input.path });
		return { output: `Artifact saved: ${result.id}` };
	}
	const kitEnvironment: KitToolEnvironment = {
		ctx,
		backend,
		workspace,
		check,
		authorizeRead: (path) => deps.authorizeRead(ctx, backend, path),
		authorizeWrite: (path) => deps.authorizeWrite(ctx, backend, path),
	};
	if (input.action === "inspect") {
		const { inspectGenUi } = await import("./inspect");
		return inspectGenUi(input, kitEnvironment);
	}
	// render({path}) draws an app written by create. It resolves the directory exactly like
	// show does; the only difference is what happens once the card is on screen.
	const appPath =
		input.action === "show"
			? input.path
			: input.action === "render" && typeof input.path === "string"
				? input.path
				: undefined;
	const appRender = input.action === "render" && appPath !== undefined;
	// A receipt is provenance, not a second, fallback canvas identity. Never advertise a
	// link for an unbuilt app or turn a failed handoff into a new, unrelated publication.
	const publish = async (content: { reference: GenUiFileReference } | { source: string }) => {
		if (input.action !== "show" && input.action !== "render")
			throw uiError("Expected a display action", 400);
		// Kit lookup and rendering can outlive the original permission check. A lost
		// permission is not the same as being admitted for a read-only preview.
		await check();
		if (previewOnly)
			return { notice: "Private preview only. This session cannot save to Artifacts." };
		const { title, description, usage, artifactId, handoffId } = input;
		const recordCanvas = deps.recordCanvas ?? (await import("../artifacts")).recordCanvasArtifact;
		const publication = {
			narratorId,
			toolUseId,
			toolCallId: binding.toolCallId,
			userId,
			signal: ctx.signal,
			assertCurrent,
			title,
			description,
			usage,
			artifactId,
			handoffId,
			...content,
		};
		let canvasId: string;
		try {
			canvasId = (await recordCanvas(publication)).id;
		} catch (error) {
			if (artifactId !== undefined || handoffId !== undefined || !isArtifactStorageError(error))
				throw error;
			await check();
			return { notice: "Private preview only. This version was not saved to Artifacts." };
		}
		const href = canvasHref({ canvasId });
		const label = (title || ("reference" in content ? content.reference.title : "Canvas")).replace(
			/[\[\]\\\n\r]/g,
			" ",
		);
		return { canvasId, href, notice: `Canvas link: [${label}](${href})\nArtifact: ${canvasId}` };
	};
	if (input.action === "render" && !appRender) {
		if (typeof input.source !== "string") throw uiError("render needs source or path", 400);
		const result = await executeKitAction({ ...input, source: input.source }, kitEnvironment);
		if (result.isError || input.wait) return result;
		const { canvasId, notice } = await publish({ source: input.source });
		return {
			...result,
			output: `${result.output}\n${notice}`,
			metadata: {
				...result.metadata,
				genUiInline: {
					...(result.metadata?.genUiInline as object),
					...(canvasId ? { canvasId } : { previewOnly: true }),
				},
			},
		};
	}
	if (input.action === "kit_status" || input.action === "kit_build")
		return executeKitAction(input, kitEnvironment);
	let directory: string;
	let fileMetadata: ToolResult["metadata"];
	if (appPath) {
		const valid = await validateDirectory(backend, workspace, appPath, ctx.signal);
		directory = valid.directory;
		await deps.authorizeRead(ctx, backend, valid.entryPath);
	} else {
		// Everything that is not an app render or a show creates a directory.
		if (input.action !== "create") throw uiError("Unsupported UI action", 400);
		if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,47}$/u.test(input.prefix))
			throw uiError("Invalid UI directory prefix", 400);
		if (!backend.mkdirExclusive)
			throw uiError(
				"Execution device needs an upgrade for exclusive directory creation; no local fallback",
			);
		const root = await workspaceRoot(backend, workspace, ctx.signal);
		const base = backend.paths.resolve(root, GEN_UI_DIRECTORY);
		if (
			!target.lexicalPath ||
			!target.canonicalPath ||
			!backend.paths.equals(base, target.lexicalPath) ||
			!backend.paths.equals(base, target.canonicalPath)
		)
			throw uiError("UI creation target differs from its frozen workspace", 409);
		// Validate the real persisted tool attempt before even allocating directories.
		await deps.admitCreate({ ctx, backend, toolName: "GenUI", filePath: base });
		for (const parent of [backend.paths.dirname(base), base]) {
			await checkedIdentity(backend, parent, ctx.signal);
			await deps.authorizeWrite(ctx, backend, parent);
			await check();
			await backend.mkdirExclusive(parent, { expectedResolvedPath: parent, signal: ctx.signal });
			if (!(await backend.statFile(parent, { signal: ctx.signal }))?.isDirectory)
				throw uiError("UI parent is not a directory");
		}
		directory = "";
		for (let attempt = 0; attempt < 8; attempt++) {
			const suffix = deps.nextId();
			if (!/^[A-Za-z0-9_-]{1,64}$/.test(suffix))
				throw uiError("Invalid generated directory identifier");
			const candidate = backend.paths.resolve(base, `${input.prefix}-${suffix}`);
			await checkedIdentity(backend, candidate, ctx.signal);
			await deps.authorizeWrite(ctx, backend, candidate);
			await check();
			if (
				await backend.mkdirExclusive(candidate, {
					expectedResolvedPath: candidate,
					signal: ctx.signal,
				})
			) {
				directory = candidate;
				break;
			}
		}
		if (!directory) throw uiError("Could not allocate a unique UI directory; retry", 409);
		const entry = backend.paths.resolve(directory, GEN_UI_ENTRY);
		await checkedIdentity(backend, entry, ctx.signal);
		await deps.authorizeWrite(ctx, backend, entry);
		await check();
		const recorded = await deps.change({
			ctx,
			backend,
			toolName: "GenUI",
			filePath: entry,
			exclusiveCreate: true,
			input,
			construct(before) {
				if (before.bytes !== null)
					throw new LocalFileValidationError("UI entry already exists; refusing overwrite");
				return {
					nextBytes: new TextEncoder().encode(TEMPLATE),
					lineStats: { added: TEMPLATE.split("\n").length - 1, removed: 0 },
					result: { output: `Created ${entry}` },
				};
			},
		});
		if (recorded) {
			fileMetadata = recorded.metadata;
		} else {
			if (backend.kind === "local")
				throw uiError("UI creation requires a bound local file-change journal", 409);
			// Same explicit compatibility boundary as remote Write/Edit: no v2
			// journal or exact rollback capability is claimed for this backend.
			await withFileWrite(
				{
					deviceId: backend.deviceId,
					pathFlavor: backend.pathFlavor as "posix" | "windows",
					canonicalPath: entry,
				},
				async () => {
					await boundedFileHistory(() => deps.snapshot(ctx, backend, entry)).catch(() => {});
					await check();
					await backend.writeFileBytes(entry, new TextEncoder().encode(TEMPLATE), {
						expectedResolvedPath: entry,
						exclusive: true,
						signal: ctx.signal,
						timeoutMs: 30_000,
					});
				},
				{ signal: ctx.signal },
			);
			fileMetadata = {
				diskOutcome: "applied",
				historyStatus: "unavailable",
				fileChangeHistoryUnavailable: true,
				fileChangeHistoryReason: "remote_journal_unsupported",
			};
		}
		try {
			await deps.track(ctx, backend, entry, Boolean(recorded?.metadata?.fileChangeEvidence));
		} catch {
			fileMetadata = {
				...fileMetadata,
				historyStatus: backend.kind === "local" ? "disabled" : "unavailable",
			};
		}
	}
	if (appPath) await check();
	// Which kit the preview will compile against, and whether the user is being asked
	// to build one. Advisory: a kit problem must never fail a file preview.
	const kitNotice = await kitNoticeFor(kitEnvironment);
	const reference: GenUiFileReference = {
		version: 1,
		toolUseId,
		toolCallId: binding.toolCallId,
		deviceId: backend.deviceId,
		workspaceKey: workspaceKey(workspace),
		cwd: workspace.cwd,
		directory,
		entry: GEN_UI_ENTRY,
		title:
			(input.action === "show" || input.action === "render") && input.title
				? input.title
				: backend.paths.basename(directory),
	};
	// An app render can hold the call open: its card comes from this call's own arguments,
	// not from the result, so waiting here never hides the UI the reader has to answer.
	const waits = appRender && input.wait === true;
	if (waits) {
		if (!toolUseId) throw uiError("This call cannot wait for a form; render it without wait", 400);
		assertRuntimeCanAskQuestion(policy);
	}
	const outcome = waits
		? await waitForGenUiForm({
				narratorId: ctx.narratorId,
				toolUseId,
				toolCallId: binding.toolCallId,
				signal: ctx.signal,
			})
		: undefined;
	const answer = outcome ? describeGenUiFormOutcome(outcome) : undefined;
	let output: string;
	if (input.action === "create") {
		output = `Created ${directory}/App.tsx. Edit it using ordinary file tools, then show this directory. The user sees nothing until you show it. ${FILE_APP_GUIDANCE}`;
	} else {
		if (answer) output = answer.output;
		else {
			const { canvasId, href, notice } = await publish({ reference });
			output = `Shown: ${directory}/App.tsx. ${FILE_APP_GUIDANCE}\n${notice}`;
			if (canvasId) {
				reference.canvasId = canvasId;
				output += `\nFor a decision, only after adding canvas.submit controls: ${JSON.stringify({ action: "request", canvas: href })}`;
			}
		}
		output += `\nInspect: ${JSON.stringify({ action: "inspect", toolUseId, toolCallId: binding.toolCallId })}`;
	}
	return withFileHistoryNotice(
		{
			output,
			...(answer?.isError ? { isError: true } : {}),
			title: reference.title,
			metadata: {
				...fileMetadata,
				genUi:
					appPath && !answer && !reference.canvasId
						? { ...reference, previewOnly: true }
						: reference,
				...(appPath
					? {
							genUiShow: {
								version: 1,
								shownAt: new Date().toISOString(),
								...(!answer && !reference.canvasId ? { previewOnly: true } : {}),
								...(input.action === "show" ? { display: input.display ?? "panel" } : {}),
								size: (input.action === "create" ? undefined : input.size) ?? "md",
							},
						}
					: {}),
				...(outcome ? { genUiForm: { version: 1, status: outcome.status } } : {}),
				...(kitNotice ? { genUiKit: kitNotice } : {}),
			},
		},
		ctx.locale,
	);
}
