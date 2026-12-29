/**
 * A whole session whose model writes a script, with a stand-in for the model and the executor
 * built from these sources. Needs Go, so it is not a *.test.ts: the executor workflow runs it.
 */
import { afterAll, afterEach, beforeEach, expect, mock, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { narrators, narratorToolCalls, users } from "../../db/schema";
import type { DbMessage, ProviderAdapter } from "../../lib/agent/provider";
import type { AgentToolUse, ResolvedToolDefinition } from "../../lib/agent/types";
import { generateId } from "../../lib/id";

setDefaultTimeout(40_000);
const { db } = await import("../../db");
const { closePrefixSnapshotStore } = await import("../narrator-prefix-snapshots");
const realProviderModule = { ...(await import("../../lib/agent/provider")) };

let scripts: string[] = [];
let declared: string[] = [];
let sent: DbMessage[] = [];
const sentWithScript: { outputJson?: unknown }[] = [];
let requests = 0;
const provider: ProviderAdapter = {
	formatTools: (tools: ResolvedToolDefinition[]) => {
		declared = tools.map((tool) => tool.name);
		return tools;
	},
	buildHistory: async (rows) => {
		sent = rows;
		sentWithScript.push(
			...rows.flatMap((row) => row.toolCalls ?? []).filter((call) => call.toolName === "Script"),
		);
		return { history: [] };
	},
	injectSystemPrompt: () => {},
	async *chat(params) {
		params.onRequestStart?.();
		requests++;
		const code = scripts.shift();
		if (!code) yield { text: "done" };
		else {
			const toolUses: AgentToolUse[] = [
				{ toolUseId: `script-${requests}`, name: "Script", input: { code } },
			];
			yield { toolUses };
		}
	},
	generate: async () => "",
	generateWithMeta: async () => ({ text: "" }),
	generateWithHistory: async () => "",
};
mock.module("../../lib/agent/provider", () => ({
	...realProviderModule,
	getProvider: () => provider,
	resolveProviderAndModel: () => ({
		requestedProvider: "openai",
		requestedModel: "openai:test-model",
		provider: "openai",
		adapter: provider,
		model: "test-model",
	}),
}));

const { settings } = await import("../../lib/settings");
const { closeNarrator, sendMessage } = await import("../narrator-session");
const { resolvePermission } = await import("../narrator-permission");
const { pendingPermissions } = await import("../narrator-session-state");
const { narratorService } = await import("../narrator-service");
const { narratorPersistence } = await import("../narrator-persistence");
const { backgroundOccupancyStore } = await import("../background-occupancy-store");
await backgroundOccupancyStore.start();
// Built once up front, so that a turn does not wait for the compiler.
const { resolveLocalExecutorBinary } = await import("../../lib/local-executor/binary");
const binary = await resolveLocalExecutorBinary();
if (binary.status !== "ready") throw new Error(binary.reason);

const dir = mkdtempSync(join(tmpdir(), "nf-script-session-"));
const file = join(dir, "notes.txt");
const path = JSON.stringify(file);
const opened: string[] = [];
const ownerUserId = generateId();
await db.insert(users).values({
	id: ownerUserId,
	username: "script-owner",
	passwordHash: "x",
	role: "admin",
	createdAt: new Date().toISOString(),
});

beforeEach(() => {
	settings.agent.autoContinuationMode = "off";
	settings.agent.defaultModel = "openai:test-model";
	settings.agent.codeMode = false;
	requests = 0;
	scripts = [];
	writeFileSync(file, "one\ntwo\nthree\n");
});
afterEach(() => {
	for (const id of opened.splice(0)) closeNarrator(id);
});
afterAll(async () => {
	await closePrefixSnapshotStore();
	mock.module("../../lib/agent/provider", () => realProviderModule);
	mock.restore();
	rmSync(dir, { recursive: true, force: true });
});

async function until<T>(read: () => Promise<T | undefined | false>, what: string): Promise<T> {
	const deadline = Date.now() + 15_000;
	while (Date.now() < deadline) {
		const value = await read();
		if (value) return value;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for ${what}`);
}

async function session(
	codeModeOverride: "inherit" | "on" | "off",
	permissionMode = "bypassPermissions",
) {
	const { id } = await narratorService.create({
		cwd: dir,
		ownerUserId,
		permissionMode,
		codeModeOverride,
		dangerReflectionOverride: "off",
	});
	opened.push(id);
	return id;
}

async function turn(id: string) {
	const expected = requests + scripts.length + 1;
	await sendMessage(id, "go");
	return () =>
		until(async () => {
			const row = await db.query.narrators.findFirst({
				where: eq(narrators.id, id),
				columns: { status: true },
			});
			return requests >= expected && row?.status !== "working";
		}, "the turn to end");
}

async function scriptRow(id: string) {
	const row = await db.query.narratorToolCalls.findFirst({
		where: and(eq(narratorToolCalls.narratorId, id), eq(narratorToolCalls.toolName, "Script")),
	});
	if (!row) throw new Error("no Script call");
	return row;
}

test("a script reads, runs a command and edits; the history has the script only", async () => {
	scripts = [
		`const text = await tools.Read({ file_path: ${path} });
		const { exitCode, output } = await tools.Bash({ command: "wc -l < notes.txt; exit 3" });
		await tools.Edit({ file_path: ${path}, old_string: "two", new_string: "2" });
		return { lines: text.split("\\n").length, exitCode, output: output.trim() };`,
	];
	const id = await session("on");
	await (
		await turn(id)
	)();
	expect(declared).toContain("Script");
	expect(readFileSync(file, "utf8")).toBe("one\n2\nthree\n");
	const script = await scriptRow(id);
	expect(script.status).toBe("success");
	const calls = sent.flatMap((row) => row.toolCalls ?? []);
	expect(calls.map((call) => call.toolName)).toEqual(["Script"]);
	expect(JSON.stringify(calls[0].outputJson)).toContain('\\"exitCode\\":3');
	const { calls: nested } = await narratorPersistence.listNestedCalls(id, script.id);
	expect(nested.map((call) => [call.toolName, call.status])).toEqual([
		["Read", "success"],
		["Bash", "fail"],
		["Edit", "success"],
	]);
	const messages = await narratorService.getMessages(id);
	expect(JSON.stringify(messages)).not.toContain("nested_call_");
});

test("each call asks for its own approval, and a refusal reaches the script", async () => {
	scripts = [
		`const seen = [];
		for (const command of ["touch a", "touch b"]) {
			try { await tools.Bash({ command }); seen.push("ran"); } catch (error) { seen.push("refused"); }
		}
		return seen.join();`,
	];
	const id = await session("on", "default");
	const ended = await turn(id);
	const decide = async (count: number, decision: "allow" | "deny") => {
		await until(async () => {
			const rows = await db.query.narratorToolCalls.findMany({
				where: and(eq(narratorToolCalls.narratorId, id), eq(narratorToolCalls.toolName, "Bash")),
			});
			const waiting = rows.find((row) => row.status === "pending");
			return rows.length === count && waiting && pendingPermissions.has(waiting.id) && waiting;
		}, `approval ${count}`).then((row) =>
			resolvePermission(row.id, decision, { decidedBy: "user" }),
		);
	};
	await decide(1, "allow");
	await decide(2, "deny");
	await ended();
	const [script] = sent.flatMap((row) => row.toolCalls ?? []);
	expect(JSON.stringify(script.outputJson)).toContain("ran,refused");
});

test("a script can start a subagent and a background command, and gets their results", async () => {
	scripts = [
		`const report = await tools.Agent({ title: "helper", prompt: "say done" });
		const job = await tools.Bash({ command: "echo later", run_in_background: true });
		const notes = await tools.Grep({ pattern: "t", path: ${path}, output_mode: "content", "-n": false });
		const names = await tools.Glob({ pattern: "*.txt" });
		text(JSON.stringify(report)); text(JSON.stringify(job)); return { notes, names };`,
	];
	const id = await session("on");
	await (
		await turn(id)
	)();
	const script = await scriptRow(id);
	const { calls: nested } = await narratorPersistence.listNestedCalls(id, script.id);
	expect(nested.map((call) => [call.toolName, call.status])).toEqual([
		["Agent", "success"],
		["Bash", "success"],
		["Grep", "success"],
		["Glob", "success"],
	]);
	// The subagent asks the model too, so the last request can be its own.
	const output = JSON.stringify(sentWithScript.at(-1)?.outputJson);
	expect(output).toContain("<subagent_id>");
	expect(output).toContain(String.raw`\"backgroundTask\":\"echo-later\"`);
	expect(output).toContain(String.raw`{\"notes\":[\"two\",\"three\"],\"names\":[\"notes.txt\"]}`);
});

test("a command that outlives its timeout goes on, and the model hears when it ends", async () => {
	scripts = [
		`return await tools.Bash({ command: "sleep 2; echo late > late.txt", timeout: 500 });`,
	];
	const id = await session("on");
	await (
		await turn(id)
	)();
	const script = await scriptRow(id);
	expect(script.status).toBe("success");
	expect(JSON.stringify(sentWithScript.at(-1)?.outputJson)).toContain('\\"exitCode\\":null');
	expect(existsSync(join(dir, "late.txt"))).toBe(false);
	const answered = requests;
	await until(async () => requests > answered, "the notification");
	expect(readFileSync(join(dir, "late.txt"), "utf8")).toBe("late\n");
});

test("the tool is there only when the session or the default turns it on", async () => {
	const inherits = await session("inherit");
	await (
		await turn(inherits)
	)();
	expect(declared).toContain("Read");
	expect(declared).not.toContain("Script");
	settings.agent.codeMode = true;
	const off = await session("off");
	await (
		await turn(off)
	)();
	expect(declared).not.toContain("Script");
	const follows = await session("inherit");
	await (
		await turn(follows)
	)();
	expect(declared).toContain("Script");
});
