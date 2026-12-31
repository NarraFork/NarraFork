import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { access, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray } from "drizzle-orm";
import {
	narratorBlacklistDirs,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	users,
} from "../db/schema";
import { localBackend } from "../lib/agent/execution/registry";
import { executeTool } from "../lib/agent/tool-executor";
import { toolRegistry } from "../lib/agent/tool-registry";
import { bashTool } from "../lib/agent/tools/bash";
import { computerUseTool } from "../lib/agent/tools/computer-use";
import { modelRoutingTool } from "../lib/agent/tools/model-routing";
import { readTool } from "../lib/agent/tools/read";
import { sendTool } from "../lib/agent/tools/send";
import { webFetchTool } from "../lib/agent/tools/web-fetch";
import { writeTool } from "../lib/agent/tools/write";
import type { AgentConfig, AgentToolUse, ToolCallBinding } from "../lib/agent/types";
import {
	callComputerUseTool,
	closeAllComputerUseSessions,
	getComputerUseSessionStatus,
	setComputerUseSpawnOverrideForTests,
} from "../lib/computer-use/session";
import { generateId } from "../lib/id";
import { withRuntimePolicyTrait } from "../lib/runtime-policy-trait";
import { getSettingsRevision, saveSettings, settings } from "../lib/settings";
import { settingsUpdateLock } from "../lib/settings/write-lock";
import { updateAgentCapabilities } from "./agent-capabilities";
import { compileDelegationPolicy } from "./agent-runtime/policy";
import { executionPolicyEngine } from "./execution-policy/engine";
import { executionPolicyRepository } from "./execution-policy/repository";
import { materializeLegacyDelegations } from "./legacy-delegation-materializer";
import {
	handlePermission,
	reprocessAllPendingPermissions,
	resolvePermission,
} from "./narrator-permission";
import { narratorPersistence } from "./narrator-persistence";
import { narratorService } from "./narrator-service";
import { pendingPermissions } from "./narrator-session-state";
import { permissionPolicyChanges, permissionRuleService } from "./permission-rule-service";
import {
	buildFinalToolStartAuthorization,
	persistPermissionResolvedInput,
} from "./tool-final-start-authorization";
import { resetTraitLayerCaches, resolveNarratorRuntimePolicy } from "./trait-layer-service";

const { db, sqlite } = await import("../db");
toolRegistry.register(writeTool);
toolRegistry.register(bashTool);
toolRegistry.register(readTool);
toolRegistry.register(webFetchTool);
toolRegistry.register(sendTool);
toolRegistry.register(modelRoutingTool);
toolRegistry.register(computerUseTool);
let cwd: string, owner: string, parentId: string;
let actorIds: string[] = [],
	messageIds: string[] = [],
	callIds: string[] = [];
