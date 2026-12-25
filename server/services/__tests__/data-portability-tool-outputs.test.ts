/**
 * Data portability and tool results: a result lives in `narrator_tool_outputs`, and the archive
 * writes it into its own `narrator_tool_calls.output_json`, so the archive format stays the same
 * and any importer, older ones included, gets every result. Clearing sessions removes results,
 * and an import writes the results it brings to side rows.
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every database/file belongs to this disposable fixture, never the running instance.
const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-portability-tool-outputs-"));
process.env.NARRAFORK_HOME = testHome;
const { sqlite } = await import("../../db");
const { applyImport, clearData, exportData, previewImport } = await import("../data-portability");

const NOW = "2026-12-01T00:00:00Z";
const include = { sessions: true, requests: false, providers: false };

function session() {
	sqlite.run(
		`INSERT INTO narrators (id, type, owner_user_id, visibility, write_audience, created_at, updated_at)
		 VALUES ('n', 'primary', 'writer', 'private', 'owner', ?, ?)`,
		[NOW, NOW],
	);
	sqlite.run(
		"INSERT INTO narrator_messages (id, narrator_id, role, content_json, created_at) VALUES ('m', 'n', 'assistant', '[]', ?)",
		[NOW],
	);
}
function call(id: string, result: string | null) {
	sqlite.run(
		`INSERT INTO narrator_tool_calls (id, narrator_id, message_id, tool_use_id, tool_name, status, created_at)
		 VALUES (?, 'n', 'm', ?, 'Bash', 'success', ?)`,
		[id, `use-${id}`, NOW],
	);
	if (result !== null)
		sqlite.run("INSERT INTO narrator_tool_outputs (tool_call_id, output_json) VALUES (?, ?)", [
			id,
			result,
		]);
}
const archivedOutput = (database: Database, id: string) =>
	database.query("SELECT output_json AS o FROM narrator_tool_calls WHERE id = ?").get(id);
const sideOutput = (id: string) =>
	sqlite.query("SELECT output_json AS o FROM narrator_tool_outputs WHERE tool_call_id = ?").get(id);
const sideCount = () =>
	(sqlite.query("SELECT count(*) AS n FROM narrator_tool_outputs").get() as { n: number }).n;

async function archive() {
	const bytes = await readFile((await exportData(include)).zipPath);
	const upload = bytes.buffer.slice(
		bytes.byteOffset,
		bytes.byteOffset + bytes.byteLength,
	) as ArrayBuffer;
	const previewAgain = () => previewImport(upload, "tool-outputs.zip");
	return { ...(await previewAgain()), previewAgain };
}

beforeEach(() => {
	sqlite.run("DELETE FROM narrator_message_refs");
	sqlite.run("DELETE FROM narrator_tool_outputs");
	sqlite.run("DELETE FROM narrator_tool_calls");
	sqlite.run("DELETE FROM narrator_messages");
	sqlite.run("DELETE FROM narrator_runtime");
	sqlite.run("DELETE FROM narrators");
	sqlite.run(
		"INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES ('writer', 'writer', 'x', 'admin', ?)",
		[NOW],
	);
});
afterAll(async () => {
	const { shutdownDbWorkerPool } = await import("../../lib/db-worker/pool");
	await shutdownDbWorkerPool();
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

test("the archive carries results in the ledger column and no side table", async () => {
	session();
	call("result", '"side result"');
	call("empty", null);
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath, { readonly: true });
	try {
		expect(archivedOutput(snapshot, "result")).toEqual({ o: '"side result"' });
		expect(archivedOutput(snapshot, "empty")).toEqual({ o: null });
		expect(
			snapshot
				.query(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'narrator_tool_outputs'",
				)
				.get(),
		).toBeNull();
	} finally {
		snapshot.close();
	}
	// The live database is untouched.
	expect(sideCount()).toBe(1);

	await clearData("sessions");
	expect(sideCount()).toBe(0);
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(sideOutput("result")).toEqual({ o: '"side result"' });
	expect(sideOutput("empty")).toBeNull();
	expect(sideCount()).toBe(1);
});

test("an import keeps the result of a call that is already local", async () => {
	session();
	call("kept", '"archived result"');
	const preview = await archive();
	sqlite.run(
		"UPDATE narrator_tool_outputs SET output_json = '\"local result\"' WHERE tool_call_id = 'kept'",
	);
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(sideOutput("kept")).toEqual({ o: '"local result"' });
	expect(sideCount()).toBe(1);
});

const form = {
	title: "Pick a label",
	context: "For the primary action",
	source: '<Stack><TextInput bind="label"/><Button onClick={submit("Save")}>Save</Button></Stack>',
};
function requestSession(...requestIds: string[]) {
	session();
	sqlite.run(
		`INSERT INTO narrator_turns (id, narrator_id, status, started_at, ended_at)
		 VALUES ('turn', 'n', 'completed', ?, ?)`,
		[NOW, NOW],
	);
	sqlite.run("UPDATE narrator_messages SET turn_id = 'turn' WHERE id = 'm'");
	sqlite.run(
		"INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('ref', 'n', 'm', 1)",
	);
	for (const requestId of requestIds) {
		const id = `call-${requestId}`;
		call(id, JSON.stringify({ _metadata: { genUiRequest: { version: 1, requestId } } }));
		sqlite.run(
			`UPDATE narrator_tool_calls SET tool_name = 'GenUI', execution_identity_version = 1,
			 execution_attempt = 1, input_json = ? WHERE id = ?`,
			[JSON.stringify({ action: "request", ...form }), id],
		);
		sqlite.run(
			`INSERT INTO narrator_questions (id, narrator_id, tool_call_id, tool_use_id, origin,
			 questions_json, assigned_user_id, execution_principal_json, assignment_version, created_at)
			 VALUES (?, 'n', ?, ?, 'input_request', ?, 'writer', '{"version":1,"userId":"writer"}', 3, ?)`,
			[requestId, id, `use-${id}`, JSON.stringify({ version: 1, ...form }), NOW],
		);
	}
}

test("an imported GenUI request is actionable only at its new assignment and never reopens on overwrite", async () => {
	const { getGenUiRequest, submitGenUiRequest } = await import("../gen-ui/input-request");
	const { listHumanAttentionForPrincipal } = await import("../human-attention-service");
	const { setQuestionServiceSeam } = await import("../narrator-question-service");
	const scheduled: unknown[] = [];
	const previous = setQuestionServiceSeam({
		isLoopRunning: () => false,
		broadcastToNarrator: () => {},
		scheduleQuestionAnswerDelivery: async (narratorId, messageId, _text, principal) => {
			scheduled.push({ narratorId, messageId, principal });
			return { ready: true, started: false };
		},
	});
	try {
		requestSession("pending");
		sqlite.run(
			`UPDATE narrator_tool_calls SET input_json = json_set(input_json,
			'$.__geminiThoughtSignature', ?, '$.__geminiThoughtSignatureSource', 'gemini')`,
			["x".repeat(2048)],
		);
		const preview = await archive();
		await clearData("sessions");
		const options = { include, importingUserId: "writer" };
		await applyImport(preview.token, options);
		const actor = { userId: "writer", narratorId: "n", requestId: "pending" };
		const page = await listHumanAttentionForPrincipal({ userId: actor.userId, isAdmin: true });
		expect(page.items).toMatchObject([
			{ requestId: actor.requestId, toolName: "Canvas", summary: form.title, canAct: true },
		]);
		const detail = await getGenUiRequest(actor);
		expect(detail).toMatchObject({ ...form, status: "open" });
		expect(detail.assignmentVersion).toBeGreaterThan(3);
		const submit = (assignmentVersion: number) =>
			submitGenUiRequest({
				...actor,
				submission: {
					status: "submitted",
					submissionId: "client",
					revision: detail.revision,
					assignmentVersion,
					fields: { label: "Start" },
					message: "Save",
				},
			});
		expect(await submit(3).catch((error: unknown) => error)).toMatchObject({
			code: "UI_REQUEST_CHANGED",
		});
		// Restoring the same archive twice must not accept the first window's submission.
		const nextBackup = await archive();
		await clearData("sessions");
		await applyImport((await preview.previewAgain()).token, options);
		expect(await submit(detail.assignmentVersion).catch((error: unknown) => error)).toMatchObject({
			code: "UI_REQUEST_CHANGED",
		});
		// A restored form has no source turn locally but survives a second backup.
		await clearData("sessions");
		await applyImport(nextBackup.token, options);
		const restored = await getGenUiRequest(actor);
		expect(restored.assignmentVersion).toBeGreaterThan(detail.assignmentVersion);
		expect(scheduled).toEqual([]);
		const { answerMessageId } = await submit(restored.assignmentVersion);
		await applyImport((await preview.previewAgain()).token, {
			...options,
			conflictDefault: "overwrite",
		});
		expect(await getGenUiRequest(actor)).toMatchObject({ status: "answered", answerMessageId });
		expect(scheduled).toEqual([
			{
				narratorId: actor.narratorId,
				messageId: answerMessageId,
				principal: { version: 1, userId: actor.userId, crossRecallRestricted: true },
			},
		]);
	} finally {
		setQuestionServiceSeam(previous);
	}
});

test("the ZIP carries only unanswered personal forms, without execution authority", async () => {
	requestSession(
		"live",
		"old",
		"answered",
		"stale",
		"event",
		"scheduled",
		"timer",
		"wrong",
		"noTurn",
	);
	sqlite.exec(`
		INSERT INTO narrator_turns (id, narrator_id, status, started_at, ended_at, usage_json)
		 SELECT 'timer', 'n', status, started_at, ended_at,
		 '{"$scheduledRun":{"taskId":"task","logicalRunId":"run","userId":"writer"}}' FROM narrator_turns;
		INSERT INTO narrator_messages (id, narrator_id, role, turn_id, content_json, created_at)
		 SELECT 'timer', 'n', 'assistant', 'timer', '[]', created_at FROM narrator_messages;
		INSERT INTO narrator_message_refs (id, narrator_id, message_id, seq) VALUES ('r2','n','timer',2);
		UPDATE narrator_tool_calls SET message_id = 'timer' WHERE id = 'call-timer';
		INSERT INTO narrator_messages (id, narrator_id, role, turn_id, content_json, created_at)
		 SELECT 'missing', 'n', 'assistant', 'missing', '[]', created_at FROM narrator_messages WHERE id = 'm';
		UPDATE narrator_tool_calls SET message_id = 'missing' WHERE id = 'call-noTurn';
		UPDATE narrator_questions SET origin = 'agent_async' WHERE id = 'old';
		UPDATE narrator_questions SET status = 'answered' WHERE id = 'answered';
		UPDATE narrator_questions SET answers_json = '{}' WHERE id = 'stale';
		INSERT INTO narrator_question_events (question_id, message_id, kind, created_at)
		 SELECT 'event', 'm', 'answer', created_at FROM narrator_questions WHERE id = 'event';
		UPDATE narrator_questions SET execution_principal_json =
		 json_set(execution_principal_json, '$.scheduledTaskId', 'task') WHERE id = 'scheduled';
		UPDATE narrator_questions SET execution_principal_json =
		 json_set(execution_principal_json, '$.userId', 'other') WHERE id = 'wrong';
	`);
	const preview = await archive();
	const snapshot = new Database(preview.snapshotPath);
	try {
		const rows = snapshot
			.query<Record<string, unknown>, []>("SELECT * FROM narrator_questions")
			.all();
		expect(rows).toHaveLength(1);
		expect(Object.fromEntries(Object.entries(rows[0]).filter(([, v]) => v !== null))).toEqual({
			id: "live",
			narrator_id: "n",
			tool_call_id: "call-live",
			tool_use_id: "use-call-live",
			origin: "input_request",
			status: "open",
			assigned_user_id: "writer",
			assignment_version: 3,
			questions_json: JSON.stringify({ version: 1, ...form }),
			created_at: NOW,
		});
		// A different request's success result cannot authenticate this definition.
		snapshot.run(`UPDATE narrator_tool_calls SET output_json =
		 json_set(output_json, '$._metadata.genUiRequest.requestId', 'old') WHERE id = 'call-live'`);
	} finally {
		snapshot.close();
	}
	await clearData("sessions");
	await applyImport(preview.token, { include, importingUserId: "writer" });
	expect(sqlite.query("SELECT id FROM narrator_questions").all()).toEqual([]);
});

test("existing sessions, other or missing accounts and old archives keep history but no live request", async () => {
	requestSession("pending");
	const preview = await archive();
	await clearData("sessions");
	const historyOnly = async (token: string, importingUserId = "writer") => {
		await applyImport(token, { include, importingUserId, conflictDefault: "overwrite" });
		expect(sideCount()).toBe(1);
		expect(sqlite.query("SELECT id FROM narrator_questions").all()).toEqual([]);
		await clearData("sessions");
	};
	session();
	await historyOnly(preview.token);
	sqlite.run(
		"INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('other', 'other', 'x', 'admin', ?)",
		[NOW],
	);
	await historyOnly((await preview.previewAgain()).token, "other");
	for (const change of [
		"DROP TABLE narrator_questions",
		"UPDATE narrator_tool_calls SET execution_identity_version = 0",
		"UPDATE narrator_tool_calls SET input_json = json_set(input_json, '$.title', 'Changed')",
		"DELETE FROM narrator_message_refs",
		`UPDATE narrators SET traits = '["bot"]'`,
		`UPDATE narrators SET runtime_registration_json = '{"version":1,"run":{"logicalRunId":"run","scheduledTaskId":"task"}}'`,
		"UPDATE narrator_questions SET questions_json = 'invalid'",
		// Budget overflow keeps the whole conversation, not a partially actionable inbox.
		`INSERT INTO narrator_questions SELECT q.* FROM narrator_questions q CROSS JOIN
		 (WITH RECURSIVE x(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM x WHERE i<256) SELECT i FROM x)`,
	]) {
		const altered = await preview.previewAgain();
		const snapshot = new Database(altered.snapshotPath);
		try {
			snapshot.run(change);
		} finally {
			snapshot.close();
		}
		await historyOnly(altered.token);
	}
	sqlite.run("UPDATE users SET role = 'user' WHERE id = 'writer'");
	await historyOnly((await preview.previewAgain()).token);
	sqlite.run("DELETE FROM users WHERE id = 'writer'");
	await historyOnly((await preview.previewAgain()).token);
});
