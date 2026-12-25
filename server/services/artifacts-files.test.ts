import { Database } from "bun:sqlite";
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, open, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, sqlite } from "@server/db";
import { artifactChunks, artifacts, narrators, users } from "@server/db/schema";
import { buildSnapshotInSubprocess } from "@server/db/snapshot-build";
import { VALIDATE_ARTIFACTS } from "@server/db/snapshot-protocol";
import { getNarraforkPath } from "@server/lib/narrafork-home";
import {
	artifactRoutes,
	artifactStreamRoutes,
	publicArtifactRoutes,
} from "@server/routes/artifacts";
import { ARTIFACT_FILE_BYTES, type ArtifactStream } from "@shared/artifacts";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { addFileArtifact, createArtifactHandoff, readArtifactHandoff } from "./artifacts";
import { resetLargeFileSweep, sweepLargeFiles } from "./artifacts-files";
import { createArtifactShare, revokeArtifactShare } from "./artifacts-sharing";
import { reclaimArtifactOrphans } from "./artifacts-store";

const owner = { userId: "large-owner", isAdmin: false };
const session = "large-session";
const now = new Date().toISOString();
const bytes = ARTIFACT_FILE_BYTES + 3 * 1024 * 1024 + 7;
const store = getNarraforkPath("artifacts");
let cwd = "";
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
	expect(process.env.NARRAFORK_TEST).toBe("1");
	cwd = await realpath(await mkdtemp(join(tmpdir(), "nf-large-artifacts-")));
	for (const id of [owner.userId, "large-guest"])
		db.insert(users).values({ id, username: id, passwordHash: "test", createdAt: now }).run();
	db.insert(narrators)
		.values({ id: session, ownerUserId: owner.userId, cwd, createdAt: now, updatedAt: now })
		.run();
	const app = new Hono();
	app.route("/public/files", artifactStreamRoutes);
	app.route("/public", publicArtifactRoutes);
	app.use("*", async (c, next) => {
		const sub = c.req.header("user") ?? "";
		c.set("user", { sub, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.route("/artifacts", artifactRoutes);
	server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch });
});
afterAll(async () => {
	await server.stop(true);
	await rm(cwd, { recursive: true, force: true });
	await rm(store, { recursive: true, force: true });
});

/** Mostly a hole, with marks where a wrong offset would show. */
async function movie(name: string, size = bytes, mark = "END!") {
	const file = await open(join(cwd, name), "w");
	await file.truncate(size);
	await file.write("HEAD", 0);
	await file.write(mark, size - 4);
	await file.close();
	return addFileArtifact({ userId: owner.userId, narratorId: session, path: name });
}
const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
const files = async (id: string) => (await readdir(join(store, id)).catch(() => [])).sort();
const row = (id: string) => db.select().from(artifacts).where(eq(artifacts.id, id)).limit(1).get()!;
async function until(check: () => Promise<boolean>) {
	for (let i = 0; i < 100 && !(await check()); i++) await Bun.sleep(20);
	expect(await check()).toBe(true);
}

test("a file over 16 MiB goes to disk; the database keeps its details only", async () => {
	const art = await movie("clip.mp4");
	expect(art.format).toBe("video");
	expect(await files(art.id)).toEqual([row(art.id).revision]);
	const kinds = db
		.selectDistinct({ kind: artifactChunks.kind })
		.from(artifactChunks)
		.where(eq(artifactChunks.artifactId, art.id))
		.all();
	expect(kinds).toEqual([{ kind: "content" }]);
	expect(await readdir(join(store, ".staging"))).toEqual([]);

	const small = await movie("small.mp4", ARTIFACT_FILE_BYTES);
	expect(await files(small.id)).toEqual([]);
	await expect(movie("huge.mp4", 500 * 1024 * 1024 + 1)).rejects.toMatchObject({
		code: "ARTIFACT_TOO_LARGE",
	});

	// A new version replaces the file, and the previous one goes away with it.
	const before = row(art.id).revision;
	const next = await movie("clip.mp4", bytes, "NEW!");
	expect(next.id).toBe(art.id);
	expect(row(art.id).revision).not.toBe(before);
	await until(async () => (await files(art.id)).join() === row(art.id).revision);
	// Back under the limit: the bytes move into the database.
	await movie("clip.mp4", 1000);
	await until(async () => !existsSync(join(store, art.id)));
});

