/**
 * ComputerUse actions are classified per call: observing (list apps/windows, app state,
 * status, close) is a read, everything else acts on the host's real desktop. A read-only
 * ceiling refuses an acting call at the final start gate even under bypassPermissions.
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
	isComputerUseReadAction,
	resolveRuntimePolicy,
	type RuntimePolicy,
	withDelegationDepth,
} from "../agent-runtime/policy";

const { db, sqlite, dispose } = getFileTestDb();
const realDb = { ...(await import("../../db")) };
mock.module("../../db", () => ({ ...realDb, db, sqlite }));
const { handlePermission, recheckFinalToolExecutionPermission } =
	await import("../narrator-permission");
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

const READS = [
	{ action: "list_apps" },
	{ action: "get_app_state", app: "TextEdit" },
	{ action: "list_windows", app: "TextEdit" },
	{ action: "status" },
	{ action: "close" },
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

test("observing actions are reads; everything that acts on the desktop is not", () => {
	for (const input of READS) expect(isComputerUseReadAction(input)).toBe(true);
	for (const input of ACTS) expect(isComputerUseReadAction(input)).toBe(false);
	expect(isComputerUseReadAction({})).toBe(false);
});

test("default mode allows reading the desktop and asks before acting on it", async () => {
	await insertNarrator("default");
	const read = await decide({ action: "get_app_state", app: "TextEdit" }, "default-read");
	expect(read.result.behavior).toBe("allow");
	const act = await decide(ACTS[0], "default-click");
	expect(act.result.behavior).toBe("ask");
});

test("readOnly mode refuses acting on the desktop", async () => {
	await insertNarrator("readOnly");
	const act = await decide(ACTS[0], "readonly-click");
	expect(act.result.behavior).toBe("deny");
	const read = await decide(READS[0], "readonly-list");
	expect(read.result.behavior).toBe("allow");
});

test("the final start gate refuses an acting call under a read-only ceiling", async () => {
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
	const read = await check("final-read", READS[1]);
	(
		await recheckFinalToolExecutionPermission({ ...read, runtimePolicy: readOnlyPolicy })
	).assertStillCurrent();
	const work = await check("final-general-click", ACTS[0]);
	(
		await recheckFinalToolExecutionPermission({ ...work, runtimePolicy: generalPolicy })
	).assertStillCurrent();
	// A built-in read-only template does not list ComputerUse at all, so even a read is refused.
	const explored = await check("final-explore-read", READS[1]);
	await expect(
		recheckFinalToolExecutionPermission({ ...explored, runtimePolicy: explorePolicy }),
	).rejects.toThrow("outside the current runtime capability ceiling");
});
