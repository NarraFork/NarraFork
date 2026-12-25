/**
 * One administrator switch decides ComputerUse. On: every call runs without an approval or a
 * danger reflection, in every mode that may act. Off: a call waits on a card with the switch,
 * which approving the call cannot stand in for. Read-only, plan and review sessions may look but
 * not act, also at the final start gate.
 */
import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { cleanDb, getFileTestDb } from "../../../tests/setup";
import { narrators, narratorToolCalls } from "../../db/schema";
import { generateId } from "../../lib/id";
import { settings } from "../../lib/settings";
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
	isComputerUseSwitchRequest,
	recheckFinalToolExecutionPermission,
	releaseComputerUseRequests,
	resolvePermissionDecision,
	resolvePermissionOrDangerReflection,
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
	settings.agent.computerUse = { enabled: true };
});
const savedSwitch = settings.agent.computerUse;
afterEach(async () => {
	settings.agent.computerUse = savedSwitch;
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

/** The request id once the call waits on its card. */
async function pendingRequest(toolUseId: string): Promise<string> {
	for (let i = 0; i < 200; i++) {
		const row = await db.query.narratorToolCalls.findFirst({
			where: eq(narratorToolCalls.toolUseId, toolUseId),
		});
		if (row && isComputerUseSwitchRequest(row.id)) return row.id;
		await Bun.sleep(10);
	}
	throw new Error("The call never waited for the switch");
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
	{ action: "run_steps", app: "TextEdit", steps: [{ action: "press_key", key: "Return" }] },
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

type Decision = Parameters<typeof resolvePermissionDecision>[0];
// [name, mode, looking / acting with the switch on, looking / acting with it off]
test.each([
	["default", { permMode: "default" }, "allow", "allow", "ask", "ask"],
	["acceptEdits", { permMode: "acceptEdits" }, "allow", "allow", "ask", "ask"],
	["bypassPermissions", { permMode: "bypassPermissions" }, "allow", "allow", "ask", "ask"],
	["dontAsk", { permMode: "dontAsk" }, "allow", "allow", "deny", "deny"],
	["readOnly", { permMode: "readOnly" }, "allow", "deny", "ask", "deny"],
	["plan", { permMode: "default", planMode: true }, "allow", "deny", "ask", "deny"],
	[
		"relaxed plan under Allow all",
		{ permMode: "bypassPermissions", planMode: true, relaxedPlan: true },
		"allow",
		"allow",
		"ask",
		"ask",
	],
	[
		"review",
		{ permMode: "bypassPermissions", reviewReadOnlyBash: true },
		"allow",
		"deny",
		"ask",
		"deny",
	],
] satisfies Array<[string, Partial<Decision>, string, string, string, string]>)(
	"%s: the switch decides, status and close always run",
	(_name, mode, lookOn, actOn, lookOff, actOff) => {
		const decision = (input: Record<string, unknown>) =>
			resolvePermissionDecision({
				toolName: COMPUTER_USE_TOOL,
				input,
				cwd: "/repo",
				...mode,
			} as Decision);
		for (const [enabled, look, act] of [
			[true, lookOn, actOn],
			[false, lookOff, actOff],
		] as const) {
			settings.agent.computerUse = { enabled };
			for (const input of LOOKS) expect(decision(input)).toBe(look as "ask");
			for (const input of ACTS) expect(decision(input)).toBe(act as "ask");
			for (const input of LOCAL) expect(decision(input)).toBe("allow");
		}
	},
);

test.each(["default", "bypassPermissions"] as const)(
	"%s with the switch on: nothing asks and nothing is reflected on",
	async (mode) => {
		await insertNarrator(mode);
		await db.update(narrators).set({ dangerReflectionOverride: "strict" });
		for (const [index, input] of [...LOOKS, ...ACTS].entries()) {
			expect(classifyBuiltinDanger(COMPUTER_USE_TOOL, input, "/repo")).toBeNull();
			expect((await decide(input, `on-${index}`)).result.behavior).toBe("allow");
		}
	},
);

test("off: approving the call does not turn it on, turning it on releases every waiting call", async () => {
	settings.agent.computerUse = undefined;
	await insertNarrator("bypassPermissions");
	const look = decide(LOOKS[0], "off-look");
	const act = decide(ACTS[0], "off-act");
	const id = await pendingRequest("off-look");
	await pendingRequest("off-act");
	expect(await resolvePermissionOrDangerReflection(id, "allow", { userId: "admin" })).toBe(false);
	expect(isComputerUseSwitchRequest(id)).toBe(true);
	settings.agent.computerUse = { enabled: true };
	await releaseComputerUseRequests();
	expect((await look).result.behavior).toBe("allow");
	const { result, binding } = await act;
	expect(result.behavior).toBe("allow");
	// A released call also passes the final start gate, and no longer once the switch is off again.
	await persistence.claimToolCallExecution("n", "off-act", binding, Date.now());
	const check = {
		narratorId: "n",
		toolName: COMPUTER_USE_TOOL,
		toolUseId: "off-act",
		binding,
		input: ACTS[0],
		cwd,
		signal,
		runtimePolicy: generalPolicy,
	};
	(await recheckFinalToolExecutionPermission(check)).assertStillCurrent();
	settings.agent.computerUse = { enabled: false };
	await expect(recheckFinalToolExecutionPermission(check)).rejects.toThrow();
});

test("off: a person can leave it off", async () => {
	settings.agent.computerUse = undefined;
	await insertNarrator("default");
	const look = decide(LOOKS[0], "off-declined");
	const id = await pendingRequest("off-declined");
	expect(await resolvePermissionOrDangerReflection(id, "deny", { userId: "admin" })).toBe(true);
	expect((await look).result.behavior).toBe("deny");
	expect(settings.agent.computerUse).toBeUndefined();
});

test("the final start gate allows looking but not acting under a read-only ceiling", async () => {
	await insertNarrator("bypassPermissions");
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
	(
		await recheckFinalToolExecutionPermission({ ...look, runtimePolicy: readOnlyPolicy })
	).assertStillCurrent();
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