let writeSpy: ReturnType<typeof spyOn>, execSpy: ReturnType<typeof spyOn>;
const now = () => new Date().toISOString();
beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "nf-final-start-"));
	owner = generateId();
	parentId = generateId();
	await db
		.insert(users)
		.values({ id: owner, username: owner, passwordHash: "fixture", createdAt: now() });
	await db.insert(narrators).values({
		id: parentId,
		title: "root",
		cwd,
		ownerUserId: owner,
		permissionMode: "bypassPermissions",
		createdAt: now(),
		updatedAt: now(),
	});
	actorIds = [parentId];
	messageIds = [];
	callIds = [];
	writeSpy = spyOn(localBackend, "writeFileBytes");
	execSpy = spyOn(localBackend, "execCommand");
});
afterEach(async () => {
	writeSpy.mockRestore();
	execSpy.mockRestore();
	for (const id of actorIds) executionPolicyEngine.invalidate(id);
	if (callIds.length)
		await db.delete(narratorToolCalls).where(inArray(narratorToolCalls.id, callIds));
	if (messageIds.length) {
		await db.delete(narratorMessageRefs).where(inArray(narratorMessageRefs.messageId, messageIds));
		await db.delete(narratorMessages).where(inArray(narratorMessages.id, messageIds));
	}
	for (const id of [...actorIds].reverse()) await db.delete(narrators).where(eq(narrators.id, id));
	await db.delete(users).where(eq(users.id, owner));
	await rm(cwd, { recursive: true, force: true });
});
async function actor(kind: "primary" | "subagent") {
	if (kind === "primary") return parentId;
	const id = generateId();
	actorIds.push(id);
	await db.insert(narrators).values({
		id,
		title: "child",
		cwd,
		type: "subagent",
		variant: "subagent:general",
		parentNarratorId: parentId,
		aclRootNarratorId: parentId,
		ownerUserId: owner,
		permissionMode: "bypassPermissions",
		createdAt: now(),
		updatedAt: now(),
	});
	await materializeLegacyDelegations([id]);
	return id;
}
async function fixture(
	kind: "primary" | "subagent" | { narratorId: string },
	toolName: "Write" | "Bash" | "Read" | "WebFetch" | "Send" | "ModelRouting" | "ComputerUse",
	explicitGuard = true,
) {
	const id = typeof kind === "string" ? await actor(kind) : kind.narratorId,
		messageId = generateId(),
		callId = generateId(),
		toolUseId = generateId();
	const output = join(cwd, "effect.txt");
	const input: Record<string, unknown> = {
		Write: { file_path: output, content: "changed" },
		Read: { file_path: output, offset: 1, limit: 1 },
		Bash: { command: "printf spawned > effect.txt", timeout: 2000 },
		WebFetch: { url: "https://example.invalid", mode: "readability" },
		Send: { id: "recipient", message: "# 审阅意见\n\n1. **第一项**：`a.py#L1` 通过\r\n" },
		ModelRouting: {
			action: "set",
			scope: "global",
			rule: { mode: "smart", factors: [] },
			revision: "initial",
		},
		ComputerUse: { action: "list_apps" },
	}[toolName];
	const tu: AgentToolUse = { name: toolName, toolUseId, input };
	messageIds.push(messageId);
	callIds.push(callId);
	await db.insert(narratorMessages).values({
		id: messageId,
		narratorId: id,
		role: "assistant",
		contentJson: [{ type: "tool_use", id: toolUseId, name: toolName, input }],
		createdAt: now(),
	});
	await db
		.insert(narratorMessageRefs)
		.values({ id: generateId(), narratorId: id, messageId, seq: 1 });
	await db.insert(narratorToolCalls).values({
		id: callId,
		narratorId: id,
		messageId,
		toolUseId,
		toolName,
		inputJson: input,
		status: "initializing",
		executionAttempt: 1,
		executionIdentityVersion: 1,
		createdAt: now(),
	});
	const binding: ToolCallBinding = { toolCallId: callId, attempt: 1 };
	const config: AgentConfig = {
		narratorId: id,
		conversationId: generateId(),
		model: "test:model",
		provider: "test",
		cwd,
		userId: owner,
		getPersonalInputUserId: () => owner,
		signal: new AbortController().signal,
		requireToolCallBinding: true,
		permissionHandler: (name, args, useId, options) =>
			handlePermission(
				id,
				config.signal,
				name,
				args,
				useId,
				cwd,
				"en",
				kind === "subagent" ? parentId : undefined,
				options,
			),
		onExecutionTargetResolved: (useId, target, receipt) =>
			narratorPersistence.updateToolCallExecutionTarget(id, useId, target, receipt),
		onExecutionPlanResolved: (useId, plan, receipt) =>
			narratorPersistence.updateToolCallExecutionPlan(id, useId, plan, receipt),
		onToolExecutionStarting: (useId, receipt, startedAt) =>
			narratorPersistence.claimToolCallExecution(id, useId, receipt, startedAt),
	};
	if (explicitGuard)
		config.onToolExecutionFinalAuthorization = buildFinalToolStartAuthorization(config);
	return { config, tu, binding, output, id, callId };
}
async function missing(path: string) {
	try {
		await access(path);
		return false;
	} catch {
		return true;
	}
}

