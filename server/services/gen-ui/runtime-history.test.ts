import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FileChangeRevertSelector } from "@shared/file-change-protocol";
import { readGenUiFileReference } from "@shared/gen-ui-files";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { sqlite as isolatedTemplate } from "../../db";
import * as relations from "../../db/relations";
import * as schema from "../../db/schema";
import type { ExecutionBackend } from "../../lib/agent/execution/backend";
import { localBackend } from "../../lib/agent/execution/local-backend";
import type { GenUiInput } from "../../lib/agent/tools/gen-ui";
import type { ToolContext } from "../../lib/agent/types";
import { generateId } from "../../lib/id";
import { fileChangeLocalIo } from "../file-change-local-io";
import { LocalFileChangeRuntime, withLocalFileChangeRuntime } from "../file-change-runtime";
import type { RevertPlannerAccess } from "../revert-planner-service";
import { RevertPlannerService } from "../revert-planner-service";
import { RevertSelectionService } from "../revert-selection-service";
import { RevertTransactionService } from "../revert-transaction-service";
import { executeGenUiTool, type UiToolDependencies } from "./runtime";

const principal = { userId: "owner", isAdmin: false };
const now = () => new Date().toISOString();
let root: string;
let workspace: string;
let sqlite: Database;
let db: ReturnType<typeof database>;
let runtime: LocalFileChangeRuntime;
let serial: number;
const restores: (() => void)[] = [];
function database(client: Database) {
	return drizzle({ client, schema: { ...schema, ...relations } });
}

beforeEach(async () => {
	expect(process.env.NARRAFORK_TEST).toBe("1");
	expect(process.env.HOME).not.toBe(process.env.NARRAFORK_ORIGINAL_HOME);
	root = await mkdtemp(join(await realpath(tmpdir()), "ui-history-"));
	workspace = join(root, "workspace");
	await mkdir(workspace);
	sqlite = new Database(join(root, "isolated.sqlite"));
	sqlite.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; PRAGMA journal_mode=WAL;");
	// Only schema from preload's isolated database; never connect to the user's DB.
	const definitions = isolatedTemplate
		.query<{ sql: string }, []>(
			"SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '*_fts*' ORDER BY type DESC LIMIT 2048",
		)
		.all();
	expect(definitions.length).toBeLessThan(2048);
	for (const { sql } of definitions) sqlite.exec(sql);
	db = database(sqlite);
	db.insert(schema.users)
		.values({
			id: principal.userId,
			username: "owner",
			passwordHash: "test-only",
			createdAt: now(),
		})
		.run();
	db.insert(schema.narrators)
		.values({
			id: "narrator",
			ownerUserId: principal.userId,
			cwd: workspace,
			createdAt: now(),
			updatedAt: now(),
		})
		.run();
	db.insert(schema.narratorRuntime).values({ narratorId: "narrator", messageVersion: 7 }).run();
	runtime = new LocalFileChangeRuntime({
		db,
		privateRoot: join(root, "private"),
		blobStoreOptions: { minimumFreeBytes: 0 },
	});
	serial = 0;
});
afterEach(async () => {
	for (const restore of restores.splice(0).reverse()) restore();
	sqlite.close();
	// Windows releases the journal databases' file handles asynchronously, so removing
	// the temporary root can still see them as busy. Leaking a temp directory there is
	// not what these tests are about; a locked file anywhere else still fails.
	await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
		(error: NodeJS.ErrnoException) => {
			if (process.platform !== "win32" || (error.code !== "EBUSY" && error.code !== "EPERM"))
				throw error;
		},
	);
});

