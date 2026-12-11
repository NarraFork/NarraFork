/**
 * Driving a team coordinator needs project write (`coordinator-drive-access.ts`).
 *
 * A person holding a write grant on the coordinator session but only read on the team's project
 * must not make the coordinator act — it merges into and moves the project's base. Pinned here:
 *
 *  - such a reader is refused 403 `TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED` on the message route
 *    and on the other routes that start, resume or steer a round, and on decisions;
 *  - project writers, the project owner and admins pass the gate;
 *  - an ordinary session in the same project and a team worker are not coordinators: the same
 *    reader still drives them as before;
 *  - the reader's own draft and unread mark are not refused, nor stopping the coordinator
 *    (`interrupt`) or withdrawing input they queued themselves (HTTP and WebSocket); someone
 *    else's queued input and clearing the whole queue stay refused;
 *  - the UI summary tells the composer why it is read-only, and the WebSocket check agrees;
 *  - the GenUI routes that resume or wake the narrator (a form answer, a kit approval) and an
 *    agent message from the reader's own session (Send over a communication link) are refused
 *    the same way; the team's own sessions still message their coordinator.
 *
 * Requests that pass the gate are sent with an empty body, so they stop at validation (400) or
 * "not found" (404) and never start a model turn.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { AppError } from "../../lib/errors";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-team-coordinator-write-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const { narratorRoutes } = await import("../narrators");
const { genUiRoutes } = await import("../gen-ui");
const communication = await import("../../services/narrator-communication/index");
const { db } = await import("../../db");
const schema = await import("../../db/schema");
const { generateId } = await import("../../lib/id");
const { canDriveTeamCoordinator, assertAgentMayMessageTeamCoordinator } = await import(
	"../../services/teams/coordinator-drive-access"
);
const { enqueueBufferedMessage, getBufferedMessagesAsync } = await import(
	"../../services/narrator-buffer"
);
const { handleNarratorWS } = await import("../../websocket/narrator-ws");

afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

const OWNER = "tcw-owner";
const READER = "tcw-reader";
const WRITER = "tcw-writer";
const ADMIN = "tcw-admin";
const CODE = "TEAM_COORDINATOR_PROJECT_WRITE_REQUIRED";

let projectId: string;
let coordinatorId: string;
let ordinaryId: string;
let workerId: string;
let readerWorkerId: string;
let readerSessionId: string;
let writerSessionId: string;
let toolCallId: string;

function appAs(userId: string) {
	const role = userId === ADMIN ? "admin" : "user";
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role, iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error) =>
		error instanceof AppError
			? Response.json(
					{ error: error.message, code: error.code, messageCode: error.messageCode },
					{ status: error.statusCode },
				)
			: Response.json({ error: String(error) }, { status: 500 }),
	);
	// Mounted ahead of the narrator routes, as in app.ts: the GenUI routes keep their own gate.
	app.route("/narrators", genUiRoutes);
	app.route("/narrators", narratorRoutes);
	return app;
}

async function call(
	userId: string,
	method: string,
	path: string,
	// biome-ignore lint/suspicious/noExplicitAny: response bodies are checked field by field
): Promise<{ status: number; body: any }> {
	const response = await appAs(userId).request(`http://localhost/narrators${path}`, {
		method,
		...(method === "GET"
			? {}
			: { headers: { "content-type": "application/json" }, body: JSON.stringify({}) }),
	});
	const text = await response.text();
	let body: unknown = text;
	try {
		body = JSON.parse(text);
	} catch {}
	return { status: response.status, body };
}

beforeAll(async () => {
	const now = new Date().toISOString();
	for (const id of [OWNER, READER, WRITER, ADMIN])
		await db.insert(schema.users).values({
			id,
			username: `${id}-name`,
			passwordHash: "x",
			role: id === ADMIN ? "admin" : "user",
			createdAt: now,
		});
	projectId = generateId();
	await db.insert(schema.projects).values({
		id: projectId,
		name: "coordinator project",
		ownerUserId: OWNER,
		visibility: "private",
		createdAt: now,
		updatedAt: now,
	});
	const session = (
		id: string,
		extra: Partial<typeof schema.narrators.$inferInsert> = {},
	): typeof schema.narrators.$inferInsert => ({
		id,
		title: id,
		ownerUserId: OWNER,
		visibility: "project",
		writeAudience: "owner",
		contextProjectId: projectId,
		createdAt: now,
		updatedAt: now,
		...extra,
	});
	coordinatorId = generateId();
	ordinaryId = generateId();
	workerId = generateId();
	readerWorkerId = generateId();
	readerSessionId = generateId();
	writerSessionId = generateId();
	await db.insert(schema.narrators).values([
		session(coordinatorId, { traits: ["team"] }),
		session(ordinaryId),
		session(workerId, {
			type: "subagent",
			aclRootNarratorId: coordinatorId,
			parentNarratorId: coordinatorId,
		}),
		// A team subagent whose run identity only reads the project: still the team's own.
		session(readerWorkerId, {
			type: "subagent",
			aclRootNarratorId: coordinatorId,
			parentNarratorId: coordinatorId,
			ownerUserId: READER,
		}),
		// The reader's and the writer's own sessions, outside the team.
		session(readerSessionId, { ownerUserId: READER }),
		session(writerSessionId, { ownerUserId: WRITER }),
	]);
	await db.insert(schema.projectTeams).values({
		narratorId: coordinatorId,
		projectId,
		baseBranch: "main",
		createdBy: OWNER,
		createdAt: now,
		updatedAt: now,
	});
	const grant = (
		scopeType: "project" | "narrator",
		scopeId: string,
		principalId: string,
		capability: "read" | "write",
	): typeof schema.aclGrants.$inferInsert => ({
		id: generateId(),
		scopeType,
		scopeId,
		principalType: "user",
		principalId,
		capability,
		grantedBy: OWNER,
		createdAt: now,
	});
	await db
		.insert(schema.aclGrants)
		.values([
			grant("project", projectId, READER, "read"),
			grant("project", projectId, WRITER, "write"),
			grant("narrator", coordinatorId, READER, "write"),
			grant("narrator", coordinatorId, WRITER, "write"),
			grant("narrator", ordinaryId, READER, "write"),
		]);
	// A finished tool call of the coordinator: the decision routes resolve their owner from it.
	const messageId = generateId();
	await db.insert(schema.narratorMessages).values({
		id: messageId,
		narratorId: coordinatorId,
		role: "assistant",
		contentJson: [],
		createdAt: now,
	});
	toolCallId = generateId();
	await db.insert(schema.narratorToolCalls).values({
		id: toolCallId,
		narratorId: coordinatorId,
		messageId,
		toolUseId: "toolu_tcw",
		toolName: "Bash",
		status: "success",
		createdAt: now,
	});
});

describe("a read-only project member with a coordinator write grant", () => {
	test("is refused a message with 403 and its own code", async () => {
		const refused = await call(READER, "POST", `/${coordinatorId}/messages`);
		expect(refused.status).toBe(403);
		expect(refused.body.code).toBe(CODE);
		expect(refused.body.messageCode).toBe(CODE);
	});

	test("is refused every other way of making the coordinator act", async () => {
		for (const [method, path] of [
			["POST", "retry"],
			["POST", "continue"],
			["POST", "inbox/resume"],
			["POST", "edit-and-regenerate/m1"],
			["POST", "tool-calls/toolu_tcw/allow-retry"],
			["POST", "questions/q1/answer"],
			["PATCH", "buffer/m1"],
			["PATCH", "permission-mode"],
			["PATCH", "title"],
		] as const) {
			const refused = await call(READER, method, `/${coordinatorId}/${path}`);
			expect({ path, status: refused.status, code: refused.body.code }).toEqual({
				path,
				status: 403,
				code: CODE,
			});
		}
		const bare = await call(READER, "PATCH", `/${coordinatorId}`);
		expect([bare.status, bare.body.code]).toEqual([403, CODE]);
	});

	test("is refused a decision on the coordinator's requests", async () => {
		for (const decision of ["approve", "deny"]) {
			const refused = await call(READER, "POST", `/permissions/${toolCallId}/${decision}`);
			expect([refused.status, refused.body.code]).toEqual([403, CODE]);
		}
	});

	test("still keeps their own draft and unread mark", async () => {
		for (const [method, path] of [
			["PUT", "draft"],
			["PATCH", "mark-read"],
		] as const) {
			const response = await call(READER, method, `/${coordinatorId}/${path}`);
			expect({ path, code: response.body?.code }).not.toEqual({ path, code: CODE });
			expect(response.status).not.toBe(403);
		}
	});

	test("may stop the coordinator: interrupting only makes it do less", async () => {
		const stopped = await call(READER, "POST", `/${coordinatorId}/interrupt`);
		expect(stopped.status).toBe(200);
		expect(stopped.body.code).toBeUndefined();
	});

	test("may stop an automatic review or its countdown, never start or decide one", async () => {
		// Stopping leaves the request pending for a person: past the gate (nothing runs here: 404,
		// or 200 for the idempotent disarm).
		for (const action of [
			"disarm-question-reflection",
			"stop-question-reflection",
			"stop-reflection",
			"stop-plan-reflection",
			"stop-task-reflection",
		]) {
			const passed = await call(READER, "POST", `/permissions/${toolCallId}/${action}`);
			expect({ action, code: passed.body?.code }).toEqual({ action, code: undefined });
			expect([200, 404]).toContain(passed.status);
		}
		// Approving, deferring, having the AI answer or review: each one decides, so refused.
		for (const action of [
			"approve",
			"deny",
			"plan",
			"defer",
			"reflect-question",
			"reflect-plan",
			"stop-reflection/approve",
		]) {
			const refused = await call(READER, "POST", `/permissions/${toolCallId}/${action}`);
			expect({ action, status: refused.status, code: refused.body.code }).toEqual({
				action,
				status: 403,
				code: CODE,
			});
		}
	});

	test("may withdraw their own queued input over HTTP, never someone else's", async () => {
		const own = await enqueueBufferedMessage(coordinatorId, "mine", undefined, null, READER);
		const theirs = await enqueueBufferedMessage(coordinatorId, "theirs", undefined, null, OWNER);
		const anonymous = await enqueueBufferedMessage(coordinatorId, "nobody", undefined, null, null);
		const queued = async () => (await getBufferedMessagesAsync(coordinatorId)).map((m) => m.id);
		expect(await queued()).toEqual(expect.arrayContaining([own.id, theirs.id, anonymous.id]));
		for (const id of [theirs.id, anonymous.id]) {
			const refused = await call(READER, "DELETE", `/${coordinatorId}/buffer/${id}`);
			expect([refused.status, refused.body.code]).toEqual([403, CODE]);
		}
		const cleared = await call(READER, "DELETE", `/${coordinatorId}/buffer`);
		expect([cleared.status, cleared.body.code]).toEqual([403, CODE]);
		// The id is matched exactly: no prefix, sub-path, trailing slash, case change or malformed
		// escape turns someone else's (or nobody's) message into the caller's.
		for (const path of [
			`buffer/${own.id}/edit`,
			`buffer/${own.id}/`,
			`buffer/${own.id.toUpperCase()}x`,
			`buffer/${own.id}%2F..`,
			"buffer/%E0%A4%A",
		]) {
			const refused = await call(READER, "DELETE", `/${coordinatorId}/${path}`);
			expect({ path, status: refused.status, code: refused.body.code }).toEqual({
				path,
				status: 403,
				code: CODE,
			});
		}
		expect(await queued()).toEqual(expect.arrayContaining([own.id, theirs.id, anonymous.id]));
		const withdrawn = await call(READER, "DELETE", `/${coordinatorId}/buffer/${own.id}`);
		expect(withdrawn.status).toBe(200);
		const left = await queued();
		expect(left).not.toContain(own.id);
		expect(left).toEqual(expect.arrayContaining([theirs.id, anonymous.id]));
		// A project writer still withdraws anyone's (the existing narrator-writer rule).
		expect((await call(WRITER, "DELETE", `/${coordinatorId}/buffer/${theirs.id}`)).status).toBe(
			200,
		);
		expect((await call(WRITER, "DELETE", `/${coordinatorId}/buffer`)).status).toBe(200);
	});

	test("may withdraw their own queued input over the WebSocket; queueing stays refused", async () => {
		const ws = {
			data: {
				channel: "narrator",
				connectedAt: Date.now(),
				lastPongAt: Date.now(),
				userId: READER,
				userRole: "user",
				subscribedNarrators: new Set<string>(),
				catchingUpNarrators: new Map(),
				catchUpBuffers: new Map(),
			},
			getBufferedAmount: () => 0,
			close: () => {},
			send: (payload: string) => payload.length,
		} as unknown as Parameters<typeof handleNarratorWS.open>[0];
		handleNarratorWS.open(ws);
		try {
			const own = await enqueueBufferedMessage(coordinatorId, "mine", undefined, null, READER);
			const theirs = await enqueueBufferedMessage(coordinatorId, "theirs", undefined, null, OWNER);
			const queued = async () => (await getBufferedMessagesAsync(coordinatorId)).map((m) => m.id);
			const before = await queued();
			await handleNarratorWS.message(ws, {
				type: "buffer_message",
				narratorId: coordinatorId,
				text: "drive it",
			});
			await handleNarratorWS.message(ws, { type: "cancel_buffer", narratorId: coordinatorId });
			await handleNarratorWS.message(ws, {
				type: "remove_buffer",
				narratorId: coordinatorId,
				messageId: theirs.id,
			});
			expect(await queued()).toEqual(before);
			await handleNarratorWS.message(ws, {
				type: "remove_buffer",
				narratorId: coordinatorId,
				messageId: own.id,
			});
			const left = await queued();
			expect(left).not.toContain(own.id);
			expect(left).toContain(theirs.id);
		} finally {
			handleNarratorWS.close(ws);
		}
	});

	test("is refused the GenUI answers that resume or wake the coordinator", async () => {
		for (const path of ["gen-ui/form/toolu_tcw", "gen-ui/kit/approve"]) {
			const refused = await call(READER, "POST", `/${coordinatorId}/${path}`);
			expect({
				path,
				status: refused.status,
				code: refused.body.code,
				messageCode: refused.body.messageCode,
			}).toEqual({ path, status: 403, code: CODE, messageCode: CODE });
			// A project writer gets past the gate to the body check (an empty body: 400).
			const passed = await call(WRITER, "POST", `/${coordinatorId}/${path}`);
			expect({ path, status: passed.status }).toEqual({ path, status: 400 });
			// The reader's ordinary session is not a coordinator: the same body check.
			expect((await call(READER, "POST", `/${ordinaryId}/${path}`)).status).toBe(400);
		}
	});

	test("cannot have their own session's agent message the coordinator", async () => {
		const reader = { userId: READER, isAdmin: false };
		const writer = { userId: WRITER, isAdmin: false };
		for (const id of [coordinatorId, ordinaryId, readerSessionId, writerSessionId])
			communication.ensureCommunicationNodeTx(db, id, null);
		// Linking needs write on both ends, which the reader holds on the coordinator session.
		await communication.mutateCommunication(readerSessionId, reader, {
			kind: "connect",
			targetNarratorId: coordinatorId,
		});
		await communication.mutateCommunication(readerSessionId, reader, {
			kind: "connect",
			targetNarratorId: ordinaryId,
		});
		await communication.mutateCommunication(writerSessionId, writer, {
			kind: "connect",
			targetNarratorId: coordinatorId,
		});
		await expect(
			communication.assertCommunicationSendAuthorized(readerSessionId, coordinatorId),
		).rejects.toMatchObject({ statusCode: 403, code: CODE });
		await communication.assertCommunicationSendAuthorized(readerSessionId, ordinaryId);
		await communication.assertCommunicationSendAuthorized(writerSessionId, coordinatorId);
		// The team's own sessions report to their coordinator whoever they run as.
		await assertAgentMayMessageTeamCoordinator(readerWorkerId, coordinatorId);
		await expect(
			assertAgentMayMessageTeamCoordinator(readerSessionId, coordinatorId),
		).rejects.toMatchObject({ statusCode: 403, code: CODE });
	});

	test("can still read the coordinator", async () => {
		expect((await call(READER, "GET", `/${coordinatorId}`)).status).toBe(200);
	});

	test("still drives an ordinary session and a team worker as before", async () => {
		for (const id of [ordinaryId, workerId]) {
			const passed = await call(READER, "POST", `/${id}/messages`);
			expect(passed.status).toBe(400);
			expect(passed.body.code).not.toBe(CODE);
		}
	});
});

describe("people who may write the project", () => {
	test("a project writer, the owner and an admin pass the gate", async () => {
		for (const user of [WRITER, OWNER, ADMIN]) {
			const passed = await call(user, "POST", `/${coordinatorId}/messages`);
			expect({ user, status: passed.status }).toEqual({ user, status: 400 });
		}
	});

	test("a project writer reaches the decision itself (nothing pending: 404)", async () => {
		const passed = await call(WRITER, "POST", `/permissions/${toolCallId}/approve`);
		expect(passed.status).toBe(404);
		expect(passed.body.code).not.toBe(CODE);
	});
});

describe("what the UI and the WebSocket are told", () => {
	test("the UI summary marks the coordinator read-only for the project reader only", async () => {
		const summary = async (user: string, id: string) =>
			(await call(user, "GET", `/${id}/ui-summary`)).body;
		expect(await summary(READER, coordinatorId)).toMatchObject({
			canWrite: true,
			teamProjectReadOnly: true,
		});
		for (const user of [WRITER, OWNER, ADMIN])
			expect((await summary(user, coordinatorId)).teamProjectReadOnly).toBe(false);
		expect((await summary(READER, ordinaryId)).teamProjectReadOnly).toBe(false);
	});

	test("the WebSocket write check uses the same rule", async () => {
		const principal = (userId: string) => ({ userId, isAdmin: userId === ADMIN });
		expect(await canDriveTeamCoordinator(coordinatorId, principal(READER))).toBe(false);
		for (const user of [WRITER, OWNER, ADMIN])
			expect(await canDriveTeamCoordinator(coordinatorId, principal(user))).toBe(true);
		for (const id of [ordinaryId, workerId])
			expect(await canDriveTeamCoordinator(id, principal(READER))).toBe(true);
	});
});

describe("archiving the coordinator", () => {
	test("a read-only project member may archive and unarchive it, as on the team routes", async () => {
		// The archive dialog interrupts, then archives: both halves pass, or the coordinator would
		// be left stopped but not archived. Neither starts a round.
		const archived = await call(READER, "PATCH", `/${coordinatorId}/archive`);
		expect([archived.status, archived.body.code]).toEqual([200, undefined]);
		const back = await call(READER, "PATCH", `/${coordinatorId}/unarchive`);
		expect([back.status, back.body.code]).toEqual([200, undefined]);
		// Only these whole sub-paths: a deeper one is still gated.
		const deeper = await call(READER, "PATCH", `/${coordinatorId}/archive/x`);
		expect(deeper.status).not.toBe(200);
		// The message route is still refused afterwards.
		expect((await call(READER, "POST", `/${coordinatorId}/messages`)).body.code).toBe(CODE);
	});
});
