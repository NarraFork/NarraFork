import { createHash } from "node:crypto";
import { readQueryFirst, type ReadQueryOptions } from "@server/db/worker-read";
import {
	FILE_PANEL_PAGE_BYTES,
	FILE_REFERENCE_AUTHORIZE_CONCURRENCY,
	FILE_REFERENCE_READ_CONCURRENCY,
	FILE_REFERENCE_READ_TIMEOUT_MS,
	FILE_REFERENCE_SEARCH_TIMEOUT_MS,
	type FilePanelInfo,
	type FilePanelPage,
	type FileReference,
	type FileReferenceCandidate,
	type FileReferencePreview,
	type FileReferenceSearchResult,
	type FileReferenceSnapshot,
	type FileSelection,
	type FileTarget,
	MAX_FILE_PANEL_BYTES,
	MAX_FILE_REFERENCE_PATH_CHARS,
	MAX_FILE_REFERENCE_SEARCH_BYTES,
	MAX_FILE_REFERENCE_SEARCH_RESULTS,
	MAX_FILE_REFERENCE_SOURCE_BYTES,
	MAX_FILE_REFERENCE_TEXT_BYTES,
	MAX_FILE_REFERENCE_TOTAL_TEXT_BYTES,
} from "@shared/file-reference";
import {
	getFileReferenceImageMimeType,
	MAX_FILE_REFERENCE_IMAGE_BYTES,
} from "@shared/file-reference-image";
import { recordedDeviceDirectory } from "@shared/workspace-directories";
import type { DeviceSummary, ExecutionBackend, FileStat } from "../lib/agent/execution/backend";
import { AppError, NotFoundError, zodValidationError } from "../lib/errors";
import { isPlanModeTrait } from "../lib/narrator-utils";
import { resolveEffectiveRelaxedPlan } from "../lib/permission-modes";
import {
	fileReferencesSchema,
	fileTargetSchema,
	resolveFileReferencesSchema,
	searchFileReferencesSchema,
} from "../lib/validators/file-references";
import type { CompiledExecutionPolicy } from "./execution-policy/compiler";
import { pathAuthorizationConcurrency } from "./execution-policy/path-probes";
import { createExecutionTargetContext } from "./execution-policy/target-context";
import type { ExecutionTargetContext } from "./execution-policy/types";
import type { IntegrationResourceBinding } from "./integration-resource-binding-service";
import type { OAuthNarratorRuntimePolicy } from "./oauth-narrator-runtime-policy";

export interface FileReferenceSearchInput {
	q: string;
	deviceId?: string;
	directory?: string;
}
export interface FileReferenceService {
	filePanelInfo(
		narratorId: string,
		userId: string,
		target: FileTarget,
		signal?: AbortSignal,
	): Promise<FilePanelInfo>;
	filePanelPage(
		narratorId: string,
		userId: string,
		target: FileTarget,
		offset: number,
		signal?: AbortSignal,
	): Promise<FilePanelPage>;
	captureFileReferences(
		narratorId: string,
		userId: string,
		references: readonly FileReference[],
		signal?: AbortSignal,
	): Promise<FileReferenceSnapshot[]>;
	resolveFileReferences(
		narratorId: string,
		userId: string,
		targets: readonly FileTarget[],
		signal?: AbortSignal,
	): Promise<FileTarget[]>;
	previewFileReference(
		narratorId: string,
		userId: string,
		target: FileTarget,
		signal?: AbortSignal,
	): Promise<FileReferencePreview>;
	previewFileReferenceImage(
		narratorId: string,
		userId: string,
		target: FileTarget,
		signal?: AbortSignal,
	): Promise<{ bytes: Uint8Array; mimeType: string }>;
	searchFileReferences(
		narratorId: string,
		userId: string,
		input: FileReferenceSearchInput,
		signal?: AbortSignal,
	): Promise<FileReferenceSearchResult>;
}
export interface FileReferenceScope {
	narratorId: string;
	userId: string;
	cwd: string;
	defaultDeviceId: string;
	/** Per-device directories recorded by a directory switch. */
	workspaceDirectories?: unknown;
	/** Committed workspace context; the legacy source for a remote device's directory. */
	workspaceContext?: { deviceId?: string | null; cwd?: string | null } | null;
	devices: readonly DeviceSummary[];
	permissionMode: string;
	runtimePolicy?: OAuthNarratorRuntimePolicy | null;
}
export interface FileReferenceDependencies {
	/** Must authorize the actual user, not the narrator owner or last acting user. */
	loadScope(
		narratorId: string,
		userId: string,
		need: "read" | "write",
		options?: Pick<ReadQueryOptions, "signal" | "timeoutMs" | "deadlineAt">,
	): Promise<FileReferenceScope>;
	getBackend(deviceId: string): ExecutionBackend | Promise<ExecutionBackend>;
	readDecision(
		scope: FileReferenceScope,
		context: ExecutionTargetContext,
	): Promise<"allow" | "ask" | "deny">;
	/** `memo` is shared by one Operation only and drops with it. */
	isSecretPath(
		context: ExecutionTargetContext,
		path: string,
		memo?: Map<string, unknown>,
	): boolean | Promise<boolean>;
	decode(bytes: Uint8Array): Promise<{ text: string; encoding: string }>;
	report?(event: {
		operation: string;
		elapsedMs: number;
		failed: boolean;
		truncated: boolean;
	}): void;
}

/** A remote device's workspace directory: the one recorded for it, else its default. */
function remoteWorkspaceCwd(scope: FileReferenceScope, backend: ExecutionBackend): string | null {
	return recordedDeviceDirectory(scope, backend.deviceId)?.cwd ?? backend.defaultCwd ?? null;
}

/**
 * The workspace identity the editor compares canonical file paths against.
 *
 * A directory switch stores the spelling the user chose, which may be a symlink; a
 * canonical file path would never be "inside" that spelling.
 *
 * The directory itself may be gone: a stored conflict version stays readable after
 * deletion, and the executor still resolves the path from its allowed root, so only
 * the runtime generation must hold here.
 */
async function remoteWorkspaceIdentity(backend: ExecutionBackend, cwd: string): Promise<string> {
	const identity = await backend.resolvePathIdentity(cwd);
	if (identity.runtimeGeneration !== backend.runtimeGeneration)
		throw failure("IDENTITY_CHANGED", "Working directory identity is unavailable", 409);
	return identity.canonicalPath;
}

function failure(code: string, message: string, status = 400): AppError {
	return new AppError(message, status, `FILE_REFERENCE_${code}`);
}

