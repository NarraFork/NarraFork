import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@server/db";
import {
	aclGrants,
	artifactChunks,
	artifacts,
	artifactShares,
	narratorMessageRefs,
	narratorMessages,
	narrators,
	narratorToolCalls,
	narratorToolOutputs,
	projects,
	users,
} from "@server/db/schema";
import { createToken, revokeSessionToken, verifyToken } from "@server/lib/auth";
import {
	addFileArtifact,
	createArtifactHandoff,
	listArtifacts,
	readArtifactHandoff,
	recordCanvasArtifact,
	refreshCanvasArtifact,
	updateAgentArtifact,
} from "@server/services/artifacts";
import { artifactReads } from "@server/services/artifacts-admission";
import {
	assertArtifactHandoff,
	hasActiveArtifactHandoff,
} from "@server/services/artifacts-handoff";
import {
	artifactShareRateLimiter,
	createArtifactShare,
	readArtifact,
	readArtifactThumbnail,
	revokeArtifactShare,
} from "@server/services/artifacts-sharing";
import * as artifactStore from "@server/services/artifacts-store";
import { reclaimArtifactOrphans } from "@server/services/artifacts-store";
import { workspaceKey } from "@server/services/gen-ui/files";
import { publicShareRateLimiter } from "@server/services/public-narrator-share-rate-limit";
import { workspaceContextService } from "@server/services/workspace-context-service";
import {
	type Artifact,
	ARTIFACT_THUMBNAIL_BYTES,
	type CreatedArtifactShare,
} from "@shared/artifacts";
import { GEN_UI_DIRECTORY, type GenUiFileReference } from "@shared/gen-ui-files";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { artifactRoutes, publicArtifactRoutes } from "./artifacts";

