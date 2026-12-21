import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionBackend } from "@server/lib/agent/execution/backend";
import { LocalBackend } from "@server/lib/agent/execution/local-backend";
import { genUiParameters, genUiTool } from "@server/lib/agent/tools/gen-ui";
import type { ToolContext } from "@server/lib/agent/types";
import { BOT_RUNTIME_CEILING, resolveRuntimePolicy } from "@server/services/agent-runtime/policy";
import { readGenUiFileReference } from "@shared/gen-ui-files";
import {
	assertReferenceWorkspace,
	checkedIdentity,
	collectSources,
	validateDirectory,
} from "./files";
import { isGenUiFormWaiting } from "./form-wait";
import { executeGenUiTool, type UiToolDependencies } from "./runtime";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
	const root = await mkdtemp(join(tmpdir(), "nf-ui-files-"));
	roots.push(root);
	const backend = new LocalBackend();
	const base = join(root, ".narrafork/gen_ui");
	const ctx: ToolContext & Required<Pick<ToolContext, "workspaceContext" | "executionTarget">> = {
		narratorId: "n",
		userId: "actor",
		cwd: root,
		locale: "en",
		signal: new AbortController().signal,
		currentToolUseId: "use",
		toolCallBinding: { toolCallId: "call", attempt: 1 },
		requestPermission: async () => ({ behavior: "allow" }),
		resolveBackend: () => backend,
		workspaceContext: {
			revision: 1,
			deviceId: "local",
			cwd: root,
			pathFlavor: "posix",
			contextKey: "workspace",
			capabilities: { switchDirectory: true },
		},
		executionTarget: {
			deviceId: "local",
			backendKind: "local",
			cwd: root,
			pathFlavor: "posix",
			canonicalPath: base,
			lexicalPath: base,
			runtimeGeneration: backend.runtimeGeneration,
			selectionSource: "session_default",
		},
	};
	const events: string[] = [];
	const deps: UiToolDependencies = {
		recordCanvas: async () => ({ id: "fixture-artifact" }),
		nextId: () => "unique",
		admitCreate: async () => {
			events.push("admit");
		},
		async change(request) {
			events.push(`journal:${request.filePath}`);
			const prepared = await request.construct({ bytes: null, mode: null, identity: null });
			await request.backend.writeFileBytes(request.filePath, prepared.nextBytes, {
				expectedResolvedPath: request.filePath,
				exclusive: request.exclusiveCreate,
			});
			return prepared.result;
		},
		authorizeWrite: async (_ctx, _backend, path) => {
			events.push(`write:${path}`);
		},
		authorizeRead: async (_ctx, _backend, path) => {
			events.push(`read:${path}`);
		},
		snapshot: async (_ctx, _backend, path) => {
			events.push(`snapshot:${path}`);
		},
		track: async (_ctx, _backend, path) => {
			events.push(`track:${path}`);
		},
	};
	return { root, base, ctx, backend, deps, events };
}