function publicFailure(error: unknown): AppError {
	if (error instanceof AppError) return error;
	if (error instanceof Error) {
		if (error.name === "DeviceCapabilityError")
			return failure(
				"UNSUPPORTED",
				"Upgrade the executor: this file reference operation requires bounded filesystem capabilities",
				422,
			);
		if (error.name === "DeviceConnectionChangedError")
			return failure(
				"IDENTITY_CHANGED",
				"Execution device reconnected; retry the file reference",
				409,
			);
		if (error.name === "DeviceOfflineError" || error.name === "ExecutionTargetError")
			return failure(
				"DEVICE_OFFLINE",
				"Execution device is offline; no local fallback is permitted",
				503,
			);
		if (/timed out|deadline exceeded/i.test(error.message))
			return failure("TIMEOUT", "File reference operation exceeded its time budget", 408);
	}
	return failure(
		"UNAVAILABLE",
		"File reference could not be read safely; check its path, device and Read policy",
		422,
	);
}
/** Pure Read decision shared by the production permission path and isolated regressions. */
export function evaluateFileReferenceReadPolicy(
	scope: Pick<FileReferenceScope, "permissionMode" | "runtimePolicy">,
	context: ExecutionTargetContext,
	policy: Pick<CompiledExecutionPolicy, "evaluatePath">,
): "allow" | "ask" | "deny" {
	const path = context.target.canonicalPath;
	if (!path) return "deny";
	const runtime = scope.runtimePolicy;
	let mode = runtime?.permissionMode ?? scope.permissionMode;
	if (runtime) {
		if (!runtime.allowedTools.has("Read") || !context.deviceClass) return "deny";
		const deviceLevel = runtime.policy.deviceAccess[context.deviceClass];
		if (deviceLevel !== "readOnly" && deviceLevel !== "readWrite") return "deny";
		// Same hard read-only device ceiling as narrator-permission's decisionPermMode:
		// selecting bypass for the narrator does not grant unrestricted paths on this device.
		// This HTTP path never runs danger reflection, so it also keeps a stricter live
		// runtime readOnly/dontAsk mode rather than promoting it for a readWrite device.
		if (deviceLevel === "readOnly" && mode === "bypassPermissions") mode = "readOnly";
	}
	const decision = policy.evaluatePath({ path, operation: "read" }).decision;
	if (decision === "deny" || decision === "allow") return decision;
	if (mode === "dontAsk") return "deny";
	if (mode === "bypassPermissions") return "allow";
	if (context.paths.contains(context.target.cwd, path)) return "allow";
	return mode === "readOnly" ? "deny" : "ask";
}