describe("ModelRouting personal approval", () => {
	let original: typeof settings;
	beforeEach(async () => {
		original = structuredClone(settings);
		delete settings.agent.modelRouting;
		delete settings.agent.modelRoutingGrants;
		await db.update(users).set({ role: "admin" }).where(eq(users.id, owner));
	});
	afterEach(() => saveSettings(original));

	function grant(userId = owner) {
		settings.agent.modelRoutingGrants = [{ userId, grantId: generateId() }];
	}

	async function decision(callId: string) {
		return db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.id, callId),
			columns: { permissionDecidedBy: true, permissionDecisionReason: true },
		});
	}

	test("the interactive administrator's grant applies only to their own request", async () => {
		const f = await fixture("primary", "ModelRouting");
		grant();
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError, result.output).toBeFalsy();
		expect(settings.agent.modelRouting?.defaultRule?.factors).toEqual([]);
		const row = await decision(f.callId);
		expect(row?.permissionDecidedBy).toBe("auto");
		expect(row?.permissionDecisionReason).toContain("preapproved");
		expect(result.output).not.toContain(owner);
	});

	test.each([
		["another administrator's grant", false],
		["a grant in a run the administrator's own input does not drive", true],
	])("%s does not suppress the one-time prompt", async (_name, agentDriven) => {
		const f = await fixture("primary", "ModelRouting");
		grant(agentDriven ? owner : generateId());
		if (agentDriven) f.config.getPersonalInputUserId = () => undefined;
		const waiting = Promise.withResolvers<void>();
		const check = f.config.permissionHandler;
		f.config.permissionHandler = (name, args, useId, options) =>
			check(name, args, useId, {
				...options,
				onAwaitingUserDecision() {
					options?.onAwaitingUserDecision?.();
					waiting.resolve();
				},
			});
		const running = executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		try {
			await Promise.race([
				waiting.promise,
				running.then(() => {
					throw new Error("Expected an approval prompt");
				}),
			]);
			expect((await decision(f.callId))?.permissionDecisionReason).toContain("this call only");
			delete settings.agent.modelRoutingGrants;
			expect(await resolvePermission(f.callId, "allow", { userId: owner })).toBe(true);
			const result = await running;
			expect(result.isError, result.output).toBeFalsy();
			expect((await decision(f.callId))?.permissionDecidedBy).toBe("user");
			expect(settings.agent.modelRouting?.defaultRule?.factors).toEqual([]);
		} finally {
			if (pendingPermissions.has(f.callId)) await resolvePermission(f.callId, "deny");
			await running;
		}
	});

	test("external API cannot spend a person's approval even in bypass mode", async () => {
		const f = await fixture("primary", "ModelRouting");
		grant();
		const result = await handlePermission(
			f.id,
			f.config.signal,
			f.tu.name,
			f.tu.input,
			f.tu.toolUseId,
			cwd,
			"en",
			undefined,
			{ toolCallBinding: f.binding, modelRoutingActorId: owner },
			undefined,
			{ permissionMode: "bypassPermissions", allowKnowledgeWrite: true },
		);
		expect(result.behavior).toBe("deny");
	});

	for (const revoke of [
		"disable",
		"disable and enable",
		"role change",
		"read-only",
		"tool unload",
	] as const) {
		test(`waiting on the settings lock cannot outlive ${revoke}`, async () => {
			const f = await fixture("primary", "ModelRouting");
			grant();
			const tools = new Set(["ModelRouting"]);
			f.config.toolLoading = { managed: tools, current: tools, base: tools, loaded: [] };
			let loaded = true;
			f.config.isToolLoaded = () => loaded;
			const queued = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const held = settingsUpdateLock.acquire("settings", () => release.promise);
			const acquire = settingsUpdateLock.acquire.bind(settingsUpdateLock);
			const spy = spyOn(settingsUpdateLock, "acquire").mockImplementation((key, run) => {
				const result = acquire(key, run);
				if (key === "settings") queued.resolve();
				return result;
			});
			const running = executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			try {
				await Promise.race([
					queued.promise,
					running.then((result) => {
						throw new Error(`Did not reach the settings lock: ${result.output}`);
					}),
				]);
				if (revoke === "tool unload") loaded = false;
				else if (revoke === "role change")
					await db.update(users).set({ role: "user" }).where(eq(users.id, owner));
				else if (revoke === "read-only")
					await db
						.update(narrators)
						.set({ permissionMode: "readOnly" })
						.where(eq(narrators.id, parentId));
				else {
					delete settings.agent.modelRoutingGrants;
					if (revoke === "disable and enable") grant();
				}
			} finally {
				spy.mockRestore();
				release.resolve();
				await held;
			}
			const result = await running;
			expect(result.isError).toBe(true);
			expect(settings.agent.modelRouting).toBeUndefined();
		});
	}
});

