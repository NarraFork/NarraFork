/**
 * Only ComputerUse's `status` and `close` run without approval. Looking at the host's real
 * desktop needs the same approval as acting on it, and both are refused in read-only, plan and
 * review sessions and by a read-only ceiling at the final start gate, even under
 * bypassPermissions, where danger reflection reviews them instead of a person.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { cleanDb, getFileTestDb } from "../../../tests/setup";
import { narrators, narratorToolCalls } from "../../db/schema";
import { generateId } from "../../lib/id";
import {
	compileDelegationPolicy,
	COMPUTER_USE_TOOL,
	isComputerUseLocalAction,
	resolveRuntimePolicy,
	type RuntimePolicy,
	withDelegationDepth,
} from "../agent-runtime/policy";

const { db, sqlite, dispose } = getFileTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const {
	classifyBuiltinDanger,
	handlePermission,
	recheckFinalToolExecutionPermission,
	resolvePermissionDecision,
	shouldTriggerDangerReflection,
} = await import("../narrator-permission");
await import("../narrator-service");
const { narratorPersistence: persistence } = await import("../narrator-persistence");
const { executionPolicyEngine } = await import("../execution-policy/engine");

const generalPolicy = resolveRuntimePolicy([
	withDelegationDepth(
		compileDelegationPolicy({
			template: "custom-desktop-actor",
			customDefinition: { toolAccess: "custom", customTools: [COMPUTER_USE_TOOL] },
		}),
		1,
	),
]);
// Every resolved read-only ceiling narrows built-ins to the read-only list, which never
// includes ComputerUse, so it is refused by name first. To reach the per-action check this
// gate adds, take a ceiling that names ComputerUse and mark it read-only after resolution.
const readOnlyPolicy: RuntimePolicy = {
	...generalPolicy,
	tools: { ...generalPolicy.tools, readOnly: true },
};
const explorePolicy = resolveRuntimePolicy([
	withDelegationDepth(compileDelegationPolicy({ template: "explore" }), 1),
]);

let cwd: string;
const signal = new AbortController().signal;
const now = () => new Date().toISOString();

async function insertNarrator(permissionMode: typeof narrators.$inferInsert.permissionMode) {
	await db.insert(narrators).values({
		id: "n",
		cwd,
		permissionMode,
		createdAt: now(),
		updatedAt: now(),
	});
}

beforeEach(async () => {
	cleanDb(sqlite);
	executionPolicyEngine.invalidate("n");
	cwd = await mkdtemp(join(tmpdir(), "nf-computer-use-perm-"));
});
afterEach(async () => {
	executionPolicyEngine.invalidate("n");
	cleanDb(sqlite);
	await rm(cwd, { recursive: true, force: true });
});
afterAll(() => {
	mock.module("../../db", () => realDb);
	mock.restore();
	dispose();
});

async function persistedCall(toolUseId: string, input: Record<string, unknown>) {
	const message = await persistence.persistAssistantMessage("n", {
		uuid: generateId(),
		session_id: "fixture",
		message: { content: [{ type: "tool_use", id: toolUseId, name: COMPUTER_USE_TOOL, input }] },
	});
	const call = await db.query.narratorToolCalls.findFirst({
		where: eq(narratorToolCalls.messageId, message.id),
	});
	if (!call) throw new Error("Missing persisted tool call");
	return persistence.getToolCallBinding("n", message.id, toolUseId, call.id);
}

async function decide(input: Record<string, unknown>, toolUseId: string) {
	const binding = await persistedCall(toolUseId, input);
	// A default-mode `ask` waits for a person; resolve it as soon as it is pending.
	const result = await Promise.race([
		handlePermission("n", signal, COMPUTER_USE_TOOL, input, toolUseId, cwd, "en", undefined, {
			toolCallBinding: binding,
		}),
		waitForPending(toolUseId),
	]);
	return { result, binding };
}

async function decideUnraced(input: Record<string, unknown>, toolUseId: string) {
	const binding = await persistedCall(toolUseId, input);
	const result = await handlePermission(
		"n",
		signal,
		COMPUTER_USE_TOOL,
		input,
		toolUseId,
		cwd,
		"en",
		undefined,
		{ toolCallBinding: binding },
	);
	return { result, binding };
}

async function waitForPending(toolUseId: string): Promise<{ behavior: "ask" }> {
	for (let i = 0; i < 200; i++) {
		const row = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.toolUseId, toolUseId),
		});
		if (row?.status === "pending") return { behavior: "ask" };
		await Bun.sleep(10);
	}
	return new Promise(() => undefined);
}

const LOCAL = [{ action: "status" }, { action: "close" }];
const LOOKS = [
	{ action: "list_apps" },
	{ action: "get_app_state", app: "TextEdit" },
	{ action: "list_windows", app: "TextEdit" },
];
const ACTS = [
	{ action: "click", app: "TextEdit", element_index: "1" },
	{ action: "type_text", app: "TextEdit", text: "hi" },
	{ action: "press_key", app: "TextEdit", key: "Return" },
	{ action: "set_value", app: "TextEdit", element_index: "1", value: "x" },
	{ action: "scroll", app: "TextEdit", element_index: "1", direction: "down" },
	{ action: "drag", app: "TextEdit", from_x: 1, from_y: 1, to_x: 2, to_y: 2 },
	{
		action: "perform_secondary_action",
		app: "TextEdit",
		element_index: "1",
		secondary_action: "AXPress",
	},
];

test("only status and close leave the desktop alone", () => {
	for (const input of LOCAL) expect(isComputerUseLocalAction(input)).toBe(true);
	for (const input of [...LOOKS, ...ACTS, {}, { action: "future_action" }])
		expect(isComputerUseLocalAction(input)).toBe(false);
});

const everything = { path: "/", accessLevel: "full" as const, enabled: true };
type Decision = Parameters<typeof resolvePermissionDecision>[0];
test.each([
	["default", { permMode: "default" }, "ask"],
	["acceptEdits", { permMode: "acceptEdits" }, "ask"],
	// Directory allowlists are about files, never a stand-in for approving the desktop.
	[
		"default with a full directory allowlist",
		{ permMode: "default", whitelistDirs: [everything] },
		"ask",
	],
	["bypassPermissions", { permMode: "bypassPermissions" }, "allow"],
	["dontAsk", { permMode: "dontAsk" }, "deny"],
	["readOnly", { permMode: "readOnly" }, "deny"],
	["plan", { permMode: "default", planMode: true }, "deny"],
	[
		"relaxed plan under Allow all",
		{ permMode: "bypassPermissions", planMode: true, relaxedPlan: true },
		"deny",
	],
	["review", { permMode: "bypassPermissions", reviewReadOnlyBash: true }, "deny"],
] satisfies Array<[string, Partial<Decision>, string]>)(
	"%s: looking and acting are decided alike, status and close always run",
	(_name, mode, expected) => {
		const decide = (input: Record<string, unknown>) =>
			resolvePermissionDecision({
				toolName: COMPUTER_USE_TOOL,
				input,
				cwd: "/repo",
				...mode,
			} as Decision);
		for (const input of [...LOOKS, ...ACTS]) expect(decide(input)).toBe(expected as "ask");
		for (const input of LOCAL) expect(decide(input)).toBe("allow");
	},
);

test("Allow all: acting is high, looking at an app medium, names low, status and close nothing", () => {
	const danger = (input: Record<string, unknown>) =>
		classifyBuiltinDanger(COMPUTER_USE_TOOL, input, "/repo");
	for (const input of [...ACTS, { action: "future_action" }]) {
		const info = danger(input);
		expect(info?.severity).toBe("high");
		if (info) expect(shouldTriggerDangerReflection(info, "light")).toBe(true);
	}
	const look = danger(LOOKS[1]);
	expect(look?.severity).toBe("medium");
	if (look) expect(shouldTriggerDangerReflection(look, "standard")).toBe(true);
	expect(danger(LOOKS[0])?.severity).toBe("low");
	expect(danger(LOOKS[2])?.severity).toBe("low");
	for (const input of LOCAL) expect(danger(input)).toBeNull();
	// The reviewer sees what would be typed.
	expect(danger({ action: "type_text", app: "Terminal", text: "rm -rf ~" })?.details).toContain(
		"text: rm -rf ~",
	);
});

test("default mode asks a person before looking and before acting", async () => {
	await insertNarrator("default");
	expect((await decide(LOOKS[1], "default-look")).result.behavior).toBe("ask");
	expect((await decide(ACTS[0], "default-click")).result.behavior).toBe("ask");
	expect((await decide(LOCAL[0], "default-status")).result.behavior).toBe("allow");
});

test("readOnly mode refuses looking and acting", async () => {
	await insertNarrator("readOnly");
	expect((await decide(LOOKS[1], "readonly-look")).result.behavior).toBe("deny");
	expect((await decide(ACTS[0], "readonly-click")).result.behavior).toBe("deny");
	expect((await decide(LOCAL[1], "readonly-close")).result.behavior).toBe("allow");
});

test("Allow all pauses looking at an app and acting for danger reflection", async () => {
	await insertNarrator("bypassPermissions");
	for (const [input, id] of [
		[LOOKS[1], "bypass-look"],
		[ACTS[1], "bypass-type"],
	] as const) {
		const { result } = await decideUnraced(input, id);
		expect(result.behavior).toBe("dangerReflection");
	}
});

test("the final start gate refuses looking and acting under a read-only ceiling", async () => {
	await insertNarrator("bypassPermissions");
	await db.update(narrators).set({ dangerReflectionOverride: "off" });
	const check = async (toolUseId: string, input: Record<string, unknown>) => {
		const { result, binding } = await decide(input, toolUseId);
		expect(result.behavior).toBe("allow");
		await persistence.claimToolCallExecution("n", toolUseId, binding, Date.now());
		return {
			narratorId: "n",
			toolName: COMPUTER_USE_TOOL,
			toolUseId,
			binding,
			input,
			cwd,
			signal,
		};
	};
	const click = await check("final-click", ACTS[0]);
	await expect(
		recheckFinalToolExecutionPermission({ ...click, runtimePolicy: readOnlyPolicy }),
	).rejects.toThrow("read-only capability ceiling");
	const look = await check("final-look", LOOKS[1]);
	await expect(
		recheckFinalToolExecutionPermission({ ...look, runtimePolicy: readOnlyPolicy }),
	).rejects.toThrow("read-only capability ceiling");
	const status = await check("final-status", LOCAL[0]);
	(
		await recheckFinalToolExecutionPermission({ ...status, runtimePolicy: readOnlyPolicy })
	).assertStillCurrent();
	const work = await check("final-general-click", ACTS[0]);
	(
		await recheckFinalToolExecutionPermission({ ...work, runtimePolicy: generalPolicy })
	).assertStillCurrent();
	// A built-in read-only template does not list ComputerUse at all, so even status is refused.
	const explored = await check("final-explore-status", LOCAL[0]);
	await expect(
		recheckFinalToolExecutionPermission({ ...explored, runtimePolicy: explorePolicy }),
	).rejects.toThrow("outside the current runtime capability ceiling");
});