/** The saved decoded document hash is also the /fs/edit-source optimistic lock token. */
export function hashFileReferenceText(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** Validate coordinates against real saved text; the only EOF adaptation is whole-line end+1. */
export function selectFileReferenceText(
	text: string,
	selection?: FileSelection,
): { text: string; selection?: FileSelection } {
	if (!selection) return { text };
	const starts = [0];
	const ends: number[] = [];
	for (let i = 0; i < text.length; i++) {
		if (text[i] === "\n" || text[i] === "\r") {
			ends.push(i);
			if (text[i] === "\r" && text[i + 1] === "\n") i++;
			starts.push(i + 1);
		}
	}
	ends.push(text.length);
	const resolved = { ...selection };
	if (resolved.endLineNumber === starts.length + 1 && resolved.endColumn === 1) {
		resolved.endLineNumber = starts.length;
		resolved.endColumn = text.length - starts[starts.length - 1] + 1;
	}
	const offset = (line: number, column: number): number => {
		if (
			!Number.isSafeInteger(line) ||
			!Number.isSafeInteger(column) ||
			line < 1 ||
			line > starts.length ||
			column < 1 ||
			column > ends[line - 1] - starts[line - 1] + 1
		) {
			throw failure("INVALID_SELECTION", "File selection is outside the saved document");
		}
		return starts[line - 1] + column - 1;
	};
	const start = offset(resolved.startLineNumber, resolved.startColumn);
	const end = offset(resolved.endLineNumber, resolved.endColumn);
	if (end < start) throw failure("INVALID_SELECTION", "Selection end precedes start");
	return { text: text.slice(start, end), selection: resolved };
}

/** Shared bounded UTF-8 decoding for reference and legacy read-only panels. */
export function decodeFilePanelPage(
	info: FilePanelInfo,
	bytes: Uint8Array,
	offset: number,
	readOffset: number,
): FilePanelPage {
	let start = offset - readOffset;
	while (start > 0 && (bytes[start] & 0xc0) === 0x80) start--;
	const actualOffset = readOffset + start;
	const pageBytes = bytes.subarray(start, start + FILE_PANEL_PAGE_BYTES);
	let content: string;
	try {
		content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(pageBytes, {
			stream: actualOffset + pageBytes.byteLength < info.size,
		});
	} catch {
		throw failure("BINARY", "File panels require valid UTF-8 text", 415);
	}
	if (content.includes("\0")) throw failure("BINARY", "Only text files can be paged", 415);
	const next = actualOffset + Buffer.byteLength(content, "utf8");
	if (next <= offset && offset < info.size)
		throw failure("UNAVAILABLE", "Page read made no progress", 422);
	return { ...info, offset: actualOffset, nextOffset: next < info.size ? next : null, content };
}

export class Operation {
	readonly controller = new AbortController();
	readonly authorizedContexts = new Map<string, ExecutionTargetContext>();
	readonly memo = new Map<string, unknown>();
	readonly startedAt = Date.now();
	readonly deadline: number;
	private timer: ReturnType<typeof setTimeout>;
	private relay: () => void;
	constructor(
		readonly timeoutMs: number,
		private external?: AbortSignal,
	) {
		this.deadline = this.startedAt + timeoutMs;
		this.relay = () =>
			this.controller.abort(failure("CANCELLED", "File reference operation cancelled", 499));
		this.timer = setTimeout(
			() =>
				this.controller.abort(
					failure("TIMEOUT", "File reference operation exceeded its time budget", 408),
				),
			timeoutMs,
		);
		if (external?.aborted) this.relay();
		else external?.addEventListener("abort", this.relay, { once: true });
	}
	get signal(): AbortSignal {
		return this.controller.signal;
	}
	get remaining(): number {
		return Math.max(1, this.deadline - Date.now());
	}
	check(): void {
		if (Date.now() >= this.deadline && !this.signal.aborted)
			this.controller.abort(
				failure("TIMEOUT", "File reference operation exceeded its time budget", 408),
			);
		this.signal.throwIfAborted();
	}
	async wait<T>(work: () => Promise<T>): Promise<T> {
		this.check();
		let abort: () => void = () => {};
		try {
			const result = await Promise.race([
				work(),
				new Promise<never>((_, reject) => {
					abort = () => reject(this.signal.reason);
					this.signal.addEventListener("abort", abort, { once: true });
					if (this.signal.aborted) abort();
				}),
			]);
			this.check();
			return result;
		} finally {
			this.signal.removeEventListener("abort", abort);
		}
	}
	close(): void {
		clearTimeout(this.timer);
		this.external?.removeEventListener("abort", this.relay);
	}
}

interface DeviceContext {
	backend: ExecutionBackend;
	cwd: string;
	generation: number;
}

type RuntimeDeviceClass = "host" | "global" | "selfRegistered";
const runtimeDeviceClasses = new WeakMap<
	FileReferenceScope,
	Map<string, Promise<RuntimeDeviceClass>>
>();

/** One binding lookup per scope snapshot and device; a fresh recheck scope reads fresh rows. */
export function resolveRuntimeDeviceClass(
	scope: FileReferenceScope,
	deviceId: string,
	loadBinding: (
		deviceId: string,
	) => Promise<Pick<
		IntegrationResourceBinding,
		"sourceType" | "sourceId" | "authorityType" | "authorityId"
	> | null>,
): Promise<RuntimeDeviceClass> {
	if (deviceId === "local") return Promise.resolve("host");
	const runtime = scope.runtimePolicy;
	if (!runtime) throw new Error("Runtime policy is required for device-class lookup");
	let classes = runtimeDeviceClasses.get(scope);
	if (!classes) {
		classes = new Map();
		runtimeDeviceClasses.set(scope, classes);
	}
	let pending = classes.get(deviceId);
	if (!pending) {
		pending = loadBinding(deviceId).then((binding) =>
			binding?.sourceType === "oauth_client" &&
			binding.sourceId === runtime.clientId &&
			binding.authorityType === "oauth_grant" &&
			binding.authorityId === runtime.grantId
				? "selfRegistered"
				: "global",
		);
		classes.set(deviceId, pending);
	}
	return pending;
}

export interface LocalSecretRoots {
	platformHome: string;
	userHome: string;
}

/** Canonical protected roots for local secret checks, resolved once per operation memo. */
export function resolveLocalSecretRoots(
	backend: ExecutionBackend,
	memo?: Map<string, unknown>,
): Promise<LocalSecretRoots> {
	const key = `secret-roots:${backend.kind}:${backend.deviceId}:${backend.runtimeGeneration}`;
	const cached = memo?.get(key) as Promise<LocalSecretRoots> | undefined;
	if (cached) return cached;
	// Canonicalize the protected roots too: a symlinked custom NARRAFORK_HOME must
	// not make its settings/database readable through the target's physical spelling.
	const pending = (async () => {
		const [{ getHome }, { narraforkDir }] = await Promise.all([
			import("../lib/platform"),
			import("../lib/settings"),
		]);
		const [platformHome, userHome] = await Promise.all([
			backend.resolvePathIdentity(narraforkDir),
			backend.resolvePathIdentity(getHome()),
		]);
		return { platformHome: platformHome.canonicalPath, userHome: userHome.canonicalPath };
	})();
	memo?.set(key, pending);
	return pending;
}

interface AuthorizedFile {
	device: DeviceContext;
	context: ExecutionTargetContext;
	target: FileTarget;
	stat: FileStat;
}

export function createFileReferenceService(
	deps: FileReferenceDependencies,
	budgets: { readTimeoutMs?: number; searchTimeoutMs?: number } = {},
): FileReferenceService {
	async function run<T>(
		operation: string,
		narratorId: string,
		userId: string,
		need: "read" | "write",
		signal: AbortSignal | undefined,
		execute: (
			scope: FileReferenceScope,
			op: Operation,
			devices: Map<string, Promise<DeviceContext>>,
		) => Promise<T>,
	): Promise<T> {
		const limit =
			operation === "search"
				? Math.min(
						budgets.searchTimeoutMs ?? FILE_REFERENCE_SEARCH_TIMEOUT_MS,
						FILE_REFERENCE_SEARCH_TIMEOUT_MS,
					)
				: Math.min(
						budgets.readTimeoutMs ?? FILE_REFERENCE_READ_TIMEOUT_MS,
						FILE_REFERENCE_READ_TIMEOUT_MS,
					);
		const op = new Operation(limit, signal);
		const devices = new Map<string, Promise<DeviceContext>>();
		let failed = true;
		let truncated = false;
		try {
			if (!userId || !narratorId) throw new NotFoundError("Narrator", narratorId);
			const scope = await op.wait(() =>
				deps.loadScope(narratorId, userId, need, { signal: op.signal, deadlineAt: op.deadline }),
			);
			const result = await op.wait(() => execute(scope, op, devices));
			// Recheck ACL/device availability before releasing results. No long-lived auth cache.
			const current = await op.wait(() =>
				deps.loadScope(narratorId, userId, need, { signal: op.signal, deadlineAt: op.deadline }),
			);
			if (current.cwd !== scope.cwd)
				throw failure(
					"IDENTITY_CHANGED",
					"Narrator working directory changed during file reference operation",
					409,
				);
			const authorized = [...op.authorizedContexts.values()];
			const remote = authorized.some((context) => context.backend.kind === "remote");
			await mapBounded(
				authorized,
				op,
				async (context) => {
					if ((await op.wait(() => deps.readDecision(current, context))) !== "allow")
						throw failure("FORBIDDEN", "Read policy changed during file reference operation", 403);
				},
				pathAuthorizationConcurrency(
					remote ? "remote" : "local",
					FILE_REFERENCE_AUTHORIZE_CONCURRENCY,
				),
			);
			for (const [id, pending] of devices) {
				assertDeviceAllowed(current, id);
				const original = await pending;
				const fresh = await op.wait(() => Promise.resolve(deps.getBackend(id)));
				if (
					fresh.deviceId !== id ||
					fresh.kind !== original.backend.kind ||
					fresh.runtimeGeneration !== original.generation ||
					fresh.pathFlavor !== original.backend.pathFlavor
				)
					throw failure(
						"IDENTITY_CHANGED",
						"Execution device changed during file reference operation",
						409,
					);
			}
			op.check();
			failed = false;
			truncated = !!(
				result &&
				typeof result === "object" &&
				"truncated" in result &&
				result.truncated
			);
			return result;
		} catch (error) {
			const exposed = publicFailure(op.signal.aborted ? op.signal.reason : error);
			op.controller.abort(exposed);
			throw exposed;
		} finally {
			op.close();
			deps.report?.({ operation, elapsedMs: Date.now() - op.startedAt, failed, truncated });
		}
	}
	function assertDeviceAllowed(scope: FileReferenceScope, id: string): void {
		if (id !== "local") {
			const allowed = scope.devices.find((device) => device.id === id);
			if (!allowed)
				throw failure("FORBIDDEN", "Device is not authorized for this user and narrator", 403);
			if (!allowed.online)
				throw failure(
					"DEVICE_OFFLINE",
					"Remote execution device is offline; no local fallback is permitted",
					503,
				);
		}
		const runtime = scope.runtimePolicy;
		if (
			runtime &&
			(id === "local" ? !runtime.allowLocalExecution : !runtime.deviceIds.includes(id))
		)
			throw failure("FORBIDDEN", "Narrator runtime policy denies this device", 403);
	}
	function deviceFor(
		scope: FileReferenceScope,
		id: string,
		op: Operation,
		devices: Map<string, Promise<DeviceContext>>,
	): Promise<DeviceContext> {
		assertDeviceAllowed(scope, id);
		let result = devices.get(id);
		if (!result) {
			result = (async () => {
				const backend = await op.wait(() => Promise.resolve(deps.getBackend(id)));
				if (
					backend.deviceId !== id ||
					(id === "local" ? backend.kind !== "local" : backend.kind !== "remote")
				)
					throw failure("IDENTITY_CHANGED", "Execution backend identity mismatch", 409);
				const remote = backend as ExecutionBackend & {
					supportsFsStatResolvedPath?: boolean;
					supportsFsReadAtomicResolvedPath?: boolean;
					supportsFsReadBounded?: boolean;
				};
				if (
					backend.kind === "remote" &&
					(remote.supportsFsStatResolvedPath !== true ||
						remote.supportsFsReadAtomicResolvedPath !== true ||
						remote.supportsFsReadBounded !== true)
				)
					throw failure(
						"UNSUPPORTED",
						"Upgrade the executor: canonical path, atomic read and fs.read.bounded.v1 capabilities are required",
						422,
					);
				const cwd = backend.kind === "remote" ? remoteWorkspaceCwd(scope, backend) : scope.cwd;
				if (!cwd || !backend.paths.isAbsolute(cwd))
					throw failure("INVALID_TARGET", "Execution device has no absolute working directory");
				// Policy canonicalization must receive the same cancellation and deadline.
				const bounded = new Proxy(backend, {
					get(target, key) {
						if (key === "resolvePathIdentity")
							return (path: string) =>
								op.wait(() =>
									target.resolvePathIdentity(path, { signal: op.signal, timeoutMs: op.remaining }),
								);
						const value = Reflect.get(target, key, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
				const cwdIdentity = await bounded.resolvePathIdentity(cwd);
				if (!cwdIdentity.exists || cwdIdentity.runtimeGeneration !== backend.runtimeGeneration)
					throw failure("IDENTITY_CHANGED", "Working directory identity is unavailable", 409);
				return {
					backend: bounded,
					cwd: cwdIdentity.canonicalPath,
					generation: backend.runtimeGeneration,
				};
			})();
			devices.set(id, result);
		}
		return result;
	}
	async function authorize(
		scope: FileReferenceScope,
		input: FileTarget,
		op: Operation,
		devices: Map<string, Promise<DeviceContext>>,
		directory: boolean | "any" = false,
	): Promise<AuthorizedFile> {
		const device = await deviceFor(scope, input.deviceId, op, devices);
		const { backend } = device;
		if (
			/^[a-z][a-z\d+.-]*:\/\//i.test(input.path) ||
			(backend.pathFlavor !== "windows" && /^[a-z]:[\\/]/i.test(input.path)) ||
			(backend.pathFlavor === "windows" &&
				(/^[a-z]:[^\\/]/i.test(input.path) ||
					/^[\\/]{2}[?.]/.test(input.path) ||
					input.path.replace(/^[a-z]:/i, "").includes(":")))
		)
			throw failure("INVALID_TARGET", "File path does not match the target device path grammar");
		const lexical = backend.paths.resolve(device.cwd, input.path);
		if (!backend.paths.isAbsolute(lexical) || lexical.length > MAX_FILE_REFERENCE_PATH_CHARS)
			throw failure("INVALID_TARGET", "File path must resolve to a bounded absolute path");
		// One stat per authorization supplies both the canonical identity and the file type.
		const stat = await op.wait(() =>
			backend.statFile(lexical, { signal: op.signal, timeoutMs: op.remaining }),
		);
		if (backend.runtimeGeneration !== device.generation)
			throw failure(
				"IDENTITY_CHANGED",
				"Execution device changed during file reference operation",
				409,
			);
		const identity = stat?.resolvedPath
			? {
					lexicalPath: lexical,
					canonicalPath: stat.resolvedPath,
					exists: true,
					runtimeGeneration: device.generation,
				}
			: await op.wait(() =>
					backend.resolvePathIdentity(lexical, {
						signal: op.signal,
						timeoutMs: op.remaining,
					}),
				);
		const context = await op.wait(() =>
			createExecutionTargetContext({
				backend,
				target: {
					deviceId: input.deviceId,
					backendKind: backend.kind,
					cwd: device.cwd,
					lexicalPath: lexical,
					pathFlavor: backend.pathFlavor,
					runtimeGeneration: device.generation,
					selectionSource: "explicit",
				},
				identity,
			}),
		);
		const canonical = context.target.canonicalPath;
		if (
			!canonical ||
			!backend.paths.isAbsolute(canonical) ||
			canonical.length > MAX_FILE_REFERENCE_PATH_CHARS ||
			(backend.pathFlavor === "windows" && canonical.replace(/^[a-z]:/i, "").includes(":"))
		)
			throw failure("INVALID_TARGET", "Canonical file identity is invalid");
		if (
			await op.wait(
				async () =>
					(await deps.isSecretPath(context, lexical, op.memo)) ||
					(!backend.paths.equals(lexical, canonical) &&
						(await deps.isSecretPath(context, canonical, op.memo))),
			)
		)
			throw failure("FORBIDDEN", "Secret paths cannot be used as file references", 403);
		const decision = await op.wait(() => deps.readDecision(scope, context));
		if (decision !== "allow")
			throw failure(
				"FORBIDDEN",
				decision === "ask"
					? "Read permission requires approval; selecting # is not a Read approval"
					: "Read policy denies this file reference",
				403,
			);
		if (!stat) throw new NotFoundError("File", input.path);
		if (
			!stat.resolvedPath ||
			!backend.paths.equals(stat.resolvedPath, canonical) ||
			backend.runtimeGeneration !== device.generation
		)
			throw failure("IDENTITY_CHANGED", "File canonical identity changed", 409);
		if (directory !== "any" && (directory ? !stat.isDirectory : !stat.isFile))
			throw failure(
				"INVALID_TARGET",
				directory
					? "Search root must be a directory"
					: "Only individual text files can be referenced",
			);
		op.authorizedContexts.set(
			JSON.stringify([input.deviceId, backend.paths.identityKey(canonical)]),
			context,
		);
		return {
			device,
			context,
			stat,
			target: {
				deviceId: input.deviceId,
				path: canonical,
				...(input.selection ? { selection: input.selection } : {}),
			},
		};
	}
	async function read(
		scope: FileReferenceScope,
		input: FileTarget,
		op: Operation,
		devices: Map<string, Promise<DeviceContext>>,
		expectedHash?: string,
	) {
		const file = await authorize(scope, input, op, devices);
		if (file.stat.size > MAX_FILE_REFERENCE_SOURCE_BYTES)
			throw failure("SOURCE_TOO_LARGE", "Source file exceeds 1 MiB; choose a smaller file", 413);
		const result = await op.wait(() =>
			file.device.backend.readFileBytes(file.context.target.lexicalPath as string, {
				maxBytes: MAX_FILE_REFERENCE_SOURCE_BYTES,
				expectedResolvedPath: file.target.path,
				signal: op.signal,
				timeoutMs: op.remaining,
			}),
		);
		if (
			!result.resolvedPath ||
			!file.context.paths.equals(result.resolvedPath, file.target.path) ||
			file.device.backend.runtimeGeneration !== file.device.generation
		)
			throw failure(
				"IDENTITY_CHANGED",
				"Atomic read did not verify the authorized file identity",
				409,
			);
		if (
			result.truncated ||
			result.totalSize > MAX_FILE_REFERENCE_SOURCE_BYTES ||
			result.bytes.byteLength > MAX_FILE_REFERENCE_SOURCE_BYTES
		)
			throw failure(
				"SOURCE_TOO_LARGE",
				"Source file exceeds 1 MiB; partial references are not accepted",
				413,
			);
		const decoded = await op.wait(() => deps.decode(result.bytes));
		if (decoded.text.includes("\0"))
			throw failure("BINARY", "Only text files can be referenced", 415);
		const hash = hashFileReferenceText(decoded.text);
		if (expectedHash !== undefined && expectedHash !== hash)
			throw failure(
				"STALE",
				"Saved file has changed; reload or save your selection before sending",
				409,
			);
		const selected = selectFileReferenceText(decoded.text, input.selection);
		return {
			...file,
			target: { ...file.target, ...(selected.selection ? { selection: selected.selection } : {}) },
			content: decoded.text,
			encoding: decoded.encoding,
			selectedText: selected.text,
			hash,
		};
	}
	async function mapBounded<T, R>(
		items: readonly T[],
		op: Operation,
		work: (value: T) => Promise<R>,
		concurrency = FILE_REFERENCE_READ_CONCURRENCY,
	): Promise<R[]> {
		const results = new Array<R>(items.length);
		let next = 0;
		await Promise.all(
			Array.from({ length: Math.min(concurrency, items.length) }, async () => {
				while (next < items.length) {
					op.check();
					const index = next++;
					try {
						results[index] = await work(items[index]);
					} catch (error) {
						op.controller.abort(error);
						throw error;
					}
				}
			}),
		);
		return results;
	}
	function panelInfo(file: AuthorizedFile, size = file.stat.size): FilePanelInfo {
		if (!Number.isSafeInteger(size) || size < 0)
			throw failure("UNAVAILABLE", "Invalid file panel source size", 422);
		return { target: file.target, fileName: file.context.paths.basename(file.target.path), size };
	}
	return {
		async filePanelInfo(narratorId, userId, target, signal) {
			const parsed = fileTargetSchema.safeParse(target);
			if (!parsed.success) throw zodValidationError(parsed.error);
			return run("panel-info", narratorId, userId, "read", signal, async (scope, op, devices) =>
				panelInfo(await authorize(scope, parsed.data, op, devices)),
			);
		},
		async filePanelPage(narratorId, userId, target, offset, signal) {
			const parsed = fileTargetSchema.safeParse(target);
			if (!parsed.success) throw zodValidationError(parsed.error);
			if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_FILE_PANEL_BYTES)
				throw failure("INVALID_OFFSET", "Invalid file panel byte offset");
			return run("panel-page", narratorId, userId, "read", signal, async (scope, op, devices) => {
				const file = await authorize(scope, parsed.data, op, devices);
				panelInfo(file);
				if (file.stat.size > MAX_FILE_PANEL_BYTES)
					throw failure("SOURCE_TOO_LARGE", "File panel source exceeds 1 GiB", 413);
				if (offset > file.stat.size) throw failure("INVALID_OFFSET", "Offset is beyond EOF");
				const readOffset = Math.max(0, offset - 3);
				const readLimit = FILE_PANEL_PAGE_BYTES + (offset - readOffset);
				const result = await op.wait(() =>
					file.device.backend.readFileBytes(file.context.target.lexicalPath as string, {
						offset: readOffset,
						maxBytes: readLimit,
						expectedResolvedPath: file.target.path,
						signal: op.signal,
						timeoutMs: op.remaining,
					}),
				);
				if (
					!result.resolvedPath ||
					!file.context.paths.equals(result.resolvedPath, file.target.path) ||
					file.device.backend.runtimeGeneration !== file.device.generation
				)
					throw failure("IDENTITY_CHANGED", "Atomic page read identity changed", 409);
				const info = panelInfo(file, result.totalSize);
				if (info.size > MAX_FILE_PANEL_BYTES)
					throw failure("SOURCE_TOO_LARGE", "File panel source exceeds 1 GiB", 413);
				if (
					result.bytes.byteLength > readLimit ||
					offset > info.size ||
					readOffset + result.bytes.byteLength > info.size
				)
					throw failure("UNAVAILABLE", "Invalid bounded page response", 422);
				return decodeFilePanelPage(info, result.bytes, offset, readOffset);
			});
		},
		async captureFileReferences(narratorId, userId, references, signal) {
			const parsed = fileReferencesSchema.safeParse(references);
			if (!parsed.success) throw zodValidationError(parsed.error);
			return run("capture", narratorId, userId, "write", signal, async (scope, op, devices) => {
				let totalBytes = 0;
				const snapshots = await mapBounded(
					parsed.data,
					op,
					async (reference): Promise<FileReferenceSnapshot> => {
						const file = await read(scope, reference, op, devices, reference.expectedHash);
						const bytes = Buffer.byteLength(file.selectedText, "utf8");
						totalBytes += bytes;
						if (
							bytes > MAX_FILE_REFERENCE_TEXT_BYTES ||
							totalBytes > MAX_FILE_REFERENCE_TOTAL_TEXT_BYTES
						)
							throw failure(
								"SNAPSHOT_TOO_LARGE",
								"Reference text exceeds 32 KiB per reference or 128 KiB per message; select a smaller range",
								413,
							);
						return {
							type: "file_reference",
							reference: { ...reference, ...file.target },
							snapshotText: file.selectedText,
							snapshotHash: hashFileReferenceText(file.selectedText),
							capturedAt: new Date().toISOString(),
						};
					},
				);
				const canonicalMetadata = fileReferencesSchema.safeParse(
					snapshots.map((snapshot) => snapshot.reference),
				);
				if (!canonicalMetadata.success) throw zodValidationError(canonicalMetadata.error);
				return snapshots;
			});
		},
		async resolveFileReferences(narratorId, userId, targets, signal) {
			const parsed = resolveFileReferencesSchema.safeParse({ targets });
			if (!parsed.success) throw zodValidationError(parsed.error);
			return run("resolve", narratorId, userId, "read", signal, async (scope, op, devices) => {
				const targets = await mapBounded(parsed.data.targets, op, async (target) => {
					const file = await authorize(scope, target, op, devices);
					// Large panels retain coordinate hints without reading/hash-decoding the document.
					if (target.selection && file.stat.size <= MAX_FILE_REFERENCE_SOURCE_BYTES)
						return (await read(scope, target, op, devices)).target;
					return file.target;
				});
				const canonicalMetadata = resolveFileReferencesSchema.safeParse({ targets });
				if (!canonicalMetadata.success) throw zodValidationError(canonicalMetadata.error);
				return targets;
			});
		},
		async previewFileReference(narratorId, userId, target, signal) {
			const parsed = fileTargetSchema.safeParse(target);
			if (!parsed.success) throw zodValidationError(parsed.error);
			return run("preview", narratorId, userId, "read", signal, async (scope, op, devices) => {
				const file = await read(scope, parsed.data, op, devices);
				return {
					target: file.target,
					content: file.content,
					hash: file.hash,
					encoding: file.encoding,
					fileName: file.context.paths.basename(file.target.path),
				};
			});
		},
		async previewFileReferenceImage(narratorId, userId, target, signal) {
			const parsed = fileTargetSchema.safeParse(target);
			if (!parsed.success) throw zodValidationError(parsed.error);
			return run(
				"image-preview",
				narratorId,
				userId,
				"read",
				signal,
				async (scope, op, devices) => {
					const file = await authorize(scope, parsed.data, op, devices);
					const mimeType = getFileReferenceImageMimeType(file.target.path);
					if (!mimeType)
						throw failure(
							"UNSUPPORTED_IMAGE",
							"File extension is not an allowed image format",
							415,
						);
					if (file.stat.size > MAX_FILE_REFERENCE_IMAGE_BYTES)
						throw failure("SOURCE_TOO_LARGE", "Image exceeds 25 MiB", 413);
					const result = await op.wait(() =>
						file.device.backend.readFileBytes(file.context.target.lexicalPath as string, {
							maxBytes: MAX_FILE_REFERENCE_IMAGE_BYTES,
							expectedResolvedPath: file.target.path,
							signal: op.signal,
							timeoutMs: op.remaining,
						}),
					);
					if (
						!result.resolvedPath ||
						!file.context.paths.equals(result.resolvedPath, file.target.path) ||
						file.device.backend.runtimeGeneration !== file.device.generation
					)
						throw failure("IDENTITY_CHANGED", "Atomic image read identity changed", 409);
					if (
						result.truncated ||
						result.totalSize > MAX_FILE_REFERENCE_IMAGE_BYTES ||
						result.bytes.byteLength > MAX_FILE_REFERENCE_IMAGE_BYTES
					)
						throw failure(
							"SOURCE_TOO_LARGE",
							"Image exceeds 25 MiB; partial images are not accepted",
							413,
						);
					return { bytes: result.bytes, mimeType };
				},
			);
		},
		async searchFileReferences(narratorId, userId, input, signal) {
			const parsed = searchFileReferencesSchema.safeParse(input);
			if (!parsed.success) throw zodValidationError(parsed.error);
			return run("search", narratorId, userId, "read", signal, async (scope, op, devices) => {
				const query = parsed.data.q.trim();
				if (!query) return { entries: [], truncated: false };
				const deviceId = parsed.data.deviceId ?? scope.defaultDeviceId;
				const device = await deviceFor(scope, deviceId, op, devices);
				const root = await authorize(
					scope,
					{ deviceId, path: parsed.data.directory ?? device.cwd },
					op,
					devices,
					true,
				);
				// Literal query, not a user-supplied glob. Matching happens inside the bounded scan.
				const matches = await op.wait(() =>
					device.backend.glob("**/*", {
						cwd: root.target.path,
						dot: false,
						maxResults: MAX_FILE_REFERENCE_SEARCH_RESULTS + 1,
						maxBytes: MAX_FILE_REFERENCE_SEARCH_BYTES,
						timeoutMs: op.remaining,
						signal: op.signal,
						includeDirectories: true,
						query,
					}),
				);
				const candidates: string[] = [];
				for (const match of matches) {
					if (
						match.length > MAX_FILE_REFERENCE_PATH_CHARS ||
						!match.toLowerCase().includes(query.toLowerCase())
					)
						continue;
					const lexical = device.backend.paths.resolve(root.target.path, match);
					if (device.backend.paths.contains(root.target.path, lexical)) candidates.push(lexical);
				}
				const authorized = await mapBounded(
					candidates,
					op,
					async (lexical) => {
						try {
							const candidate = await authorize(
								scope,
								{ deviceId, path: lexical },
								op,
								devices,
								"any",
							);
							return candidate.stat.isFile || candidate.stat.isDirectory ? candidate : null;
						} catch (error) {
							// A denied/disappeared candidate is not a navigation anchor. Backend failures fail closed.
							if (
								error instanceof AppError &&
								(error.statusCode === 403 || error.statusCode === 404)
							)
								return null;
							throw error;
						}
					},
					pathAuthorizationConcurrency(device.backend.kind, FILE_REFERENCE_AUTHORIZE_CONCURRENCY),
				);
				const entries: FileReferenceCandidate[] = [];
				let truncated =
					matches.truncated === true || matches.length > MAX_FILE_REFERENCE_SEARCH_RESULTS;
				let responseBytes = Buffer.byteLength('{"entries":[],"truncated":false}');
				for (const candidate of authorized) {
					if (!candidate) continue;
					const entry: FileReferenceCandidate = {
						...candidate.target,
						name: device.backend.paths.basename(candidate.target.path),
						relativePath: device.backend.paths.relative(root.target.path, candidate.target.path),
						isDirectory: candidate.stat.isDirectory,
					};
					const size = Buffer.byteLength(JSON.stringify(entry)) + 1;
					if (
						entries.length >= MAX_FILE_REFERENCE_SEARCH_RESULTS ||
						responseBytes + size > MAX_FILE_REFERENCE_SEARCH_BYTES
					) {
						truncated = true;
						break;
					}
					responseBytes += size;
					entries.push(entry);
				}
				return { entries, truncated };
			});
		},
	};
}

/** Lazy production bindings: importing the factory in isolated tests never opens a DB. */
const productionDependencies: FileReferenceDependencies = {
	async loadScope(narratorId, userId, need, options = {}) {
		const [
			{ db },
			schema,
			{ eq },
			acl,
			{ getHome },
			{ getSessionDevices },
			{ isFormerChapterSessionWithoutDirectory, resolveNarratorSessionCwd },
			{ resolveOAuthNarratorRuntimePolicy },
		] = await Promise.all([
			import("../db"),
			import("../db/schema"),
			import("drizzle-orm"),
			import("./narrator-acl"),
			import("../lib/platform"),
			import("./device-connection-service"),
			import("./narrator-cwd"),
			import("./oauth-narrator-runtime-policy"),
		]);
		const user = await readQueryFirst(
			db
				.select({ role: schema.users.role })
				.from(schema.users)
				.where(eq(schema.users.id, userId))
				.limit(1),
			{ ...options, executionPolicy: "worker-required", maxRows: 1 },
		);
		const row = await readQueryFirst(
			db
				.select({
					id: schema.narrators.id,
					ownerUserId: schema.narrators.ownerUserId,
					visibility: schema.narrators.visibility,
					writeAudience: schema.narrators.writeAudience,
					type: schema.narrators.type,
					aclRootNarratorId: schema.narrators.aclRootNarratorId,
					contextProjectId: schema.narrators.contextProjectId,
					cwd: schema.narrators.cwd,
					defaultDeviceId: schema.narrators.defaultDeviceId,
					workspaceDirectories: schema.narrators.workspaceDirectories,
					workspaceContext: schema.narrators.workspaceContext,
					permissionMode: schema.narrators.permissionMode,
					traits: schema.narrators.traits,
					relaxedPlan: schema.narrators.relaxedPlan,
				})
				.from(schema.narrators)
				.where(eq(schema.narrators.id, narratorId))
				.limit(1),
			{ ...options, executionPolicy: "worker-required", maxRows: 1 },
		);
		if (!user || !row) throw new NotFoundError("Narrator", narratorId);
		await acl.assertNarratorAccess(row, { userId, isAdmin: user.role === "admin" }, need, options);
		if (isFormerChapterSessionWithoutDirectory(row))
			throw new AppError(
				"This legacy workspace has no directory. Choose a working directory to continue.",
				409,
				"WORKSPACE_DIRECTORY_REQUIRED",
			);
		const projectId = row.contextProjectId;
		const project = projectId
			? await readQueryFirst(
					db
						.select({ gitPath: schema.projects.gitPath })
						.from(schema.projects)
						.where(eq(schema.projects.id, projectId))
						.limit(1),
					{ ...options, executionPolicy: "worker-required", maxRows: 1 },
				)
			: undefined;
		if (projectId && !project) throw new NotFoundError("Project", projectId);
		const runtimePolicy = await resolveOAuthNarratorRuntimePolicy(narratorId, undefined, options);
		const permissionMode = runtimePolicy?.permissionMode ?? row.permissionMode ?? "default";
		const strictPlan =
			!runtimePolicy &&
			isPlanModeTrait(row.traits) &&
			!resolveEffectiveRelaxedPlan(permissionMode, row.relaxedPlan);
		return {
			narratorId,
			userId,
			cwd: resolveNarratorSessionCwd(row.cwd, project?.gitPath, getHome()),
			defaultDeviceId: row.defaultDeviceId ?? "local",
			workspaceDirectories: row.workspaceDirectories,
			workspaceContext: row.workspaceContext,
			devices: await getSessionDevices(projectId, userId),
			permissionMode: strictPlan ? "readOnly" : permissionMode,
			runtimePolicy,
		};
	},
	async getBackend(deviceId) {
		const { resolveBackend } = await import("../lib/agent/execution/registry");
		return resolveBackend({ requested: deviceId });
	},
	async readDecision(scope, context) {
		const { executionPolicyEngine } = await import("./execution-policy/engine");
		const runtime = scope.runtimePolicy;
		if (runtime) {
			if (!runtime.allowedTools.has("Read")) return "deny";
			const deviceClass = await resolveRuntimeDeviceClass(
				scope,
				context.target.deviceId,
				async (deviceId) => {
					const { integrationResourceBindingService } =
						await import("./integration-resource-binding-service");
					return integrationResourceBindingService.get("device", deviceId);
				},
			);
			if (runtime.policy.deviceAccess[deviceClass] === "denied") return "deny";
			context = { ...context, deviceClass };
		}
		const policy = await executionPolicyEngine.compile(
			scope.narratorId,
			context,
			runtime?.useRobotDiagnosticPreset ? ["robotDiagnostic"] : [],
		);
		return evaluateFileReferenceReadPolicy(scope, context, policy);
	},
	async isSecretPath(context, path, memo) {
		// Remote paths must never pass through host path semantics. Conservatively deny known
		// credential-store segments on every device, plus the local configured NF home below.
		const segments = (
			context.paths.flavor === "windows" ? path.replaceAll("\\", "/").toLowerCase() : path
		).split("/");
		if (segments.some((part) => [".ssh", ".aws", ".gnupg", ".kube"].includes(part))) return true;
		const { isSecretHomeRelativePath, isSecretPlatformPath, isSecretUserPath } =
			await import("../lib/fs-secret-paths");
		const nf = segments.indexOf(".narrafork");
		if (nf >= 0 && isSecretHomeRelativePath(segments.slice(nf + 1))) return true;
		if (context.backend.kind === "remote") return false;
		const { platformHome, userHome } = await resolveLocalSecretRoots(context.backend, memo);
		return isSecretPlatformPath(path, platformHome) || isSecretUserPath(path, userHome);
	},
	async decode(bytes) {
		const { looksBinary, detectFileEncoding, decodeFileBytesAs } =
			await import("../lib/agent/tools/encoding");
		if (looksBinary(bytes)) throw failure("BINARY", "Only text files can be referenced", 415);
		// The source is already capped at 1 MiB. Use the same complete bounded input as
		// /fs/edit-source: prefix-only detection can choose UTF-8 for an ASCII prefix of
		// a GBK file, producing a different saved-text hash and an unsafe editor round trip.
		const encoding = detectFileEncoding(bytes);
		return { text: decodeFileBytesAs(bytes, encoding), encoding };
	},
	report(event) {
		if (event.failed || event.truncated || event.elapsedMs >= 500)
			void import("../lib/logger").then(({ logger }) =>
				logger.warn("File reference operation", event),
			);
	},
};

/** Editor-only authorization: uses the real reference Read policy without reading text or
 * requiring the live file to exist. Immutable source/conflict versions remain readable
 * after deletion, and commit can report the deletion as an optimistic-lock conflict.
 * Ordinary reference/preview budgets and existence checks remain unchanged. */
export async function authorizeEditorReferenceContext(
	narratorId: string,
	userId: string,
	path: string,
	deviceId = "local",
	need: "read" | "write" = "read",
	deps: FileReferenceDependencies = productionDependencies,
) {
	const scope = await deps.loadScope(narratorId, userId, need);
	if (
		scope.runtimePolicy &&
		(deviceId === "local"
			? !scope.runtimePolicy.allowLocalExecution
			: !scope.runtimePolicy.deviceIds.includes(deviceId))
	)
		throw failure("FORBIDDEN", "Narrator runtime policy denies this device", 403);
	if (deviceId !== "local") {
		const device = scope.devices.find((device) => device.id === deviceId);
		if (!device)
			throw failure("FORBIDDEN", "Device is not authorized for this user and narrator", 403);
		if (!device.online)
			throw failure(
				"DEVICE_OFFLINE",
				"Remote execution device is offline; no local fallback is permitted",
				503,
			);
	}
	const backend = await deps.getBackend(deviceId);
	if (
		backend.deviceId !== deviceId ||
		(deviceId === "local" ? backend.kind !== "local" : backend.kind !== "remote")
	)
		throw failure("IDENTITY_CHANGED", "Execution backend identity mismatch", 409);
	const recordedCwd = backend.kind === "remote" ? remoteWorkspaceCwd(scope, backend) : scope.cwd;
	if (!recordedCwd || !backend.paths.isAbsolute(recordedCwd))
		throw failure("INVALID_TARGET", "Execution device has no absolute working directory");
	const cwd =
		backend.kind === "remote" ? await remoteWorkspaceIdentity(backend, recordedCwd) : recordedCwd;
	const context = await createExecutionTargetContext({
		backend,
		target: {
			deviceId,
			backendKind: backend.kind,
			cwd,
			lexicalPath: backend.paths.resolve(cwd, path),
			pathFlavor: backend.pathFlavor,
			runtimeGeneration: backend.runtimeGeneration,
			selectionSource: "explicit",
		},
	});
	const canonical = context.target.canonicalPath;
	const secretMemo = new Map<string, unknown>();
	if (
		!canonical ||
		(await deps.isSecretPath(context, path, secretMemo)) ||
		(await deps.isSecretPath(context, canonical, secretMemo)) ||
		(await deps.readDecision(scope, context)) !== "allow"
	)
		throw failure("FORBIDDEN", "Read policy denies this editor source", 403);
	let editorNeedsConfirmation = false;
	if (need === "write") {
		if (scope.permissionMode === "readOnly")
			throw failure("FORBIDDEN", "Narrator is read-only", 403);
		const runtime = scope.runtimePolicy;
		if (runtime) {
			const deviceClass = await resolveRuntimeDeviceClass(scope, deviceId, async (id) => {
				const { integrationResourceBindingService } =
					await import("./integration-resource-binding-service");
				return integrationResourceBindingService.get("device", id);
			});
			if (
				!runtime.allowedTools.has("Write") ||
				runtime.policy.deviceAccess[deviceClass] !== "readWrite"
			)
				throw failure("FORBIDDEN", "Narrator runtime policy denies editor writes", 403);
		}
		const { executionPolicyEngine } = await import("./execution-policy/engine");
		const policy = await executionPolicyEngine.compile(
			narratorId,
			context,
			runtime?.useRobotDiagnosticPreset ? ["robotDiagnostic"] : [],
		);
		for (const path of [context.target.lexicalPath as string, canonical]) {
			const decision = policy.evaluatePath({ path, operation: "write" }).decision;
			if (decision === "deny")
				throw failure("FORBIDDEN", "Write policy denies this editor target", 403);
			if (
				decision === "unmatched" &&
				!context.paths.contains(context.target.cwd, path) &&
				scope.permissionMode !== "bypassPermissions"
			) {
				if (scope.permissionMode === "dontAsk")
					throw failure("FORBIDDEN", "Write confirmation is disabled", 403);
				editorNeedsConfirmation = true;
			}
		}
	}
	return { ...context, editorNeedsConfirmation };
}
/** Receipt metadata only: current owner/narrator/device ACL, no target resolution or file IO. */
export async function authorizeEditorOperationDevice(
	narratorId: string,
	userId: string,
	deviceId: string,
) {
	const scope = await productionDependencies.loadScope(narratorId, userId, "read");
	if (
		scope.runtimePolicy &&
		(deviceId === "local"
			? !scope.runtimePolicy.allowLocalExecution
			: !scope.runtimePolicy.deviceIds.includes(deviceId))
	)
		throw failure("FORBIDDEN", "Narrator runtime policy denies this device", 403);
	if (deviceId !== "local" && !scope.devices.some((device) => device.id === deviceId))
		throw failure("FORBIDDEN", "Original receipt device is not authorized", 403);
}
export async function authorizeEditorReferenceTarget(
	narratorId: string,
	userId: string,
	path: string,
): Promise<string> {
	return (await authorizeEditorReferenceContext(narratorId, userId, path)).target
		.canonicalPath as string;
}

export const fileReferenceService = createFileReferenceService(productionDependencies);
export const captureFileReferences: FileReferenceService["captureFileReferences"] = (...args) =>
	fileReferenceService.captureFileReferences(...args);
export const resolveFileReferences: FileReferenceService["resolveFileReferences"] = (...args) =>
	fileReferenceService.resolveFileReferences(...args);
export const previewFileReference: FileReferenceService["previewFileReference"] = (...args) =>
	fileReferenceService.previewFileReference(...args);
export const searchFileReferences: FileReferenceService["searchFileReferences"] = (...args) =>
	fileReferenceService.searchFileReferences(...args);