describe("ComputerUse runs for an administrator while its switch is on", () => {
	let original: typeof settings;
	beforeEach(async () => {
		original = structuredClone(settings);
		settings.agent.computerUse = { enabled: true };
		await db.update(users).set({ role: "admin" }).where(eq(users.id, owner));
		setComputerUseSpawnOverrideForTests({
			command: process.execPath,
			args: [join(import.meta.dir, "../lib/computer-use/__tests__/fixtures/fake-ocu.ts"), "mcp"],
		});
	});
	afterEach(async () => {
		await closeAllComputerUseSessions();
		setComputerUseSpawnOverrideForTests(null);
		saveSettings(original);
	});

	test.each([
		["their own message", {}],
		["a scheduled task", { scheduledTaskId: "task" }],
		["a bot", { bot: true }],
		["a subagent", { parentNarratorId: "parent" }],
		["another session or a background notice", { getPersonalInputUserId: () => undefined }],
	] satisfies Array<[string, Partial<AgentConfig>]>)(
		"a run by %s goes straight to the desktop",
		async (_name, extra) => {
			const f = await fixture("primary", "ComputerUse");
			Object.assign(f.config, extra);
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result.isError, result.output).toBeFalsy();
			expect(result.output).toContain("pid=");
		},
	);

	test("other roles are refused", async () => {
		await db.update(users).set({ role: "user" }).where(eq(users.id, owner));
		const user = await fixture("primary", "ComputerUse");
		const refused = await executeTool(user.tu, user.config, { toolCallBinding: user.binding });
		expect(refused.output).toContain("restricted to administrators");
	});

	for (const revoke of ["switch off", "role change", "read-only", "tool unload"] as const) {
		test(`waiting for the desktop cannot outlive ${revoke}`, async () => {
			const f = await fixture("primary", "ComputerUse");
			const tools = new Set(["ComputerUse"]);
			f.config.toolLoading = { managed: tools, current: tools, base: tools, loaded: [] };
			let loaded = true;
			f.config.isToolLoaded = () => loaded;
			const queued = Promise.withResolvers<void>();
			f.config.onToolExecutionInvoking = () => queued.resolve();
			// Another session holds the desktop until it is stopped.
			const holder = new AbortController();
			const held = callComputerUseTool("holder", "hang", {}, { signal: holder.signal }).catch(
				() => undefined,
			);
			const running = executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			try {
				await Promise.race([
					queued.promise,
					running.then((result) => {
						throw new Error(`Did not wait for the desktop: ${result.output}`);
					}),
				]);
				if (revoke === "tool unload") loaded = false;
				else if (revoke === "switch off") settings.agent.computerUse = { enabled: false };
				else if (revoke === "role change")
					await db.update(users).set({ role: "user" }).where(eq(users.id, owner));
				else
					await db
						.update(narrators)
						.set({ permissionMode: "readOnly" })
						.where(eq(narrators.id, parentId));
			} finally {
				holder.abort();
				await held;
			}
			const result = await running;
			expect(result.isError).toBe(true);
			expect(getComputerUseSessionStatus(f.id).running).toBe(false);
		});
	}
});

// A routed tool revalidates the target after collecting the first snapshot, before compilation.
// Inject the concurrent change at that exact await, not with a timing-dependent interval.
function duringFinalPathCheck(config: AgentConfig, change: () => void) {
	const authorize = buildFinalToolStartAuthorization(config);
	config.onToolExecutionFinalAuthorization = async (context) => {
		const resolve = localBackend.resolvePathIdentity.bind(localBackend);
		const probe = spyOn(localBackend, "resolvePathIdentity").mockImplementationOnce(
			async (...args) => {
				const identity = await resolve(...args);
				change();
				return identity;
			},
		);
		try {
			return await authorize(context);
		} finally {
			probe.mockRestore();
		}
	};
}