describe("persistent GenUI requests", () => {
	const form = {
		title: "Preferences",
		context: "private context",
		source:
			'<Stack><TextInput bind="note" defaultValue="private default"/><Button onClick={submit()}>OK</Button></Stack>',
		size: "sm",
	} as const;
	const input = { action: "request", ...form } as const;

	test("persists a frozen built-in definition after preflight without a kit, wait or answer", async () => {
		const { ctx, deps, events, base } = await fixture();
		await mkdir(join(base, "kit"), { recursive: true });
		await writeFile(join(base, "kit/kit.json"), "not a valid kit");
		ctx.recheckAuthorization = async () => {
			events.push("recheck");
		};
		ctx.assertFinalExecutionPermission = () => {
			events.push("admit");
		};
		const result = await executeGenUiTool(input, ctx, {
			...deps,
			async openRequest(actor, definition) {
				events.push("open");
				expect(actor.toolCallBinding).toEqual(ctx.toolCallBinding);
				expect(Object.isFrozen(actor.toolCallBinding)).toBe(true);
				expect(Object.isFrozen(definition)).toBe(true);
				expect(definition).toEqual({ version: 1, ...form });
				return { requestId: "request-1", status: "open", answer: "private answer" };
			},
		});
		expect(events).toEqual(["recheck", "admit", "open"]);
		expect(isGenUiFormWaiting("n", "use", "call")).toBe(false);
		expect(result.metadata).toEqual({ genUiRequest: { version: 1, requestId: "request-1" } });
		expect(result.output).toContain('"requestId":"request-1","status":"open"');
		expect(result.output).toContain("not an answer");
		expect(result.output).toContain("Question");
		expect(JSON.stringify(result)).not.toContain("private");
	});

	test("a decision links a shown canvas without another form or a message redirect", async () => {
		const { ctx, deps } = await fixture();
		const canvas =
			"nf-canvas://open?narratorId=child&toolUseId=call%3A1&toolCallId=row&target=other";
		const args = { action: "request", canvas } as const;
		expect(genUiParameters.safeParse(args).success).toBe(true);
		for (const extra of [
			{ source: form.source },
			{ wait: false },
			{ size: "sm" },
			{ canvas: "../App.tsx" },
			{ path: "other" },
		]) {
			expect(genUiParameters.safeParse({ ...args, ...extra }).success).toBe(false);
		}
		const result = await executeGenUiTool(args, ctx, {
			...deps,
			async openCanvasRequest(actor, ref, title, context) {
				expect(actor.narratorId).toBe(ctx.narratorId);
				expect(ref).toEqual({ narratorId: "child", toolUseId: "call:1", toolCallId: "row" });
				expect([title, context]).toEqual([undefined, undefined]);
				return { requestId: "canvas-request", status: "open" };
			},
		});
		expect(result.metadata).toEqual({ genUiRequest: { version: 1, requestId: "canvas-request" } });
		expect(result.output).not.toContain("target=");
	});

	test("a stable canvas link never borrows the display target or an assignment from the URL", async () => {
		const { ctx, deps } = await fixture();
		const args = { action: "request", canvas: "nf-canvas://open?id=design&target=child" } as const;
		expect(genUiParameters.safeParse(args).success).toBe(true);
		const result = await executeGenUiTool(args, ctx, {
			...deps,
			async openCanvasRequest(_, resource) {
				expect(resource).toEqual({ canvasId: "design" });
				return { requestId: "new-question", status: "open" };
			},
		});
		expect(result.metadata?.genUiRequest).toEqual({ version: 1, requestId: "new-question" });
	});

	test("artifact registration, metadata changes, and user handoffs are separate actions", () => {
		for (const args of [
			{ path: "report.pdf" },
			{ artifactId: "one", usage: "long_term" },
			{ artifactId: "one", handoffId: "grant", path: "App.tsx", offset: 0 },
			{ artifactId: "one", handoffId: "grant", path: "report.pdf", writeBack: true },
		])
			expect(genUiParameters.safeParse({ action: "artifact", ...args }).success).toBe(true);
		for (const args of [
			{ artifactId: "one" },
			{ artifactId: "one", path: "x" },
			{ handoffId: "grant" },
			{ handoffId: "grant", artifactId: "one", writeBack: true },
			{ handoffId: "grant", artifactId: "one", writeBack: true, path: "x", offset: 30 },
			{ writeBack: true, path: "x" },
			{ artifactId: "one", handoffId: "grant", usage: "temporary" },
			{ path: "x", offset: 3 },
		])
			expect(genUiParameters.safeParse({ action: "artifact", ...args }).success).toBe(false);
	});

	test("a handoff is all-or-nothing and legacy waiting calls cannot publish", () => {
		for (const input of [
			{ action: "show", path: "design" },
			{ action: "render", source: "<Text>Chart</Text>" },
		]) {
			const handoff = { artifactId: "design", handoffId: "grant" };
			expect(genUiParameters.safeParse({ ...input, ...handoff }).success).toBe(true);
			for (const extra of [
				{ artifactId: "design" },
				{ handoffId: "grant" },
				{ ...handoff, wait: true },
				{ ...handoff, writeBack: true },
			])
				expect(genUiParameters.safeParse({ ...input, ...extra }).success).toBe(false);
		}
	});

	test("omits unset legacy fields and rejects file or wait mode even on direct execution", async () => {
		const { ctx } = await fixture();
		const { title, context, source } = input;
		const openRequest: NonNullable<UiToolDependencies["openRequest"]> = async (_, definition) => {
			expect(Object.keys(definition).sort()).toEqual(["context", "source", "title", "version"]);
			expect(definition).toEqual({ version: 1, title, context, source });
			return { requestId: "request-1", status: "open" };
		};
		const raw = { ...input, size: undefined, wait: undefined, path: undefined };
		await executeGenUiTool(raw, ctx, { openRequest });
		for (const bad of [
			{ ...input, path: "App.tsx" },
			{ ...input, wait: false },
		])
			await expect(executeGenUiTool(bad, ctx, { openRequest })).rejects.toThrow("never waits");
	});

	test("a denied capability, missing identity, or preflight failure never opens a request", async () => {
		const { ctx } = await fixture();
		let opened = 0;
		const openRequest = async () => {
			opened++;
			return { requestId: "unexpected", status: "open" };
		};
		for (const change of [
			{ bot: true },
			{ runtimePolicy: resolveRuntimePolicy([BOT_RUNTIME_CEILING]) },
			{ narratorId: "" },
			{ userId: "" },
			{ currentToolUseId: "" },
			{ toolCallBinding: undefined },
			{ toolCallBinding: { toolCallId: "", attempt: 1 } },
			{ toolCallBinding: { toolCallId: "row", attempt: 0 } },
			{ signal: AbortSignal.abort() },
			{
				assertFinalExecutionPermission() {
					throw new Error("denied");
				},
			},
			{
				assertWorkspaceCurrent() {
					throw new Error("stale");
				},
			},
		]) {
			await expect(
				executeGenUiTool(input, { ...ctx, ...change }, { openRequest }),
			).rejects.toThrow();
		}
		expect(opened).toBe(0);
	});

	test("direct execution checks shape, then reports the persistence boundary's markup error", async () => {
		const { ctx, events } = await fixture();
		ctx.recheckAuthorization = async () => {
			events.push("recheck");
		};
		const invalid = { ...input, source: "<Stack/>" };
		const preflight = genUiParameters.safeParse(invalid);
		if (preflight.success) throw new Error("Invalid markup passed tool preflight");
		const wrongShape = await genUiTool.execute({ ...input, wait: false }, ctx);
		expect(wrongShape.isError).toBe(true);
		expect(events).toEqual([]);
		const result = await genUiTool.execute(invalid, ctx);
		expect(events).toEqual(["recheck"]);
		expect(result).toEqual({ output: preflight.error.issues[0]?.message, isError: true });
	});

	test("execution and validation errors never echo the request", async () => {
		const { ctx } = await fixture();
		ctx.recheckAuthorization = async () => {
			throw new Error(form.source);
		};
		for (const args of [
			input,
			{ ...input, path: "private" },
			{ ...input, source: "<private>" },
			{ action: "render", source: "<Text>private</Text>" },
			{ action: "artifact", artifactId: "one", handoffId: "secret" },
		]) {
			const result = await genUiTool.execute(args, ctx);
			expect(result.isError).toBe(true);
			expect(result.output).not.toContain("private");
		}
	});
});

