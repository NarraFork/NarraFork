import { beforeAll, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { db } from "../../db";
import { narrators, projects, users } from "../../db/schema";
import { AppError } from "../../lib/errors";
import { generateId } from "../../lib/id";
import { narratorRoutes } from "../narrators";

// The panel's own list of ask-in-passing sessions. The children themselves are
// covered elsewhere (grouping, archive cascade); what matters here is the HOST
// resolution, the readability rules and the per-list cap.

const owner = generateId();
const other = generateId();
const projectId = generateId();
const now = "2026-10-01T00:00:00.000Z";

beforeAll(async () => {
	await db.insert(users).values(
		[owner, other].map((id) => ({
			id,
			username: `aip-panel-${id}`,
			passwordHash: "fixture",
			role: "user" as const,
			createdAt: now,
		})),
	);
	await db.insert(projects).values({
		id: projectId,
		name: "Ask-in-passing panel test project",
		ownerUserId: owner,
		visibility: "public",
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(narrators).values([
		// A conversation with two live asides, one aside asked from another aside,
		// and one already archived.
		session("main", { visibility: "private" }),
		session("main-first", {
			isAskInPassing: true,
			parentNarratorId: "main",
			updatedAt: "2026-10-02T00:00:00.000Z",
			title: "Why does the queue retry?",
			substatus: '["unread"]',
			traits: ["ask-in-passing", `draft:${"x".repeat(8)}`],
			permissionMode: "readOnly",
		}),
		session("main-second", {
			isAskInPassing: true,
			parentNarratorId: "main",
			status: "working",
			updatedAt: "2026-10-03T00:00:00.000Z",
		}),
		session("main-nested", {
			isAskInPassing: true,
			parentNarratorId: "main-first",
			askInPassingGroupId: "main",
			updatedAt: "2026-10-04T00:00:00.000Z",
		}),
		session("main-archived", {
			isAskInPassing: true,
			parentNarratorId: "main",
			status: "archived",
		}),
		// A private conversation with a readable child: the child alone does not
		// grant its group.
		session("private-main", { visibility: "private" }),
		session("private-child", {
			isAskInPassing: true,
			parentNarratorId: "private-main",
			visibility: "public",
		}),
		session("private-sibling", {
			isAskInPassing: true,
			parentNarratorId: "private-main",
			visibility: "public",
			title: "A question only the owner may see",
		}),
		// Shared with everyone, writable only by its owner: `other` may list it but the
		// archive endpoint would still refuse.
		session("shared-main", { visibility: "public" }),
		session("shared-child", {
			isAskInPassing: true,
			parentNarratorId: "shared-main",
			visibility: "public",
			writeAudience: "owner",
		}),
		// Unrelated sessions that must never show up in any of the above.
		session("unrelated", { visibility: "public" }),
		session("unrelated-child", {
			isAskInPassing: true,
			parentNarratorId: "unrelated",
			visibility: "public",
		}),
	]);
});

function session(
	id: string,
	overrides: Partial<typeof narrators.$inferInsert> = {},
): typeof narrators.$inferInsert {
	return {
		id,
		ownerUserId: owner,
		contextProjectId: projectId,
		traits: [],
		createdAt: now,
		updatedAt: now,
		...overrides,
	};
}

function appAs(userId: string) {
	return new Hono()
		.use("*", async (c, next) => {
			c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
			await next();
		})
		.onError((error) => {
			if (error instanceof AppError) {
				return new Response(JSON.stringify({ error: error.message, code: error.code }), {
					status: error.statusCode,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(error.message, { status: 500 });
		})
		.route("/narrators", narratorRoutes);
}

interface SessionsBody {
	active: Array<{
		id: string;
		title: string | null;
		status: string;
		substatus: string[];
		parentNarratorId: string | null;
		traits: string[];
		permissionMode: string | null;
		canWrite: boolean;
	}>;
	archived: Array<{ id: string }>;
	activeTruncated: boolean;
	archivedTruncated: boolean;
}

async function sessionsOf(narratorId: string, viewer = owner): Promise<SessionsBody> {
	const response = await appAs(viewer).request(`/narrators/${narratorId}/ask-in-passing`);
	if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`);
	return (await response.json()) as SessionsBody;
}

describe("顺便提问面板的会话列表", () => {
	test("newest first, split into live and archived, with public traits only", async () => {
		const body = await sessionsOf("main");
		expect(body.active.map((row) => row.id)).toEqual(["main-nested", "main-second", "main-first"]);
		expect(body.archived.map((row) => row.id)).toEqual(["main-archived"]);
		expect(body.activeTruncated).toBe(false);
		expect(body.archivedTruncated).toBe(false);

		const first = body.active.find((row) => row.id === "main-first");
		expect(first).toMatchObject({
			title: "Why does the queue retry?",
			status: "idle",
			substatus: ["unread"],
			parentNarratorId: "main",
			permissionMode: "readOnly",
		});
		// Internal bookkeeping must not travel just because the panel asked.
		expect(first?.traits).toEqual(["ask-in-passing"]);
	});

	test("asking from an aside lists the group it belongs to, without itself", async () => {
		const body = await sessionsOf("main-first");
		expect(body.active.map((row) => row.id)).toEqual(["main-nested", "main-second"]);
		expect(body.archived.map((row) => row.id)).toEqual(["main-archived"]);
	});

	test("a readable child of an unreadable host answers with nothing", async () => {
		// `other` may open the child itself, but not the conversation it was asked in.
		const body = await sessionsOf("private-child", other);
		expect(body).toEqual({
			active: [],
			archived: [],
			activeTruncated: false,
			archivedTruncated: false,
		});
		expect((await sessionsOf("private-main")).active.map((row) => row.id)).toEqual([
			"private-sibling",
			"private-child",
		]);
	});

	test("a session that is not a group host only sees its own group", async () => {
		expect(await sessionsOf("unrelated-child")).toEqual({
			active: [],
			archived: [],
			activeTruncated: false,
			archivedTruncated: false,
		});
		expect((await sessionsOf("unrelated")).active.map((row) => row.id)).toEqual([
			"unrelated-child",
		]);
	});

	test("each row says whether this caller may archive it", async () => {
		// The owner can act on their own questions…
		expect((await sessionsOf("main")).active.map((row) => [row.id, row.canWrite])).toEqual([
			["main-nested", true],
			["main-second", true],
			["main-first", true],
		]);
		// …a reader of a shared question cannot, and must not be offered the action.
		const shared = await sessionsOf("shared-main", other);
		expect(shared.active.map((row) => [row.id, row.canWrite])).toEqual([["shared-child", false]]);
		// The owner sees the same row as writable.
		expect((await sessionsOf("shared-main")).active.map((row) => row.canWrite)).toEqual([true]);
	});

	test("a read-only collaborator still gets the whole section", async () => {
		// Write capability is probed in bounded batches for rows the caller does not
		// own; a full section of them must come back as data, not as a failed list.
		await db.insert(narrators).values([
			session("wide-main", { visibility: "public" }),
			...Array.from({ length: 20 }, (_, i) =>
				session(`wide-child-${i}`, {
					isAskInPassing: true,
					parentNarratorId: "wide-main",
					visibility: "public",
					writeAudience: "owner",
					updatedAt: `2026-10-07T00:00:${String(i).padStart(2, "0")}.000Z`,
				}),
			),
		]);
		const body = await sessionsOf("wide-main", other);
		expect(body.active).toHaveLength(20);
		expect(body.active.every((row) => row.canWrite === false)).toBe(true);
		expect(body.activeTruncated).toBe(false);
	});

	test("each list stops at 20 rows and reports the overflow", async () => {
		await db.insert(narrators).values([
			session("busy"),
			...Array.from({ length: 21 }, (_, i) =>
				session(`busy-live-${i}`, {
					isAskInPassing: true,
					parentNarratorId: "busy",
					updatedAt: `2026-10-05T00:00:${String(i).padStart(2, "0")}.000Z`,
				}),
			),
			...Array.from({ length: 21 }, (_, i) =>
				session(`busy-archived-${i}`, {
					isAskInPassing: true,
					parentNarratorId: "busy",
					status: "archived",
					updatedAt: `2026-10-06T00:00:${String(i).padStart(2, "0")}.000Z`,
				}),
			),
		]);
		const body = await sessionsOf("busy");
		expect(body.active).toHaveLength(20);
		expect(body.archived).toHaveLength(20);
		expect(body.activeTruncated).toBe(true);
		expect(body.archivedTruncated).toBe(true);
		// The newest row survives the cut; the oldest is what falls off.
		expect(body.active[0].id).toBe("busy-live-20");
		expect(body.active.map((row) => row.id)).not.toContain("busy-live-0");
		expect(body.archived[0].id).toBe("busy-archived-20");
	});

	test("an archived child moves out of the live list once it is archived", async () => {
		const response = await appAs(owner).request("/narrators/main-second/archive", {
			method: "PATCH",
		});
		expect(response.status).toBe(200);
		const archived = await sessionsOf("main");
		expect(archived.active.map((row) => row.id)).toEqual(["main-nested", "main-first"]);
		expect(archived.archived.map((row) => row.id)).toContain("main-second");

		const restored = await appAs(owner).request("/narrators/main-second/unarchive", {
			method: "PATCH",
		});
		expect(restored.status).toBe(200);
		// Restoring is a write, so the row comes back at the top: the list orders by
		// `updatedAt`, and the least surprising answer to "I just restored this" is
		// to show it where it now is.
		expect((await sessionsOf("main")).active.map((row) => row.id)).toEqual([
			"main-second",
			"main-nested",
			"main-first",
		]);
	});
});