describe("real final-start policy after snapshot/slot waits", () => {
	test("Read compiles the captured policy and tolerates unrelated saves through the last fence", async () => {
		const f = await fixture("primary", "Read");
		await Bun.write(f.output, "approved contents");
		const initialRevision = getSettingsRevision();
		const loads = spyOn(executionPolicyRepository, "loadNow");
		let readsBeforeInvocation = 0;
		duringFinalPathCheck(f.config, () => saveSettings(settings));
		f.config.onEvent = (event) => {
			if (event.type !== "tool_executing") return;
			readsBeforeInvocation = loads.mock.calls.length;
			settings.agent.compactMaxRetries++;
			saveSettings(settings);
		};
		try {
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result.output).toContain("approved contents");
			expect(result.isError).not.toBe(true);
			expect(getSettingsRevision()).toBeGreaterThanOrEqual(initialRevision + 2);
			// Initial snapshot and the post-compilation fence, no intervening policy reload.
			expect(readsBeforeInvocation).toBe(2);
			expect(loads.mock.calls.length).toBeGreaterThan(readsBeforeInvocation);
		} finally {
			loads.mockRestore();
		}
	});
	test("Write checks a deny in the initial snapshot even if advisory approval and a later read would allow it", async () => {
		const f = await fixture("primary", "Write");
		// Do not invalidate the advisory cache or change the settings generation.
		f.config.onToolExecutionBefore = async () => {
			settings.agent.blacklistDirs = [{ path: cwd, denyLevel: "denyWrite" }];
		};
		duringFinalPathCheck(f.config, () => {
			settings.agent.blacklistDirs = [];
		});
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).toBe(true);
		expect(result.output).toContain("Blacklisted by");
		expect(await missing(f.output)).toBe(true);
		expect(writeSpy).not.toHaveBeenCalled();
	});
	test("a global deny added during final path validation stops Write before I/O", async () => {
		const f = await fixture("primary", "Write");
		duringFinalPathCheck(f.config, () => {
			settings.agent.blacklistDirs = [{ path: cwd, denyLevel: "denyWrite" }];
			saveSettings(settings);
		});
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).toBe(true);
		expect(result.output).toContain("authorization changed before the tool body started");
		expect(await missing(f.output)).toBe(true);
		expect(writeSpy).not.toHaveBeenCalled();
	});
	test("the last fence also checks WebFetch policy outside the directory and command rules", async () => {
		const f = await fixture("primary", "WebFetch");
		const fetch = spyOn(webFetchTool, "execute").mockResolvedValue({ output: "unexpected fetch" });
		f.config.onEvent = (event) => {
			if (event.type !== "tool_executing") return;
			settings.agent.webFetchPolicy = { blacklist: [{ pattern: "example.invalid" }] };
		};
		try {
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result.isError).toBe(true);
			expect(result.output).toContain("authorization changed before the tool body started");
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});
	test("saving a call's input and routing waits for a held write lock", async () => {
		const f = await fixture("primary", "Write");
		const input = { file_path: f.output, content: "changed" };
		const target = {
			deviceId: "local",
			backendKind: "local" as const,
			cwd,
			lexicalPath: f.output,
			canonicalPath: f.output,
			resolvedFilePath: f.output,
			selectionSource: "session_default" as const,
		};
		const plan = {
			kind: "single" as const,
			primaryKey: "primary",
			endpoints: [{ key: "primary", operation: "write" as const, target }],
		};
		const other = new Database(sqlite.filename);
		try {
			for (const save of [
				() => persistPermissionResolvedInput(f.id, f.tu.toolUseId, f.binding, input),
				() =>
					narratorPersistence.updateToolCallExecutionPlan(f.id, f.tu.toolUseId, plan, f.binding),
			]) {
				other.run("BEGIN IMMEDIATE");
				const saving = save();
				await Bun.sleep(400);
				other.run("ROLLBACK");
				await saving;
			}
		} finally {
			other.close();
		}
		const call = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.id, f.callId),
		});
		expect(call).toMatchObject({ inputJson: input, executionDeviceId: "local", executionCwd: cwd });
	});
	test("canonicalized tool input stores the new UTF-16 character cache atomically", async () => {
		const f = await fixture("primary", "Write");
		const updatedInput = { file_path: f.output, content: "中文😀" };
		await persistPermissionResolvedInput(f.id, f.tu.toolUseId, f.binding, updatedInput);
		const call = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.id, f.callId),
		});
		expect(call?.inputJson).toEqual(updatedInput);
		expect(call?.inputChars).toBe(JSON.stringify(updatedInput).length);
		await db
			.update(narratorToolCalls)
			.set({ status: "success" })
			.where(eq(narratorToolCalls.id, f.callId));
		await expect(
			persistPermissionResolvedInput(f.id, f.tu.toolUseId, f.binding, { content: "rejected" }),
		).rejects.toThrow("expired/started");
		const unchanged = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.id, f.callId),
		});
		expect(unchanged?.inputChars).toBe(call?.inputChars);
		expect(unchanged?.inputJson).toEqual(updatedInput);
	});

	for (const kind of ["primary", "subagent"] as const)
		for (const tool of ["Write", "Bash"] as const) {
			test(`${kind} ${tool}: a newly added ancestor blacklist wins over the prior real allow`, async () => {
				const f = await fixture(kind, tool);
				let entered!: () => void, release!: () => void;
				const ready = new Promise<void>((resolve) => {
					entered = resolve;
				});
				const held = new Promise<void>((resolve) => {
					release = resolve;
				});
				f.config.onToolExecutionBefore = async () => {
					entered();
					await held;
				};
				const execution = executeTool(f.tu, f.config, { toolCallBinding: f.binding });
				await ready;
				try {
					const row = await db.query.narratorToolCalls.findFirst({
						where: eq(narratorToolCalls.id, f.callId),
						columns: { permissionDecidedBy: true },
					});
					expect(row?.permissionDecidedBy).toBe("auto");
					await permissionRuleService.createNarratorRule(
						parentId,
						tool === "Write"
							? {
									ruleType: "directoryBlacklist",
									value: {
										path: cwd,
										denyLevel: "denyWrite",
										targetKind: "host",
										pathFlavor: "posix",
									},
								}
							: { ruleType: "commandBlacklist", value: { pattern: "printf*", targetKind: "host" } },
					);
				} finally {
					release();
				}
				const result = await execution;
				expect(result.isError).toBe(true);
				expect(await missing(f.output)).toBe(true);
				expect(writeSpy).not.toHaveBeenCalled();
				expect(execSpy).not.toHaveBeenCalled();
			});
		}
	test("durable direct/recovery runners cannot bypass final policy by omitting the explicit hook", async () => {
		const f = await fixture("primary", "Write", false);
		f.config.onToolExecutionBefore = async () => {
			await permissionRuleService.createNarratorRule(parentId, {
				ruleType: "directoryBlacklist",
				value: { path: cwd, denyLevel: "denyWrite", targetKind: "host", pathFlavor: "posix" },
			});
		};
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).toBe(true);
		expect(await missing(f.output)).toBe(true);
		expect(writeSpy).not.toHaveBeenCalled();
	});
	test("a real positive Write control still writes when the admitted policy remains valid", async () => {
		const f = await fixture("primary", "Write");
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).not.toBe(true);
		expect(await readFile(f.output, "utf8")).toBe("changed");
		expect(await missing(f.output)).toBe(false);
	});
	test("a real positive Bash control dispatches a process only when the policy remains valid", async () => {
		const f = await fixture("primary", "Bash");
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).not.toBe(true);
		expect(await readFile(f.output, "utf8")).toBe("spawned");
		expect(execSpy).toHaveBeenCalled();
	});
	test("real subagent positive controls can Write and dispatch Bash when the policy is unchanged", async () => {
		const write = await fixture("subagent", "Write");
		const written = await executeTool(write.tu, write.config, { toolCallBinding: write.binding });
		expect(written.isError).not.toBe(true);
		expect(await readFile(write.output, "utf8")).toBe("changed");
		const bash = await fixture("subagent", "Bash");
		const executed = await executeTool(bash.tu, bash.config, { toolCallBinding: bash.binding });
		expect(executed.isError).not.toBe(true);
		expect(await readFile(bash.output, "utf8")).toBe("spawned");
		expect(execSpy).toHaveBeenCalled();
	});
	for (const kind of ["primary", "subagent"] as const)
		test(`${kind}: a ceiling tightened after approval stops the approved Write before I/O`, async () => {
			const f = await fixture(kind, "Write");
			// The subagent fixture follows its parent as its stored policy source; the primary
			// tightens its own ceiling.
			f.config.onToolExecutionBefore = async () => {
				await db
					.update(narrators)
					.set({ traits: withRuntimePolicyTrait([], { version: 1, readOnly: true }) })
					.where(eq(narrators.id, parentId));
				resetTraitLayerCaches();
			};
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result.isError).toBe(true);
			expect(result.output).toContain("capability ceiling");
			expect(await missing(f.output)).toBe(true);
			expect(writeSpy).not.toHaveBeenCalled();
		});
	function makeReadOnly(id: string) {
		db.update(narrators)
			.set({
				traits: withRuntimePolicyTrait([], { version: 1, readOnly: true, readOnlyGitShell: true }),
			})
			.where(eq(narrators.id, id))
			.run();
	}
	test("a still-allowed tool receives the final ceiling without mutating shared config", async () => {
		const f = await fixture("subagent", "Read");
		await Bun.write(f.output, "readable");
		f.config.runtimePolicy = await resolveNarratorRuntimePolicy(f.id, owner);
		f.config.onToolExecutionBefore = async () => makeReadOnly(parentId);
		const read = spyOn(readTool, "execute");
		try {
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result.output).toContain("readable");
			expect(read.mock.calls[0][1].runtimePolicy?.readOnlyGitShell).toBe(true);
			expect(f.config.runtimePolicy.readOnlyGitShell).toBe(false);
		} finally {
			read.mockRestore();
		}
	});
	async function startPending(f: Awaited<ReturnType<typeof fixture>>) {
		await db.update(narrators).set({ permissionMode: "default" }).where(eq(narrators.id, f.id));
		const waiting = Promise.withResolvers<void>();
		const check = f.config.permissionHandler;
		f.config.permissionHandler = (name, args, useId, options) =>
			check(name, args, useId, {
				...options,
				onAwaitingUserDecision() {
					options?.onAwaitingUserDecision?.();
					waiting.resolve();
				},
			});
		const running = executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		await Promise.race([
			waiting.promise,
			running.then((result) => {
				throw new Error(`Expected pending approval, got ${result.output}`);
			}),
		]);
		return { ...f, running, pending: pendingPermissions.get(f.callId) };
	}
	describe("a call recorded with its Gemini thought signature", () => {
		let send: ReturnType<typeof spyOn>;
		beforeEach(() => {
			send = spyOn(sendTool, "execute").mockResolvedValue({ output: "sent", isError: false });
		});
		afterEach(() => send.mockRestore());

		const signature = { __geminiThoughtSignature: "sig", __geminiThoughtSignatureSource: "src" };
		const recorded = async (callId: string) =>
			(
				await db.query.narratorToolCalls.findFirst({
					where: eq(narratorToolCalls.id, callId),
				})
			)?.inputJson;
		async function signedSend() {
			const f = await fixture("primary", "Send");
			await db
				.update(narratorToolCalls)
				.set({ inputJson: { ...f.tu.input, ...signature } })
				.where(eq(narratorToolCalls.id, f.callId));
			return f;
		}
		/** Change the recorded input once the call is approved and claimed. */
		function rewriteOnStart(
			f: Awaited<ReturnType<typeof signedSend>>,
			inputJson: Record<string, unknown>,
		) {
			f.config.onToolExecutionStarting = async (useId, binding, startedAt) => {
				const claimed = await narratorPersistence.claimToolCallExecution(
					f.id,
					useId,
					binding,
					startedAt,
				);
				await db
					.update(narratorToolCalls)
					.set({ inputJson })
					.where(eq(narratorToolCalls.id, f.callId));
				return claimed;
			};
		}

		test("runs when approved automatically, without passing the signature on", async () => {
			const f = await signedSend();
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result).toMatchObject({ isError: false });
			expect(send).toHaveBeenCalledTimes(1);
			expect(send.mock.calls[0][0]).toEqual(f.tu.input);
			expect(await recorded(f.callId)).toEqual({ ...f.tu.input, ...signature });
		});

		test("runs when a person approves it", async () => {
			const f = await startPending(await signedSend());
			await resolvePermission(f.callId, "allow");
			expect(await f.running).toMatchObject({ isError: false });
			expect(send).toHaveBeenCalledTimes(1);
			expect(await recorded(f.callId)).toEqual({ ...f.tu.input, ...signature });
		});

		for (const [change, input] of [
			["message", { message: "something else" }],
			["recipient", { id: "somebody-else" }],
			["extra argument", { model: "other:model" }],
		] as const) {
			test(`is still refused when its ${change} differs from what was approved`, async () => {
				const f = await signedSend();
				rewriteOnStart(f, { ...f.tu.input, ...signature, ...input });
				const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
				expect(result.output).toContain("approved input changed");
				expect(send).not.toHaveBeenCalled();
			});
		}

		test("is refused when the executing input carries another signature", async () => {
			const f = await signedSend();
			f.tu.input = { ...f.tu.input, __geminiThoughtSignature: "forged" };
			const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
			expect(result.output).toContain("approved input changed");
			expect(send).not.toHaveBeenCalled();
		});
	});
	async function delegate(parentNarratorId: string) {
		const row = await narratorService.createSubagent({
			subagentOriginKind: "standalone",
			parentNarratorId,
			subagentType: "general",
			cwd,
			runtimePolicy: compileDelegationPolicy({ template: "general", inheritCapabilities: true }),
		});
		actorIds.push(row.id);
		return row.id;
	}
	for (const tool of ["Write", "Bash"] as const) {
		test(`a source revocation releases only the affected second-level ${tool} approval`, async () => {
			const source = await delegate(parentId);
			const nested = await delegate(source);
			const child = await startPending(await fixture({ narratorId: nested }, tool));
			const peer = await startPending(await fixture("subagent", tool));
			try {
				expect(child.pending?.broadcastTargetId).toBe(nested);
				expect(peer.pending).toBeDefined();
				await updateAgentCapabilities(source, owner, { capabilities: { browser: "deny" } });
				expect(pendingPermissions.get(child.callId)).toBe(child.pending);
				await updateAgentCapabilities(source, owner, { capabilities: { write: "deny" } });
				expect(pendingPermissions.has(child.callId)).toBe(false);
				expect((await child.running).isError).toBe(true);
				expect(pendingPermissions.get(peer.callId)).toBe(peer.pending);
				expect(
					db.query.narratorToolCalls
						.findFirst({ where: eq(narratorToolCalls.id, child.callId) })
						.sync(),
				).toMatchObject({ status: "fail", permissionDecidedBy: "auto" });
				expect(await missing(child.output)).toBe(true);
				expect(writeSpy).not.toHaveBeenCalled();
				expect(execSpy).not.toHaveBeenCalled();
			} finally {
				for (const f of [child, peer]) {
					if (pendingPermissions.has(f.callId)) await resolvePermission(f.callId, "deny");
					await f.running;
				}
			}
		});
		test(`reprocessing an open ${tool} approval under a new read-only ceiling releases it without execution`, async () => {
			const f = await startPending(await fixture("subagent", tool));
			const { running } = f;
			makeReadOnly(f.id);
			expect(reprocessAllPendingPermissions(f.id)).toBe(1);
			expect((await running).isError).toBe(true);
			expect(await missing(f.output)).toBe(true);
			expect(writeSpy).not.toHaveBeenCalled();
			expect(execSpy).not.toHaveBeenCalled();
		});
	}
	test("parallel starts cannot use their old capability tickets after a source revocation", async () => {
		const calls = [await fixture("subagent", "Write"), await fixture("subagent", "Bash")];
		const prepared = Promise.withResolvers<void>();
		let ready = 0;
		for (const { config } of calls) {
			const authorize = buildFinalToolStartAuthorization(config);
			config.onToolExecutionFinalAuthorization = async (context) => {
				const ticket = await authorize(context);
				if (++ready === calls.length) {
					makeReadOnly(parentId);
					prepared.resolve();
				}
				await prepared.promise;
				return ticket;
			};
		}
		const results = await Promise.all(
			calls.map((f) => executeTool(f.tu, f.config, { toolCallBinding: f.binding })),
		);
		for (const result of results) {
			expect(result.isError).toBe(true);
			expect(result.output).toContain("capability ceiling changed");
		}
		expect(writeSpy).not.toHaveBeenCalled();
		expect(execSpy).not.toHaveBeenCalled();
	});
	test("revoking the actual triggering actor's ownership during preparation denies the previously allowed Write", async () => {
		const f = await fixture("primary", "Write");
		f.config.onToolExecutionBefore = async () => {
			await db.update(narrators).set({ ownerUserId: null }).where(eq(narrators.id, parentId));
		};
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).toBe(true);
		expect(await missing(f.output)).toBe(true);
		expect(execSpy).not.toHaveBeenCalled();
	});
	test("an ACL change in the final executing event is caught synchronously before Write I/O", async () => {
		const f = await fixture("primary", "Write");
		f.config.onEvent = (event) => {
			if (event.type === "tool_executing")
				db.update(narrators).set({ ownerUserId: null }).where(eq(narrators.id, parentId)).run();
		};
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).toBe(true);
		expect(await missing(f.output)).toBe(true);
		expect(result.output).toContain("Actor ACL changed");
	});
	test("a blacklist inserted by the executing-event callback is caught by the synchronous final fence", async () => {
		const f = await fixture("primary", "Write");
		f.config.onEvent = (event) => {
			if (event.type !== "tool_executing") return;
			const ruleId = generateId();
			db.insert(narratorBlacklistDirs)
				.values({
					id: ruleId,
					narratorId: parentId,
					path: cwd,
					pathKey: localBackend.paths.identityKey(cwd),
					pathFlavor: "posix",
					targetKind: "host",
					denyLevel: "denyWrite",
					enabled: true,
					createdAt: now(),
				})
				.run();
			permissionPolicyChanges.emit({
				type: "permission:policy_changed",
				narratorId: parentId,
				ruleType: "directoryBlacklist",
				ruleId,
				change: "created",
				changedAt: now(),
			});
		};
		const result = await executeTool(f.tu, f.config, { toolCallBinding: f.binding });
		expect(result.isError).toBe(true);
		expect(await missing(f.output)).toBe(true);
		expect(writeSpy).not.toHaveBeenCalled();
	});
});