test("a ticket plays ranges without a login header and dies with the access behind it", async () => {
	const art = await movie("play.mp4");
	const mint = (user: string) =>
		fetch(url(`/artifacts/${art.id}/stream`), { method: "POST", headers: { user } });
	expect((await mint("large-guest")).status).toBe(404);
	const { ticket } = (await (await mint(owner.userId)).json()) as ArtifactStream;
	const stream = url(`/public/files/${ticket}`);
	const full = await fetch(stream);
	await full.body?.cancel();
	expect(full.status).toBe(200);
	expect(Object.fromEntries(full.headers)).toMatchObject({
		"content-type": "video/mp4",
		"content-length": String(bytes),
		"content-disposition": "inline",
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	const tail = await fetch(stream, { headers: { Range: `bytes=${bytes - 4}-` } });
	expect(tail.status).toBe(206);
	expect(tail.headers.get("content-range")).toBe(`bytes ${bytes - 4}-${bytes - 1}/${bytes}`);
	expect(await tail.text()).toBe("END!");
	const saved = await fetch(`${stream}?download=1`, { headers: { Range: "bytes=0-3" } });
	expect(saved.headers.get("content-disposition")).toContain("attachment");
	expect(await saved.text()).toBe("HEAD");
	expect((await fetch(url("/public/files/unknown"))).status).toBe(404);

	// The header-carrying download still works, for clients that use it.
	const whole = await fetch(url(`/artifacts/${art.id}/download`), {
		headers: { user: owner.userId },
	});
	expect((await whole.arrayBuffer()).byteLength).toBe(bytes);

	// A new name keeps the video playing; a new version ends the old address.
	db.update(artifacts).set({ title: "Renamed" }).where(eq(artifacts.id, art.id)).run();
	expect((await fetch(stream, { headers: { Range: "bytes=0-3" } })).status).toBe(206);
	await movie("play.mp4", bytes, "NEW!");
	expect((await fetch(stream)).status).toBe(404);
	// Small files keep the ordinary download.
	const small = await movie("tiny.mp4", 100);
	const refused = await fetch(url(`/artifacts/${small.id}/stream`), {
		method: "POST",
		headers: { user: owner.userId },
	});
	expect(refused.status).toBe(404);
});

test("a fixed share keeps its own version playable until it is revoked", async () => {
	const art = await movie("shared.mp4");
	const share = await createArtifactShare(owner, art.id, { version: "fixed" });
	await movie("shared.mp4", bytes, "NEW!");
	expect(await files(art.id)).toHaveLength(2);
	const mint = (token = share.token) =>
		fetch(url(`/public/${share.id}/stream`), {
			method: "POST",
			headers: { Authorization: `Share ${token}` },
		});
	expect((await mint("x".repeat(43))).status).toBe(404);
	const { ticket } = (await (await mint()).json()) as ArtifactStream;
	const tail = () =>
		fetch(url(`/public/files/${ticket}`), { headers: { Range: `bytes=${bytes - 4}-` } });
	expect(await (await tail()).text()).toBe("END!");
	revokeArtifactShare(owner, art.id, share.id);
	expect((await tail()).status).toBe(404);
	await until(async () => (await files(art.id)).join() === row(art.id).revision);
});

test("a handoff reads any part of a file on disk", async () => {
	const art = await movie("notes.log");
	const { handoffId } = createArtifactHandoff(owner, art.id, session);
	const grant = { userId: owner.userId, narratorId: session, artifactId: art.id, handoffId };
	const end = JSON.parse(await readArtifactHandoff({ ...grant, offset: bytes - 4 }));
	expect(end).toMatchObject({ bytes, nextOffset: null, data: "END!", encoding: "utf8" });
	expect(JSON.parse(await readArtifactHandoff(grant)).nextOffset).toBe(12_000);
});

test("a source that changes during the copy is refused and leaves nothing behind", async () => {
	const { resolveBackend } = await import("@server/lib/agent/execution/registry");
	const backend = resolveBackend({ requested: "local" });
	const read = backend.readFileBytes.bind(backend);
	let pages = 0;
	const spy = spyOn(backend, "readFileBytes").mockImplementation(async (path, opts) => {
		if (opts?.offset !== undefined && ++pages === 2) await writeFile(path, "replaced");
		return read(path, opts);
	});
	try {
		await expect(movie("moving.mp4")).rejects.toMatchObject({ code: "ARTIFACT_CHANGED" });
	} finally {
		spy.mockRestore();
	}
	expect(pages).toBeGreaterThan(1);
	expect(await readdir(join(store, ".staging"))).toEqual([]);
	expect(db.select().from(artifacts).where(eq(artifacts.title, "moving.mp4")).all()).toEqual([]);
});

test("deleting an artifact and an interrupted publication both give the space back", async () => {
	const art = await movie("gone.mp4");
	const kept = await movie("kept.mp4");
	const { revision } = row(art.id);
	db.delete(artifacts).where(eq(artifacts.id, art.id)).run();
	db.update(artifactChunks)
		.set({ createdAt: "2000-01-01T00:00:00.000Z" })
		.where(eq(artifactChunks.revision, revision))
		.run();
	for (let page = await reclaimArtifactOrphans(); page;) page = await reclaimArtifactOrphans(page);
	expect(existsSync(join(store, art.id))).toBe(false);

	const old = new Date(Date.now() - 2 * 60 * 60_000);
	const leave = async (directory: string, name: string, time = old) => {
		await mkdir(join(store, directory), { recursive: true });
		await writeFile(join(store, directory, name), "x");
		await utimes(join(store, directory, name), time, time);
	};
	await leave("orphan", "lost");
	await leave("orphan-new", "publishing", new Date());
	await leave(".staging", "crashed");
	await utimes(join(store, kept.id, row(kept.id).revision), old, old);
	const pinned = ({ revision }: { revision: string }) => revision === row(kept.id).revision;
	resetLargeFileSweep();
	expect(await sweepLargeFiles(pinned)).toBe(2);
	expect(await sweepLargeFiles(pinned)).toBe(0);
	expect(existsSync(join(store, "orphan"))).toBe(false);
	expect(await files("orphan-new")).toEqual(["publishing"]);
	expect(await files(kept.id)).toEqual([row(kept.id).revision]);
});

test("a data export leaves files on disk out instead of carrying an empty delivery", async () => {
	const large = await movie("export-large.mp4");
	const small = await movie("export-small.mp4", 1000);
	const temp = await mkdtemp(join(tmpdir(), "nf-large-export-"));
	try {
		const sourcePath = join(temp, "source.sqlite");
		const outputPath = join(temp, "out.sqlite");
		await Bun.write(sourcePath, sqlite.serialize());
		await buildSnapshotInSubprocess({ sourcePath, outputPath, requests: false, sessions: true });
		const archive = new Database(outputPath, { readonly: true });
		const has = (table: string, column: string, id: string) =>
			archive.query(`SELECT 1 FROM ${table} WHERE ${column} = ? LIMIT 1`).get(id) !== null;
		expect(has("artifacts", "id", small.id)).toBe(true);
		expect(has("artifacts", "id", large.id)).toBe(false);
		expect(has("artifact_chunks", "artifact_id", large.id)).toBe(false);
		archive.close();
		const report = await buildSnapshotInSubprocess({
			mode: VALIDATE_ARTIFACTS,
			sourcePath: outputPath,
			outputPath: join(temp, "approved.sqlite"),
		});
		expect(report).toMatchObject({ invalid: 0 });
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}, 30_000);