describe("ordinary GenUI workspace files", () => {
	test("requires only create prefix or show path with object-root schema", () => {
		expect(genUiParameters.safeParse({ action: "create", prefix: "订单-form" }).success).toBe(true);
		for (const value of [
			{ action: "create", prefix: "../escape" },
			{ action: "create", prefix: "a/b" },
			{ action: "create" },
			{ action: "show" },
			{ action: "catalog" },
			{ action: "show", path: "x", prefix: "extra" },
			{ action: "create", prefix: "ok", path: "x" },
		])
			expect(genUiParameters.safeParse(value).success).toBe(false);
	});
	test("creates one ordinary App.tsx, no config/package, through file journal and attribution", async () => {
		const { root, ctx, deps, events } = await fixture();
		const result = await executeGenUiTool({ action: "create", prefix: "订单" }, ctx, deps);
		expect(result.output).toContain("File apps run offline");
		const ref = readGenUiFileReference(result.metadata?.genUi);
		expect(ref?.directory).toBe(join(root, ".narrafork/gen_ui/订单-unique"));
		expect(ref?.toolUseId).toBe("use");
		expect(ref?.toolCallId).toBe("call");
		const directory = ref?.directory as string;
		expect(await readdir(directory)).toEqual(["App.tsx"]);
		expect(await readFile(join(directory, "App.tsx"), "utf8")).toContain(
			"export default function App",
		);
		expect(events[0]).toBe("admit");
		expect(events).toContain(`journal:${directory}/App.tsx`);
		expect(events).not.toContain(`snapshot:${directory}/App.tsx`);
		expect(events).toContain(`track:${directory}/App.tsx`);
	});
	test("remote compatibility explicitly reports unavailable message-history rollback", async () => {
		const { ctx, deps, backend, events } = await fixture();
		const remote = Object.assign(Object.create(backend), {
			kind: "remote",
			deviceId: "remote",
		}) as ExecutionBackend;
		ctx.resolveBackend = () => remote;
		ctx.executionTarget = { ...ctx.executionTarget, backendKind: "remote", deviceId: "remote" };
		ctx.workspaceContext = { ...ctx.workspaceContext, deviceId: "remote" };
		const result = await executeGenUiTool({ action: "create", prefix: "demo" }, ctx, {
			...deps,
			change: async () => undefined,
		});
		expect(result.output).toContain("File saved; history is unavailable for this operation.");
		expect(result.metadata?.fileChangeHistoryUnavailable).toBe(true);
		expect(result.metadata?.fileChangeHistoryReason).toBe("remote_journal_unsupported");
		expect(result.metadata?.fileChangeEvidence).toBeUndefined();
		const ref = readGenUiFileReference(result.metadata?.genUi);
		expect(events).toContain(`snapshot:${ref?.directory}/App.tsx`);
	});
	test("exclusive mkdir collision retries without touching existing content", async () => {
		const { base, ctx, deps } = await fixture();
		const first = join(base, "demo-collision");
		await mkdir(first, { recursive: true });
		await writeFile(join(first, "App.tsx"), "do not overwrite");
		const ids = ["collision", "success"];
		const result = await executeGenUiTool({ action: "create", prefix: "demo" }, ctx, {
			...deps,
			nextId: () => ids.shift() as string,
		});
		expect(result.output).toContain("demo-success");
		expect(await readFile(join(first, "App.tsx"), "utf8")).toBe("do not overwrite");
	});
	test("atomic final mkdir allows exactly one concurrent creator", async () => {
		const { root, backend } = await fixture();
		const path = join(root, "exclusive");
		const outcomes = await Promise.all(
			Array.from({ length: 8 }, () => backend.mkdirExclusive(path, { expectedResolvedPath: path })),
		);
		expect(outcomes.filter(Boolean)).toHaveLength(1);
	});
	test("exclusive file writes do not overwrite an existing entry", async () => {
		const { root, backend } = await fixture();
		const path = join(root, "App.tsx");
		await writeFile(path, "existing");
		await expect(
			backend.writeFileBytes(path, new TextEncoder().encode("new"), {
				expectedResolvedPath: path,
				exclusive: true,
			}),
		).rejects.toThrow();
		await expect(
			backend.writeFileBytes(path, new TextEncoder().encode("new"), { exclusive: true }),
		).rejects.toThrow();
		expect(await readFile(path, "utf8")).toBe("existing");
	});
	test("Git worktree root wins over a nested cwd", async () => {
		const { root, ctx, deps } = await fixture();
		const cwd = join(root, "nested");
		await mkdir(cwd);
		ctx.cwd = cwd;
		ctx.workspaceContext = {
			...ctx.workspaceContext,
			cwd,
			git: { rootPath: root, workspaceKey: "git-key", repositoryKey: "repo" },
		};
		ctx.executionTarget = { ...ctx.executionTarget, cwd };
		const result = await executeGenUiTool({ action: "create", prefix: "demo" }, ctx, deps);
		expect(result.output).toContain(join(root, ".narrafork/gen_ui/demo-unique"));
		expect(readGenUiFileReference(result.metadata?.genUi)?.workspaceKey).toBe("git-key");
	});
	test("inline publication retains its runtime, writeback target and permanent link", async () => {
		const { ctx, deps } = await fixture();
		const args = {
			action: "render",
			source: "<Text>Updated</Text>",
			artifactId: "original",
			handoffId: "grant",
		} as const;
		const result = await executeGenUiTool(args, ctx, {
			...deps,
			async recordCanvas(input) {
				expect(input).toMatchObject({
					artifactId: "original",
					handoffId: "grant",
					source: args.source,
					toolCallId: "call",
					narratorId: "n",
				});
				return { id: "original" };
			},
		});
		expect(result.output).toContain("nf-canvas://open?id=original");
		expect(result.metadata?.genUiInline).toEqual({
			version: 1,
			kit: "builtin",
			canvasId: "original",
		});
		await expect(
			executeGenUiTool(args, ctx, {
				...deps,
				async recordCanvas() {
					throw new Error("publication conflict");
				},
			}),
		).rejects.toThrow("publication conflict");
	});
	test("show publishes metadata and a stable link without writing workspace files", async () => {
		const { base, ctx, deps, events } = await fixture();
		const directory = join(base, "existing");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "App.tsx"), "export default ()=>null");
		ctx.executionTarget = {
			...ctx.executionTarget,
			lexicalPath: directory,
			canonicalPath: directory,
		};
		const result = await executeGenUiTool(
			{ action: "show", path: directory, size: "lg" },
			ctx,
			deps,
		);
		expect(result.output).toStartWith("Shown:");
		expect(result.output).toContain("nf-canvas://open?id=fixture-artifact");
		expect(result.output).not.toContain("nf-canvas://open?narratorId=");
		expect(readGenUiFileReference(result.metadata?.genUi)?.canvasId).toBe("fixture-artifact");
		expect(result.output).toContain("Artifact: fixture-artifact");
		expect(result.metadata?.genUiShow).toMatchObject({ display: "panel" });
		expect(result.output).toContain("File apps run offline");
		expect(result.metadata?.genUiShow).toMatchObject({ version: 1, size: "lg" });
		expect(
			Date.now() - Date.parse((result.metadata?.genUiShow as { shownAt: string }).shownAt),
		).toBeLessThan(5000);
		expect(events).toEqual([`read:${directory}/App.tsx`]);
	});
	test("rejects stale workspace and offline/legacy remote without local fallback", async () => {
		const { ctx, deps, backend, root } = await fixture();
		ctx.assertWorkspaceCurrent = () => {
			throw new Error("workspace changed");
		};
		await expect(executeGenUiTool({ action: "create", prefix: "x" }, ctx, deps)).rejects.toThrow(
			"workspace changed",
		);
		ctx.assertWorkspaceCurrent = undefined;
		ctx.resolveBackend = () => {
			throw new Error("remote offline");
		};
		await expect(executeGenUiTool({ action: "create", prefix: "x" }, ctx, deps)).rejects.toThrow(
			"remote offline",
		);
		ctx.resolveBackend = () =>
			Object.assign(Object.create(backend), { mkdirExclusive: undefined }) as ExecutionBackend;
		await expect(executeGenUiTool({ action: "create", prefix: "x" }, ctx, deps)).rejects.toThrow(
			"upgrade",
		);
		expect(await readdir(root)).toEqual([]);
	});
	test("rejects symlinked roots, outside directories and symlinked imported files", async () => {
		const { root, base, backend, ctx } = await fixture();
		const directory = join(base, "safe");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "App.tsx"), "export default ()=>null");
		await expect(
			validateDirectory(backend, ctx.workspaceContext, root, ctx.signal),
		).rejects.toThrow("directly inside");
		await writeFile(join(root, "outside.ts"), "secret");
		await symlink(join(root, "outside.ts"), join(directory, "escape.ts"));
		await expect(
			checkedIdentity(backend, join(directory, "escape.ts"), ctx.signal),
		).rejects.toThrow("symbolic links");
		// The local bounded glob omits symlinks; even a backend that lists one is rejected.
		const includingAlias = Object.assign(Object.create(backend), {
			glob: async () => ["App.tsx", "escape.ts"],
		}) as ExecutionBackend;
		await expect(
			collectSources(includingAlias, directory, async (path) => path, ctx.signal),
		).rejects.toThrow("symbolic links");
	});
	test("enforces file count, single-file, total-source limits and per-file authorization", async () => {
		const { base, backend, ctx } = await fixture();
		const directory = join(base, "bounded");
		await mkdir(directory, { recursive: true });
		const app = join(directory, "App.tsx");
		await writeFile(app, "export default ()=>null");
		await expect(
			collectSources(
				backend,
				directory,
				async () => {
					throw new Error("Read denied");
				},
				ctx.signal,
			),
		).rejects.toThrow("Read denied");
		await writeFile(app, "x".repeat(512 * 1024 + 1));
		await expect(
			collectSources(backend, directory, async (path) => path, ctx.signal),
		).rejects.toThrow("512 KiB");
		await writeFile(app, "x".repeat(512 * 1024));
		for (let i = 0; i < 4; i++) await writeFile(join(directory, `${i}.ts`), "x".repeat(512 * 1024));
		await expect(
			collectSources(backend, directory, async (path) => path, ctx.signal),
		).rejects.toThrow("limit");
		await rm(directory, { recursive: true });
		await mkdir(directory);
		await Promise.all(
			Array.from({ length: 129 }, (_, i) => writeFile(join(directory, `${i}.ts`), "x")),
		);
		await expect(
			collectSources(backend, directory, async (path) => path, ctx.signal),
		).rejects.toThrow("128-file");
	});
	test("saved references cannot authorize another cwd or device", async () => {
		const { ctx, backend } = await fixture();
		const reference = {
			version: 1 as const,
			toolUseId: "use",
			toolCallId: "call",
			deviceId: "remote",
			workspaceKey: "workspace",
			cwd: ctx.cwd,
			directory: "d",
			entry: "App.tsx",
			title: "x",
		};
		expect(() => assertReferenceWorkspace(reference, ctx.workspaceContext, backend)).toThrow(
			"different execution workspace",
		);
	});
});