const owner = { userId: "art-owner", isAdmin: false };
const guest = { userId: "art-guest", isAdmin: false };
const author = { userId: owner.userId, narratorId: "art-child" };
const now = new Date().toISOString();
const app = new Hono();
app.route("/public", publicArtifactRoutes);
app.use("*", async (c, next) => {
	c.set("user", {
		sub: c.req.header("user") ?? owner.userId,
		role: "user",
		iat: 0,
		exp: Number.MAX_SAFE_INTEGER,
	});
	await next();
});
app.route("/artifacts", artifactRoutes);
let cwd: string;
beforeAll(async () => {
	cwd = await mkdtemp(join(tmpdir(), "nf-deliveries-"));
	for (const id of [owner.userId, guest.userId])
		db.insert(users)
			.values({ id, username: id, role: "user", passwordHash: "x", createdAt: now })
			.run();
	db.insert(projects)
		.values({
			id: "art-project",
			name: "Example",
			visibility: "public",
			createdAt: now,
			updatedAt: now,
		})
		.run();
	for (const id of ["art-parent", "art-child", "art-target", "art-delete", "art-guest-session"]) {
		const child = id === author.narratorId;
		db.insert(narrators)
			.values({
				id,
				title: "private session title",
				type: child ? "subagent" : "primary",
				aclRootNarratorId: child ? "art-parent" : null,
				visibility: "public",
				writeAudience: "owner",
				contextProjectId: "art-project",
				ownerUserId: id === "art-guest-session" ? guest.userId : owner.userId,
				permissionMode: "bypassPermissions",
				cwd,
				createdAt: now,
				updatedAt: now,
			})
			.run();
	}
});
afterAll(() => rm(cwd, { recursive: true, force: true }));
function request(path: string, method = "GET", body?: unknown, user = owner.userId) {
	return app.request("/artifacts" + path, {
		method,
		headers: { user, "Content-Type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	});
}
function link(share: CreatedArtifactShare, action = "content", method = "GET") {
	return app.request(`/public/${share.id}/${action}`, {
		method,
		headers: { Authorization: `Share ${share.token}` },
	});
}
function markup(id: string, source: string, narratorId = author.narratorId) {
	return recordCanvasArtifact({
		...author,
		narratorId,
		title: `Delivery ${id}`,
		toolCallId: id,
		toolUseId: `use-${id}`,
		source,
	});
}
const v1 = "<Text>Version 1</Text>";
const v2 = "<Text>Version 2</Text>";
test("idempotent enrollment, metadata, cursor and creator/project/source filters respect the family boundary", async () => {
	const one = await markup("first", v1);
	expect((await markup("first", v2)).id).toBe(one.id);
	const two = await markup("second", v1);
	expect(two.id).not.toBe(one.id);
	expect(one).toMatchObject({
		projectId: "art-project",
		narratorId: author.narratorId,
		usage: "temporary",
		canManage: true,
	});
	expect((await listArtifacts(guest, {})).items).toHaveLength(0);
	const selection = {
		projectId: "art-project",
		narratorId: author.narratorId,
		q: "DELIVERY",
		creatorId: owner.userId,
		limit: 1,
	};
	const first = await listArtifacts(owner, selection);
	expect(first.items).toHaveLength(1);
	const second = await listArtifacts(owner, { ...selection, cursor: first.nextCursor! });
	expect(second.nextCursor).toBeNull();
	expect(new Set([first.items[0]?.id, second.items[0]?.id])).toEqual(new Set([one.id, two.id]));
	const edit = { userId: owner.userId, artifactId: one.id, usage: "long_term" as const };
	await expect(updateAgentArtifact({ ...edit, narratorId: "art-target" })).rejects.toThrow(
		"unavailable",
	);
	expect((await updateAgentArtifact({ ...edit, narratorId: "art-parent" })).usage).toBe(
		"long_term",
	);
	expect(
		(await listArtifacts(owner, { ...selection, usage: "long_term" })).items.map((item) => item.id),
	).toEqual([one.id]);
	expect((await request(`/${one.id}`, "PATCH", { usage: "temporary" })).status).toBe(200);
	expect(
		(
			await request(
				`/${one.id}`,
				"PATCH",
				{ usage: "temporary", userId: owner.userId },
				guest.userId,
			)
		).status,
	).toBe(400);
	expect((await request("?cursor=not-a-cursor")).status).toBe(400);
});

test("share-only grantees get no source fields, paths, conversation authority or re-share rights", async () => {
	const art = await markup("restricted", v1);
	const base = `/${art.id}`;
	const liveGrant = await request(`${base}/shares`, "POST", {
		version: "fixed",
		recipientId: guest.userId,
	});
	expect(liveGrant.status).toBe(201);
	const grant = (await liveGrant.json()) as CreatedArtifactShare;
	expect(grant.token).toBeUndefined();
	expect(
		(await request(`${base}/shares`, "POST", { version: "latest", recipientId: guest.userId }))
			.status,
	).toBe(409);
	await markup("restricted", v2);
	await request(base, "PATCH", { title: "secret rename" });
	const page = await listArtifacts(guest, { sharing: "received" });
	expect(page.items).toHaveLength(1);
	expect(page.items[0]).toMatchObject({
		title: art.title,
		id: art.id,
		received: "fixed",
		revision: art.revision,
		canManage: false,
		narratorId: null,
		projectId: null,
		canvas: null,
	});
	for (const filter of [
		{ projectId: "art-project" },
		{ narratorId: author.narratorId },
		{ q: "secret rename" },
	])
		expect((await listArtifacts(guest, filter)).items).toHaveLength(0);
	expect(
		await (await request(`${base}/content`, "GET", undefined, guest.userId)).json(),
	).toMatchObject({ kind: "markup", source: v1, title: art.title });
	for (const [action, method, body] of [
		["/continue", "POST", { narratorId: "art-guest-session" }],
		["/shares", "GET", undefined],
		["/shares", "POST", { version: "latest" }],
		["", "PATCH", { usage: "temporary" }],
	] as const)
		expect((await request(base + action, method, body, guest.userId)).status).toBe(404);
	expect((await request(`${base}/shares/${grant.id}`, "DELETE")).status).toBe(200);
	expect((await request(`${base}/content`, "GET", undefined, guest.userId)).status).toBe(404);
});

test("public requests use isolated IP protection and charge only verified artifact links", async () => {
	const art = await markup("rate-limit", v1);
	const share = await createArtifactShare(owner, art.id, { version: "latest" });
	const second = await createArtifactShare(owner, art.id, { version: "fixed" });
	const ip = "192.0.2.25";
	const fetch = (id: string, token: string, clientIp = ip) =>
		app.request(
			`/public/${id}/content`,
			{ headers: { Authorization: `Share ${token}` } },
			{ clientIp },
		);
	const transcripts = publicShareRateLimiter.size;
	const initial = artifactShareRateLimiter.size;
	for (const id of ["bad", "X".repeat(21), "Y".repeat(21), share.id])
		expect((await fetch(id, second.token!)).status).toBe(404);
	expect((await fetch(share.id, "malformed")).status).toBe(404);
	expect(artifactShareRateLimiter.size).toBe(initial + 1); // IP only, no guessed link keys.
	expect((await fetch(share.id, share.token!)).status).toBe(200);
	expect(artifactShareRateLimiter.size).toBe(initial + 2);
	// Fill each bucket at a fixed future instant to avoid wall-time refill races.
	const at = Date.now() + 60_000;
	for (let i = 0; i < 240; i++) artifactShareRateLimiter.consume("read", share.id, at);
	expect((await fetch(share.id, second.token!)).status).toBe(404);
	expect((await fetch(share.id, share.token!, "192.0.2.26")).status).toBe(429);
	expect((await fetch(second.id, second.token!)).status).toBe(200);
	for (let i = 0; i < 120; i++) artifactShareRateLimiter.consume("ip", ip, at);
	expect((await fetch("bad", "malformed")).status).toBe(429);
	expect(publicShareRateLimiter.size).toBe(transcripts);
});

test("pinned and latest links survive source deletion, authenticate independently and revoke immediately", async () => {
	const id = "ephemeral";
	const art = await markup(id, v1, "art-delete");
	const fixed = await createArtifactShare(owner, art.id, { version: "fixed" });
	const latest = await createArtifactShare(owner, art.id, { version: "latest" });
	const stored = db.select().from(artifactShares).where(eq(artifactShares.id, fixed.id)).get();
	expect(stored?.tokenHash).toHaveLength(64);
	expect(JSON.stringify(stored)).not.toContain(fixed.token!);
	await markup(id, v2, "art-delete");
	const url = `/public/${latest.id}/content`;
	for (const headers of [
		{ Authorization: "" },
		{ Authorization: `Bearer ${latest.token}` },
		{ Authorization: `Share ${fixed.token}` },
	])
		expect((await app.request(url, { headers })).status).toBe(404);
	expect((await link(latest, "continue", "POST")).status).toBe(404);
	expect((await link(latest, "content?path=other")).status).toBe(404);
	db.update(narrators).set({ deletedAt: now }).where(eq(narrators.id, "art-delete")).run();
	expect((await listArtifacts(owner, { q: id, sharing: "sent" })).items[0]).toMatchObject({
		id: art.id,
		narratorId: null,
		canvas: null,
	});
	db.delete(narrators).where(eq(narrators.id, "art-delete")).run();
	for (const [share, source] of [
		[fixed, v1],
		[latest, v2],
	] as const) {
		const response = await link(share);
		expect(response.status).toBe(200);
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual({
			title: art.title,
			description: "",
			kind: "markup",
			source,
		});
	}
	await request(`/${art.id}/shares/${fixed.id}`, "DELETE");
	expect((await link(fixed)).status).toBe(404);
	expect((await link(latest)).status).toBe(200);
	const { prompt } = createArtifactHandoff(owner, art.id, "art-target");
	const handoffId = /"handoffId":"([\w-]+)"/.exec(prompt)![1]!;
	const input = { artifactId: art.id, userId: owner.userId, narratorId: "art-target", handoffId };
	expect(JSON.parse(await readArtifactHandoff(input)).data).toBe(v2);
	for (const changes of [
		{ userId: guest.userId },
		{ narratorId: author.narratorId },
		{ path: "../unrelated" },
	])
		await expect(readArtifactHandoff({ ...input, ...changes })).rejects.toThrow();
});

test("explicit regular workspace deliveries only; bytes are retained, bounded, and cannot point outside", async () => {
	const path = "report.csv";
	const data = "Header\n" + "example\n".repeat(140000);
	await writeFile(join(cwd, path), data);
	expect((await listArtifacts(owner, { format: "spreadsheet" })).items).toHaveLength(0);
	const input = { ...author, path };
	const art = await addFileArtifact(input);
	const fixed = await createArtifactShare(owner, art.id, { version: "fixed" });
	const { prompt } = createArtifactHandoff(owner, art.id, "art-target");
	const handoffId = /"handoffId":"([\w-]+)"/.exec(prompt)![1]!;
	const read = {
		userId: owner.userId,
		narratorId: "art-target",
		artifactId: art.id,
		handoffId,
		path,
		offset: 190000,
	};
	for (const offset of [read.offset, 850000]) {
		expect(JSON.parse(await readArtifactHandoff({ ...read, offset })).data).toBe(
			data.slice(offset, offset + 12000),
		);
	}
	await writeFile(join(cwd, path), "replacement");
	const result = await request("", "POST", { narratorId: author.narratorId, path });
	expect(((await result.json()) as Artifact).id).toBe(art.id);
	await expect(readArtifactHandoff(read)).rejects.toThrow("expired or changed");
	await rm(join(cwd, path));
	const response = await link(fixed, "download");
	expect(response.headers.get("Content-Disposition")).toContain("attachment");
	expect(await response.text()).toBe(data);
	expect(await (await request(`/${art.id}/download`)).text()).toBe("replacement");
	await writeFile(join(cwd, ".env"), "test");
	if (process.platform !== "win32") await symlink(".env", join(cwd, "public.csv"));
	for (const path of ["../escape", ".env", "public.csv", ".narrafork/gen_ui/kit/kit.json"])
		await expect(addFileArtifact({ ...input, path })).rejects.toThrow();
	await expect(addFileArtifact({ ...input, userId: guest.userId, path: ".env" })).rejects.toThrow(
		"unavailable",
	);
});

const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
	"base64",
);
async function image(path: string, bytes: Buffer | string, userId = owner.userId) {
	await writeFile(join(cwd, path), bytes);
	return addFileArtifact({ ...author, userId, path });
}
function thumbnail(art: Artifact, userId = owner.userId) {
	return request(`/${art.id}/thumbnail?revision=${art.revision}`, "GET", undefined, userId);
}

test("private thumbnails check revision and format before reading, then bound the requested byte range", async () => {
	const atLimit = Buffer.alloc(ARTIFACT_THUMBNAIL_BYTES);
	png.copy(atLimit);
	const valid = await image("limit.png", atLimit);
	const large = await image("large.png", Buffer.concat([atLimit, Buffer.from([0])]));
	const svg = await image("unsafe.svg", "<svg/>");
	const fake = await image("mislabeled.png", "<svg/>");
	const canvas = await markup("not-an-image", v1);
	const share = await createArtifactShare(owner, valid.id, { version: "fixed" });
	const delivery = spyOn(artifactStore, "readDelivery");
	const snapshot = spyOn(artifactStore, "readSnapshot");
	const downloads = () => snapshot.mock.calls.filter(([, kind]) => kind === "download");
	try {
		expect((await thumbnail(valid, "")).status).toBe(401);
		expect((await thumbnail(valid, guest.userId)).status).toBe(404);
		expect((await link(share, `thumbnail?revision=${valid.revision}`)).status).toBe(404);
		for (const query of ["", "?revision=bad&revision=again", "?revision=bad&other=1"])
			expect((await request(`/${valid.id}/thumbnail${query}`)).status).toBe(400);
		expect((await thumbnail({ ...valid, revision: large.revision })).status).toBe(404);
		expect((await thumbnail(canvas)).status).toBe(404);
		expect(delivery).not.toHaveBeenCalled();
		expect((await thumbnail(large)).status).toBe(413);
		expect((await thumbnail(svg)).status).toBe(404);
		expect(downloads()).toHaveLength(0);
		const result = await thumbnail(valid);
		expect(result.status).toBe(200);
		expect(result.headers.get("Content-Type")).toBe("image/png");
		expect(result.headers.get("Content-Length")).toBe(String(512 * 1024));
		expect(result.headers.get("Cache-Control")).toBe("no-store");
		expect(result.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(result.headers.get("Content-Security-Policy")).toContain("sandbox");
		expect(Buffer.from(await result.arrayBuffer()).equals(atLimit)).toBe(true);
		expect(downloads()).toHaveLength(1);
		expect(downloads()[0]![3]).toEqual({ offset: 0, length: 512 * 1024 });
		expect(downloads()[0]![0].budgetKey).toBe(`user:${owner.userId}`);
		expect((await thumbnail(fake)).status).toBe(404);
		for (const [selected, , , , metadataOnly] of delivery.mock.calls) {
			expect(metadataOnly).toBe(true);
			expect(selected.budgetKey).toBe(`user:${owner.userId}`);
		}
	} finally {
		snapshot.mockRestore();
		delivery.mockRestore();
	}
});

test("handoff reads wait behind the requesting user without blocking a recipient or a verified link", async () => {
	const art = await image("budgets.png", png);
	const share = await createArtifactShare(owner, art.id, { version: "latest" });
	const grant = await createArtifactShare(owner, art.id, {
		version: "latest",
		recipientId: guest.userId,
	});
	const narratorId = "art-target";
	const { handoffId } = createArtifactHandoff(owner, art.id, narratorId);
	const signal = AbortSignal.timeout(5000);
	const held = Promise.withResolvers<void>();
	const ownerKey = `user:${owner.userId}`;
	const blockers = [1, 2].map(() => artifactReads.run(ownerKey, signal, () => held.promise));
	const admission = spyOn(artifactReads, "run");
	const keys = () => admission.mock.calls.map(([key]) => key);
	const handoff = readArtifactHandoff({
		userId: owner.userId,
		narratorId,
		artifactId: art.id,
		handoffId,
		signal,
	});
	try {
		expect((await thumbnail(art, guest.userId)).status).toBe(200);
		expect((await link(share, "download")).status).toBe(200);
		// Only the owner's metadata read is queued; the other two readers reached the bytes.
		const guestKey = `user:${guest.userId}`;
		const linkKey = `share:${share.id}`;
		expect(keys()).toEqual([ownerKey, guestKey, guestKey, linkKey, linkKey]);
		held.resolve();
		expect(JSON.parse(await handoff).data).toBe(png.toString("base64"));
		expect(keys().at(-1)).toBe(ownerKey);
	} finally {
		held.resolve();
		await Promise.allSettled([...blockers, handoff]);
		admission.mockRestore();
		revokeArtifactShare(owner, art.id, grant.id);
	}
});

test("an explicit writer retains read/write access despite a fixed grant, and revocation restores only that pin", async () => {
	const path = "collaboration.png";
	const fixed = await image(path, png);
	const grantId = "artifact-write";
	db.insert(aclGrants)
		.values({
			id: grantId,
			scopeType: "narrator",
			scopeId: "art-parent",
			principalType: "user",
			principalId: guest.userId,
			capability: "write",
			createdAt: now,
		})
		.run();
	const share = await createArtifactShare(owner, fixed.id, {
		version: "fixed",
		recipientId: guest.userId,
	});
	const next = await image(path, Buffer.concat([png, Buffer.from([1])]));
	const reader = { actor: guest, artifactId: fixed.id };
	const signal = AbortSignal.timeout(5000);
	try {
		expect((await listArtifacts(guest, { q: path })).items[0]).toMatchObject({
			id: next.id,
			revision: next.revision,
			narratorId: author.narratorId,
			canManage: false,
			received: null,
		});
		expect((await thumbnail(next, guest.userId)).status).toBe(200);
		const edited = await image(path, Buffer.concat([png, Buffer.from([2])]), guest.userId);
		expect(edited.id).toBe(fixed.id);
		expect(edited.revision).not.toBe(next.revision);
		const edit = {
			userId: guest.userId,
			narratorId: author.narratorId,
			artifactId: fixed.id,
			title: "New title",
		};
		expect((await updateAgentArtifact(edit)).title).toBe(edit.title);
		expect((await request(`/${fixed.id}/shares`, "GET", undefined, guest.userId)).status).toBe(404);
		const pending = readArtifactThumbnail(reader, edited.revision, signal).catch((e: unknown) => e);
		db.delete(aclGrants).where(eq(aclGrants.id, grantId)).run();
		expect(await pending).toMatchObject({ code: "ARTIFACT_UNAVAILABLE" });
		await expect(updateAgentArtifact(edit)).rejects.toThrow("unavailable");
		expect((await thumbnail(edited, guest.userId)).status).toBe(404);
		expect((await thumbnail(fixed)).status).toBe(404);
		const pinned = await thumbnail(fixed, guest.userId);
		expect(pinned.status).toBe(200);
		expect(Buffer.from(await pinned.arrayBuffer())).toEqual(png);
		expect((await listArtifacts(guest, { q: path })).items[0]).toMatchObject({
			revision: fixed.revision,
			narratorId: null,
			received: "fixed",
		});
	} finally {
		db.delete(aclGrants).where(eq(aclGrants.id, grantId)).run();
		revokeArtifactShare(owner, fixed.id, share.id);
	}
	expect((await thumbnail(fixed, guest.userId)).status).toBe(404);
});

test("thumbnail release rechecks live session and recipient grant even when the snapshot still exists", async () => {
	const art = await image("revoked.png", png);
	const grant = await createArtifactShare(owner, art.id, {
		version: "latest",
		recipientId: guest.userId,
	});
	const signal = AbortSignal.timeout(5000);
	const read = (actor: typeof guest & { sid?: string }) =>
		readArtifactThumbnail({ actor, artifactId: art.id }, art.revision, signal).catch(
			(e: unknown) => e,
		);
	const pending = read(guest);
	revokeArtifactShare(owner, art.id, grant.id);
	expect(await pending).toMatchObject({ code: "ARTIFACT_UNAVAILABLE" });
	const session = await verifyToken(await createToken(owner.userId));
	await revokeSessionToken(session);
	expect(await read({ ...owner, sid: session.sid })).toMatchObject({ code: "ARTIFACT_AUTH" });
	expect((await thumbnail(art)).status).toBe(200);
});

test("compiled canvas deduplicates on directory; preview refresh stores exact editable inputs separately from shared output", async () => {
	const { narratorId, userId } = author;
	const workspace = await workspaceContextService.get(narratorId);
	const directory = join(cwd, GEN_UI_DIRECTORY, "app");
	await mkdir(directory, { recursive: true });
	const entry = join(directory, "App.tsx");
	const source = (label: string) => `export default function App(){return <div>${label}</div>}`;
	await writeFile(entry, source("old"));
	const reference: GenUiFileReference = {
		version: 1,
		entry: "App.tsx",
		title: "Prototype",
		toolCallId: "app1",
		toolUseId: "use1",
		cwd,
		directory,
		workspaceKey: workspaceKey(workspace),
		deviceId: "local",
	};
	const art = await recordCanvasArtifact({ ...author, ...reference, reference });
	const next = { ...reference, toolCallId: "app2", toolUseId: "use2" };
	expect((await recordCanvasArtifact({ ...author, ...next, reference: next })).id).toBe(art.id);
	await writeFile(entry, source("new"));
	const preview = await refreshCanvasArtifact({ ...author, reference: next });
	const share = await createArtifactShare(owner, art.id, { version: "latest" });
	const { content } = await readArtifact(
		{ shareId: share.id, authorization: `Share ${share.token}` },
		false,
		new AbortController().signal,
	);
	expect(content).toMatchObject({ kind: "app", js: preview.js });
	expect(JSON.stringify(content)).not.toContain(cwd);
	expect(JSON.stringify(content)).not.toContain("toolCallId");
	expect(
		db.select({ hash: artifacts.sourceHash }).from(artifacts).where(eq(artifacts.id, art.id)).get()
			?.hash,
	).toBe(preview.sourceHash);
	await rm(directory, { recursive: true });
	const { prompt } = createArtifactHandoff(owner, art.id, "art-target");
	const handoffId = /"handoffId":"([\w-]+)"/.exec(prompt)![1]!;
	expect(
		JSON.parse(
			await readArtifactHandoff({
				userId,
				narratorId: "art-target",
				artifactId: art.id,
				handoffId,
				path: "App.tsx",
			}),
		).data,
	).toBe(source("new"));
}, 30000);

test("private canvas lookup requires a visible source receipt, not a share grant or a retired call", async () => {
	const art = await markup("live-source", v1);
	const { narratorId, toolCallId, toolUseId } = art.canvas!;
	const route = `/${art.id}/canvas`;
	expect(art.canvas?.canvasId).toBe(art.id);
	expect((await request(route)).status).toBe(404);
	const messageId = "canvas-source-message";
	db.insert(narratorMessages)
		.values({ id: messageId, narratorId, role: "assistant", contentJson: [], createdAt: now })
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: "canvas-source-ref", narratorId, messageId, seq: 1 })
		.run();
	db.insert(narratorToolCalls)
		.values({
			id: toolCallId,
			toolUseId,
			narratorId,
			messageId,
			toolName: "GenUI",
			status: "success",
			createdAt: now,
		})
		.run();
	db.insert(narratorToolOutputs)
		.values({
			toolCallId,
			outputJson: { _metadata: { genUiInline: { version: 1, canvasId: art.id } } },
		})
		.run();
	expect(await (await request(route)).json()).toEqual({ canvas: art.canvas });
	await createArtifactShare(owner, art.id, { version: "latest", recipientId: guest.userId });
	expect((await request(route, "GET", undefined, guest.userId)).status).toBe(404);
	expect(
		(await link(await createArtifactShare(owner, art.id, { version: "fixed" }), "canvas")).status,
	).toBe(404);
	db.update(narratorToolCalls)
		.set({ outputCleared: true })
		.where(eq(narratorToolCalls.id, toolCallId))
		.run();
	expect((await request(route)).status).toBe(404);
	expect((await request(`/${art.id}/content`)).status).toBe(200);
});

test("a revoked HTTP session cannot release a buffered private delivery or grant", async () => {
	const art = await markup("revoked-session", v1);
	const session = await verifyToken(await createToken(owner.userId));
	const actor = { ...owner, sid: session.sid };
	const reader = { actor, artifactId: art.id };
	const signal = AbortSignal.timeout(5000);
	expect((await readArtifact(reader, false, signal)).content).toMatchObject({ source: v1 });
	await revokeSessionToken(session);
	const failed = await readArtifact(reader, false, signal).catch((e: unknown) => e);
	expect(failed).toMatchObject({ code: "ARTIFACT_AUTH" });
	const denied = await createArtifactShare(actor, art.id, { version: "fixed" }).catch(
		(e: unknown) => e,
	);
	expect(denied).toMatchObject({ code: "ARTIFACT_AUTH" });
});

test("stale admin claims, role removal and deleted accounts cannot complete private reads or grants", async () => {
	const art = await markup("live-access", v1);
	const actor = { userId: "art-admin", isAdmin: true };
	const reader = { actor, artifactId: art.id };
	db.insert(users)
		.values({
			id: actor.userId,
			username: actor.userId,
			role: "admin",
			passwordHash: "x",
			createdAt: now,
		})
		.run();
	const signal = AbortSignal.timeout(5000);
	const read = readArtifact(reader, false, signal).catch((error: unknown) => error);
	const share = createArtifactShare(actor, art.id, { version: "fixed" }).catch(
		(error: unknown) => error,
	);
	db.update(users).set({ role: "user" }).where(eq(users.id, actor.userId)).run();
	expect(await read).toMatchObject({ code: "ARTIFACT_UNAVAILABLE" });
	expect(await share).toMatchObject({ code: "ARTIFACT_UNAVAILABLE" });
	expect((await listArtifacts(actor, { q: "live-access" })).items).toHaveLength(0);
	db.update(users).set({ role: "admin" }).where(eq(users.id, actor.userId)).run();
	const removed = readArtifact(reader, false, signal).catch((error: unknown) => error);
	db.delete(users).where(eq(users.id, actor.userId)).run();
	expect(await removed).toMatchObject({ code: "ARTIFACT_UNAVAILABLE" });
});

test("unowned roots, including tombstones, never give management to the initial owner or publishing writer", async () => {
	const actor = { userId: "art-super", isAdmin: true };
	db.insert(users)
		.values({
			id: actor.userId,
			username: actor.userId,
			role: "admin",
			passwordHash: "x",
			createdAt: now,
		})
		.run();
	const root = "art-ownerless";
	db.insert(narrators)
		.values({
			id: root,
			title: root,
			ownerUserId: owner.userId,
			visibility: "public",
			writeAudience: "public",
			permissionMode: "bypassPermissions",
			cwd,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	const first = await markup("initial-owner", v1, root);
	db.update(narrators).set({ ownerUserId: null }).where(eq(narrators.id, root)).run();
	const second = await recordCanvasArtifact({
		userId: guest.userId,
		narratorId: root,
		toolCallId: "writer",
		toolUseId: "use-writer",
		source: v1,
	});
	expect(second.canManage).toBe(false);
	expect(
		db.select().from(artifacts).where(eq(artifacts.id, second.id)).get()?.ownerUserId,
	).toBeNull();
	const edit = { narratorId: root, usage: "long_term" as const };
	for (const [artifactId, userId] of [
		[first.id, owner.userId],
		[second.id, guest.userId],
	] as const) {
		await expect(updateAgentArtifact({ ...edit, artifactId, userId })).rejects.toMatchObject({
			code: "ARTIFACT_UNAVAILABLE",
		});
	}
	expect(
		await updateAgentArtifact({ ...edit, artifactId: second.id, userId: actor.userId }),
	).toMatchObject({
		canManage: true,
		usage: "long_term",
	});
	for (const deletedAt of [null, now]) {
		db.update(narrators).set({ deletedAt }).where(eq(narrators.id, root)).run();
		for (const item of [first, second]) {
			expect((await request(`/${item.id}/shares`)).status).toBe(404);
			expect((await request(`/${item.id}/shares`, "GET", undefined, guest.userId)).status).toBe(
				404,
			);
			expect((await request(`/${item.id}/shares`, "GET", undefined, actor.userId)).status).toBe(
				200,
			);
		}
	}
});

test("creation and existing fixed/latest grants reject private kits, even for native-only markup", async () => {
	const art = await markup("kit-check", "<div>native tags</div>");
	const fixed = await createArtifactShare(owner, art.id, { version: "fixed" });
	const latest = await createArtifactShare(owner, art.id, { version: "latest" });
	await createArtifactShare(owner, art.id, { version: "latest", recipientId: guest.userId });
	const kit = {
		js: "private-kit-secret",
		css: "",
		components: ["Unused"],
		hash: "kit-v1",
		hasSetup: true,
	};
	// Simulate snapshots and grants written by a pre-fix host.
	for (const payload of [
		{ kind: "markup", source: "<div>native tags</div>", kit },
		{ kind: "app", js: "hello", css: "", kit },
	]) {
		db.update(artifactChunks)
			.set({ data: Buffer.from(JSON.stringify(payload)).toString("base64") })
			.where(and(eq(artifactChunks.artifactId, art.id), eq(artifactChunks.kind, "content")))
			.run();
		expect(await (await request(`/${art.id}/content`)).json()).toMatchObject({ kit });
		for (const share of [fixed, latest]) {
			const response = await link(share);
			expect(response.status).toBe(404);
			expect(await response.text()).not.toContain(kit.js);
		}
		const received = await request(`/${art.id}/content`, "GET", undefined, guest.userId);
		expect(received.status).toBe(409);
		expect(await received.text()).not.toContain(kit.js);
		for (const input of [{ version: "latest" }, { version: "fixed", recipientId: guest.userId }]) {
			const res = await request(`/${art.id}/shares`, "POST", input);
			expect(res.status).toBe(409);
			expect(await res.json()).toMatchObject({ code: "ARTIFACT_PRIVATE_KIT" });
		}
	}
});

test("an explicit editing handoff follows the same owner and exact target, version and workspace", async () => {
	const art = await markup("write-back", v1);
	const fixed = await createArtifactShare(owner, art.id, { version: "fixed" });
	const latest = await createArtifactShare(owner, art.id, { version: "latest" });
	const narratorId = "art-target";
	const handoff = () => createArtifactHandoff(owner, art.id, narratorId);
	const args = {
		userId: owner.userId,
		artifactId: art.id,
		narratorId,
		handoffId: handoff().handoffId,
	};
	expect(assertArtifactHandoff(args)).toEqual({ artifactId: art.id, revision: art.revision });
	for (const changes of [
		{ userId: guest.userId },
		{ narratorId: "art-parent" },
		{ artifactId: "another" },
		{ handoffId: "bad" },
	])
		expect(() => assertArtifactHandoff({ ...args, ...changes })).toThrow();
	db.update(narrators).set({ workspaceRevision: 1 }).where(eq(narrators.id, narratorId)).run();
	expect(() => assertArtifactHandoff(args)).toThrow();
	const next = { ...args, handoffId: handoff().handoffId };
	db.update(narrators)
		.set({ ownerUserId: guest.userId, writeAudience: "public" })
		.where(eq(narrators.id, narratorId))
		.run();
	expect(() => assertArtifactHandoff(next)).toThrow();
	expect((await request(`/${art.id}/continue`, "POST", { narratorId })).status).toBe(409);
	db.update(narrators)
		.set({ ownerUserId: owner.userId, writeAudience: "owner" })
		.where(eq(narrators.id, narratorId))
		.run();
	const edit = {
		...args,
		handoffId: handoff().handoffId,
		toolCallId: "write-back-2",
		toolUseId: "write-back-use2",
		source: v2,
	};
	const updated = await recordCanvasArtifact(edit);
	expect(updated.id).toBe(art.id);
	expect(updated.revision).not.toBe(art.revision);
	expect(updated.canvas).toMatchObject({ canvasId: art.id, narratorId });
	expect(() => assertArtifactHandoff(edit)).toThrow();
	expect(await (await link(fixed)).json()).toMatchObject({ source: v1 });
	expect(await (await link(latest)).json()).toMatchObject({ source: v2 });
});

test("handoff quotas are per user; double clicks at capacity reuse the exact grant without extending its life", async () => {
	const art = await recordCanvasArtifact({
		userId: guest.userId,
		narratorId: "art-guest-session",
		toolCallId: "capacity",
		toolUseId: "use-capacity",
		source: v1,
	});
	const other = await markup("other-handoff", v1);
	const targets = Array.from({ length: 33 }, (_, i) => `guest-target-${i}`);
	db.insert(narrators)
		.values(
			targets.map((id) => ({
				id,
				title: id,
				ownerUserId: guest.userId,
				cwd,
				createdAt: now,
				updatedAt: now,
			})),
		)
		.run();
	const start = Date.now();
	const clock = spyOn(Date, "now").mockReturnValue(start);
	try {
		const first = createArtifactHandoff(guest, art.id, targets[0]!);
		for (const target of targets.slice(1, 32)) createArtifactHandoff(guest, art.id, target);
		const route = `/${art.id}/continue`;
		const denied = await request(route, "POST", { narratorId: targets[32] }, guest.userId);
		expect(denied.status).toBe(429);
		expect(denied.headers.get("Retry-After")).toBe("3600");
		expect(await denied.json()).toMatchObject({ code: "ARTIFACT_HANDOFF_LIMIT" });
		expect(
			(await request(`/${other.id}/continue`, "POST", { narratorId: "art-target" })).status,
		).toBe(200);
		clock.mockReturnValue(start + 3_599_999);
		const repeated = await request(route, "POST", { narratorId: targets[0] }, guest.userId);
		expect(await repeated.json()).toEqual(first);
		expect(hasActiveArtifactHandoff(art.id)).toBe(true);
		clock.mockReturnValue(start + 3_600_000);
		expect(hasActiveArtifactHandoff(art.id)).toBe(false);
		expect(() =>
			assertArtifactHandoff({
				userId: guest.userId,
				narratorId: targets[0]!,
				artifactId: art.id,
				handoffId: first.handoffId,
			}),
		).toThrow("expired");
		expect(createArtifactHandoff(guest, art.id, targets[0]!).handoffId).not.toBe(first.handoffId);
	} finally {
		clock.mockRestore();
	}
});

test("orphan recovery advances by primary key and skips staged, current and fixed snapshots", async () => {
	const old = "2025-01-01T00:00:00.000Z";
	const art = await markup("reclaim", v1);
	const pinned = await createArtifactShare(owner, art.id, { version: "fixed" });
	const live = await markup("reclaim", v2);
	db.update(artifactChunks)
		.set({ createdAt: old })
		.where(eq(artifactChunks.artifactId, art.id))
		.run();
	const orphan = {
		artifactId: "zz-no-owner",
		revision: "orphan",
		kind: "content" as const,
		data: "YQ==",
	};
	db.insert(artifactChunks)
		.values(
			Array.from({ length: 70 }, (_, index) => ({ ...orphan, part: index + 7, createdAt: old })),
		)
		.run();
	db.insert(artifactChunks)
		.values({ ...orphan, part: 0, createdAt: now })
		.run();
	let cursor = await reclaimArtifactOrphans();
	expect(cursor).toBeDefined();
	for (let i = 0; cursor && i < 10; i++) cursor = await reclaimArtifactOrphans(cursor);
	expect(cursor).toBeUndefined();
	expect(
		db
			.select({ part: artifactChunks.part })
			.from(artifactChunks)
			.where(eq(artifactChunks.artifactId, orphan.artifactId))
			.limit(2)
			.all(),
	).toEqual([{ part: 0 }]);
	expect(await (await link(pinned)).json()).toMatchObject({ source: v1 });
	expect(await (await request(`/${live.id}/content`)).json()).toMatchObject({ source: v2 });
});