async function call(input: Extract<GenUiInput, { action: "create" | "show" }>) {
	const path = input.action === "create" ? join(workspace, ".narrafork/gen_ui") : input.path;
	const resolved = await localBackend.resolvePathIdentity(path);
	const messageId = generateId();
	const toolCallId = generateId();
	const toolUseId = generateId();
	db.insert(schema.narratorMessages)
		.values({
			id: messageId,
			narratorId: "narrator",
			role: "assistant",
			contentJson: [{ type: "tool_use", id: toolUseId, name: "Canvas", input }],
			createdAt: now(),
		})
		.run();
	db.insert(schema.narratorMessageRefs)
		.values({ id: generateId(), narratorId: "narrator", messageId, seq: ++serial })
		.run();
	db.insert(schema.narratorToolCalls)
		.values({
			id: toolCallId,
			narratorId: "narrator",
			messageId,
			toolUseId,
			toolName: "Canvas",
			inputJson: input,
			status: "running",
			executionIdentityVersion: 1,
			executionAttempt: 1,
			executionStartedAt: now(),
			executionDeviceId: "local",
			executionCwd: workspace,
			executionPathFlavor: localBackend.pathFlavor,
			resolvedFilePath: resolved.lexicalPath,
			canonicalFilePath: resolved.canonicalPath,
			runtimeGeneration: localBackend.runtimeGeneration,
			createdAt: now(),
		})
		.run();
	const ctx: ToolContext = {
		narratorId: "narrator",
		userId: principal.userId,
		cwd: workspace,
		locale: "en",
		signal: new AbortController().signal,
		currentToolUseId: toolUseId,
		toolCallBinding: { toolCallId, attempt: 1 },
		workspaceContext: {
			revision: 1,
			deviceId: "local",
			cwd: workspace,
			pathFlavor: localBackend.pathFlavor === "windows" ? "windows" : "posix",
			contextKey: "fixture",
			capabilities: { switchDirectory: true },
		},
		executionTarget: {
			deviceId: "local",
			backendKind: "local",
			cwd: workspace,
			pathFlavor: localBackend.pathFlavor,
			lexicalPath: resolved.lexicalPath,
			canonicalPath: resolved.canonicalPath,
			runtimeGeneration: localBackend.runtimeGeneration,
			selectionSource: "local_default",
		},
		resolveBackend: () => localBackend,
		requestPermission: async () => ({ behavior: "allow" }),
	};
	const deps: Partial<UiToolDependencies> = {
		recordCanvas: async () => ({ id: "published-canvas" }),
		nextId: () => "unique",
		authorizeRead: async () => {},
		authorizeWrite: async () => {},
		// Local journal projects the real attribution in this fixture's DB. Do not
		// call the legacy application's notification/snapshot projection here.
		track: async () => {},
		snapshot: async () => {
			throw new Error("Local create must not take a legacy snapshot");
		},
	};
	return {
		ctx,
		messageId,
		toolCallId,
		async execute(overrides: Partial<UiToolDependencies> = {}) {
			const result = await withLocalFileChangeRuntime(runtime, () =>
				executeGenUiTool(input, ctx, { ...deps, ...overrides }),
			);
			db.update(schema.narratorToolCalls)
				.set({ status: "success" })
				.where(eq(schema.narratorToolCalls.id, toolCallId))
				.run();
			db.insert(schema.narratorToolOutputs).values({ toolCallId, outputJson: result }).run();
			return result;
		},
	};
}

function access(): RevertPlannerAccess {
	return {
		async authenticate(user, signal) {
			signal.throwIfAborted();
			if (user.userId !== principal.userId || user.isAdmin) throw new Error("Unauthenticated");
		},
		async authorizeNarrator(user, row, need, signal) {
			signal.throwIfAborted();
			if (user.userId !== row.ownerUserId || need !== "write") throw new Error("Denied");
		},
		async resolveContext({ narratorId }) {
			if (narratorId !== "narrator") throw new Error("Unknown narrator");
			return { projectId: null };
		},
		async authorizeFile({ identity, principal: user, signal }) {
			signal.throwIfAborted();
			if (
				user.userId !== principal.userId ||
				identity.deviceId !== "local" ||
				!localBackend.paths.contains(workspace, identity.canonicalPath)
			)
				throw new Error("File denied");
		},
		async resolveFile({ identity }) {
			return {
				identity,
				async assertCurrent({ signal }) {
					signal.throwIfAborted();
					const target = await localBackend.resolvePathIdentity(identity.canonicalPath, { signal });
					if (
						!localBackend.paths.equals(target.canonicalPath, identity.canonicalPath) ||
						identity.deviceId !== "local"
					)
						throw new Error("Authorized file target changed");
				},
				async readCurrent({ signal, maxBytes }) {
					const observed = await fileChangeLocalIo.read(identity.canonicalPath, signal);
					if (!observed.bytes) return { state: { kind: "absent" }, raw: null };
					expect(observed.bytes.length).toBeLessThanOrEqual(maxBytes);
					return {
						state: {
							kind: "regular",
							mode: observed.mode,
							blob: {
								algorithm: "sha256",
								digest: createHash("sha256").update(observed.bytes).digest("hex"),
								sizeBytes: observed.bytes.length,
							},
						},
						raw: observed.bytes,
					};
				},
			};
		},
	};
}

function selection(selector: FileChangeRevertSelector) {
	return new RevertSelectionService(db, { authorize: access().authorizeNarrator }).collect({
		principal,
		narratorId: "narrator",
		expectedMessageVersion: 7,
		selector,
	});
}

describe("GenUI ordinary file history", () => {
	test.each(["messages", "tool_calls"] as const)(
		"retained journal selects GenUI by %s and reverts its recorded creation",
		async (kind) => {
			// Test-only history injection exercises old recorded data, not local production admission.
			const internal = runtime as unknown as {
				executeBound(request: { backend: ExecutionBackend }): Promise<unknown>;
			};
			const executeBound = internal.executeBound.bind(runtime);
			internal.executeBound = (request) =>
				executeBound({
					...request,
					backend: new Proxy(request.backend, {
						get(target, property) {
							return property === "kind" ? "remote" : Reflect.get(target, property);
						},
					}),
				});
			const created = await call({ action: "create", prefix: "demo" });
			const write = localBackend.writeFileBytes.bind(localBackend);
			const dispatch = spyOn(localBackend, "writeFileBytes").mockImplementation(
				async (path, bytes, opts) => {
					expect(opts?.exclusive).toBe(true);
					expect(opts?.signal).toBeInstanceOf(AbortSignal);
					const row = db
						.select()
						.from(schema.narratorToolCalls)
						.where(eq(schema.narratorToolCalls.id, created.toolCallId))
						.get();
					expect(row?.fileChangeOperationId).toBeString();
					expect(db.select().from(schema.fileChangeEffects).all()).toHaveLength(0);
					await write(path, bytes, opts);
				},
			);
			restores.push(() => dispatch.mockRestore());
			const result = await created.execute();
			dispatch.mockRestore();
			const journalRow = db
				.select()
				.from(schema.narratorToolCalls)
				.where(eq(schema.narratorToolCalls.id, created.toolCallId))
				.get();
			expect(journalRow?.fileChangeOperationId).toBeString();
			expect(db.select().from(schema.fileChangeEffects).all()).toHaveLength(1);
			const ref = readGenUiFileReference(result.metadata?.genUi);
			if (!ref) throw new Error("Missing UI reference");
			const entry = join(ref.directory, "App.tsx");
			expect(await readFile(entry, "utf8")).toContain("export default function App");
			expect(result.metadata?.fileChangeEvidence).toMatchObject({
				version: 3,
				outcome: "changed",
				settlement: "settled",
			});
			expect(db.select().from(schema.fileAttributions).all()).toMatchObject([
				{
					action: "write",
					toolName: "Canvas",
					filePath: ".narrafork/gen_ui/demo-unique/App.tsx",
				},
			]);
			const selector: FileChangeRevertSelector =
				kind === "messages"
					? { kind, messageIds: [created.messageId] }
					: { kind, toolCallIds: [created.toolCallId] };
			const selected = await selection(selector);
			expect(selected.issues).toEqual([]);
			expect(selected.noDiskTools).toEqual([]);
			expect(selected.effects).toHaveLength(1);
			expect(selected.effects[0].identity.canonicalPath).toBe(entry);
			expect(selected.effects[0].before).toEqual({ kind: "absent" });
			const namespace = await runtime.initialize();
			const authorized = access();
			const budget = namespace.catalog.getBudget();
			if (!budget) throw new Error("Missing file-history namespace budget");
			const planOptions = { namespaceKey: budget.namespaceKey };
			const planner = new RevertPlannerService(db, {
				access: authorized,
				blobStore: namespace.store,
				blobCatalog: namespace.catalog,
				generation: namespace.generation,
				planOptions,
			});
			const { plan } = await planner.prepare({
				principal,
				narratorId: "narrator",
				expectedMessageVersion: 7,
				idempotencyKey: generateId(),
				kind: "history_delete",
				revertScope: "narrator",
				selector,
			});
			const transaction = new RevertTransactionService(db, {
				access: authorized,
				runtime,
				namespace,
				planOptions,
			});
			const restored = await transaction.execute({
				principal,
				narratorId: "narrator",
				planId: plan.id,
				planHash: plan.planHash ?? "",
			}).result;
			expect(restored.status).toBe("committed");
			expect(await readdir(ref.directory)).toEqual([]);
			expect(db.select().from(schema.narratorToolCalls).all()).toEqual([]);
		},
	);

	test("show has no file-change operation, attribution or revert effect", async () => {
		const directory = join(workspace, ".narrafork/gen_ui/existing");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "App.tsx"), "export default () => null");
		const shown = await call({ action: "show", path: directory });
		const result = await shown.execute();
		expect(result.metadata?.fileChangeEvidence).toBeUndefined();
		expect(db.select().from(schema.fileChangeOperations).all()).toEqual([]);
		expect(db.select().from(schema.fileChangeEffects).all()).toEqual([]);
		expect(db.select().from(schema.fileAttributions).all()).toEqual([]);
		const selected = await selection({ kind: "tool_calls", toolCallIds: [shown.toolCallId] });
		expect(selected.effects).toEqual([]);
		expect(selected.issues).toEqual([]);
		expect(selected.noDiskTools).toEqual([{ toolCallId: shown.toolCallId, reason: "read_only" }]);
	});

	test.each(["attempt", "origin", "target", "status"])(
		"rejects mismatched %s before directory creation",
		async (field) => {
			const created = await call({ action: "create", prefix: "demo" });
			db.update(schema.narratorToolCalls)
				.set(
					field === "attempt"
						? { executionAttempt: 2 }
						: field === "origin"
							? { executionOriginToolCallId: "not-live" }
							: field === "target"
								? { canonicalFilePath: join(workspace, "elsewhere") }
								: { status: "pending", executionStartedAt: null },
				)
				.where(eq(schema.narratorToolCalls.id, created.toolCallId))
				.run();
			await expect(created.execute()).rejects.toThrow("Tool-call row/attempt");
			expect(await readdir(workspace)).toEqual([]);
			expect(db.select().from(schema.fileChangeOperations).all()).toEqual([]);
		},
	);

	test("disabled local history preserves exclusive App.tsx creation and attribution despite corrupt legacy storage", async () => {
		await mkdir(join(root, "private"), { mode: 0o700 });
		await writeFile(join(root, "private/file-change-blobs"), "not a blob directory");
		const created = await call({ action: "create", prefix: "demo" });
		const result = await created.execute();
		expect(result.metadata).toMatchObject({ diskOutcome: "applied", historyStatus: "disabled" });
		expect(
			await readFile(join(workspace, ".narrafork/gen_ui/demo-unique/App.tsx"), "utf8"),
		).toContain("export default function App");
		expect(db.select().from(schema.fileChangeEffects).all()).toMatchObject([
			{
				diskOutcome: "applied",
				attributionGrade: "unknown",
				beforeBlobDigest: null,
				intendedAfterBlobDigest: null,
				observedAfterBlobDigest: null,
			},
		]);
		expect(db.select().from(schema.fileAttributions).all()).toMatchObject([
			{ toolName: "Canvas", linesRemoved: 0, attributionGrade: "unknown" },
		]);
		expect(db.select().from(schema.fileChangeBlobs).all()).toEqual([]);
		expect(db.select().from(schema.fileChangeStorageBudgets).all()).toEqual([]);
		expect(db.select().from(schema.narratorFileSnapshots).all()).toEqual([]);
	});

	test("rejects a different execution segment before any workspace mutation", async () => {
		const created = await call({ action: "create", prefix: "demo" });
		created.ctx.executionSegmentId = "another-execution-scope";
		await expect(created.execute()).rejects.toThrow("Tool-call row/attempt");
		expect(await readdir(workspace)).toEqual([]);
	});

	test("a foreign file arriving at dispatch is never overwritten or presented as reversible", async () => {
		const created = await call({ action: "create", prefix: "demo" });
		const original = localBackend.writeFileBytes.bind(localBackend);
		let entry = "";
		const dispatch = spyOn(localBackend, "writeFileBytes").mockImplementation(
			async (path, bytes, opts) => {
				entry = path;
				await writeFile(path, "foreign content");
				await original(path, bytes, opts);
			},
		);
		restores.push(() => dispatch.mockRestore());
		await expect(created.execute()).rejects.toThrow();
		expect(await readFile(entry, "utf8")).toBe("foreign content");
		expect(db.select().from(schema.fileChangeEffects).all()[0].diskOutcome).toBe("unknown");
	});
});
