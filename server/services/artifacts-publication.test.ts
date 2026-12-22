import { Database } from "bun:sqlite";
import { beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db, sqlite } from "@server/db";
import { artifactChunks, artifacts, narrators, users } from "@server/db/schema";
import { buildSnapshotInSubprocess } from "@server/db/snapshot-build";
import { VALIDATE_ARTIFACTS } from "@server/db/snapshot-protocol";
import { eq } from "drizzle-orm";
import { createArtifactHandoff, recordCanvasArtifact } from "./artifacts";
import { KIT_STORAGE_ID } from "./artifacts-payload";
import { createArtifactShare } from "./artifacts-sharing";
import { readDelivery, reclaimArtifactOrphans } from "./artifacts-store";
import { kitService } from "./gen-ui/kit-service";

const owner = { userId: "publication-reader", isAdmin: false };
const session = "publication-source";
const now = new Date().toISOString();
const show = (id: string) => ({
	userId: owner.userId,
	narratorId: session,
	toolUseId: `use-${id}`,
	toolCallId: id,
	source: `<div>${id}</div>`,
});
const read = (id: string) =>
	db.select().from(artifacts).where(eq(artifacts.id, id)).limit(1).get()!;
beforeAll(() => {
	expect(process.env.NARRAFORK_TEST).toBe("1");
	db.insert(users)
		.values({ id: owner.userId, username: owner.userId, passwordHash: "test", createdAt: now })
		.run();
	db.insert(narrators)
		.values({
			id: session,
			ownerUserId: owner.userId,
			cwd: process.cwd(),
			createdAt: now,
			updatedAt: now,
		})
		.run();
});

test("private kits are stored once, pinned while in use and exported as portable inline bundles", async () => {
	const kit = {
		hash: "kit",
		components: ["Badge"],
		hasSetup: false,
		js: "private-kit".repeat(21000),
		css: "",
	};
	const overview = spyOn(kitService, "overview").mockResolvedValue({
		status: { state: "ready", hash: kit.hash, components: kit.components },
		request: null,
	});
	const bundle = spyOn(kitService, "bundle").mockResolvedValue(kit);
	const temp = await mkdtemp(join(tmpdir(), "nf-canvas-kit-"));
	try {
		const [a, b] = await Promise.all([
			recordCanvasArtifact(show("a")),
			recordCanvasArtifact(show("b")),
		]);
		expect(a.id).not.toBe(b.id);
		expect(read(a.id).kitHash).toMatch(/^[a-f0-9]{64}$/);
		expect(read(a.id).kitHash).toBe(read(b.id).kitHash);
		const parts = () =>
			db
				.select({ part: artifactChunks.part })
				.from(artifactChunks)
				.where(eq(artifactChunks.artifactId, KIT_STORAGE_ID))
				.limit(4)
				.all();
		expect(parts()).toHaveLength(2);
		for (const item of [a, b]) {
			const data = await readDelivery(
				{ artifactId: item.id, revision: item.revision },
				AbortSignal.timeout(5000),
			);
			expect(data).toMatchObject({ kind: "markup", kit });
			await expect(createArtifactShare(owner, item.id, { version: "fixed" })).rejects.toMatchObject(
				{ code: "ARTIFACT_PRIVATE_KIT" },
			);
		}
		const sourcePath = join(temp, "source.sqlite");
		const outputPath = join(temp, "out.sqlite");
		await Bun.write(sourcePath, sqlite.serialize());
		await buildSnapshotInSubprocess({ sourcePath, outputPath, requests: false, sessions: true });
		const archive = new Database(outputPath, { readonly: true });
		try {
			expect(archive.query("SELECT id FROM artifacts WHERE kit_hash IS NOT NULL").get()).toBeNull();
			expect(
				archive.query("SELECT part FROM artifact_chunks WHERE artifact_id=':kit'").get(),
			).toBeNull();
			const content = archive
				.query<{ data: string }, [string]>(
					"SELECT data FROM artifact_chunks WHERE artifact_id=? AND kind='content' ORDER BY part",
				)
				.all(a.id);
			expect(
				JSON.parse(Buffer.concat(content.map((p) => Buffer.from(p.data, "base64"))).toString()),
			).toEqual({ kind: "markup", source: show("a").source, kit });
		} finally {
			archive.close();
		}
		const valid = await buildSnapshotInSubprocess({
			mode: VALIDATE_ARTIFACTS,
			sourcePath: outputPath,
			outputPath: join(temp, "approved.sqlite"),
		});
		expect(valid).toMatchObject({ invalid: 0 });
		db.update(artifactChunks)
			.set({ createdAt: "2000-01-01T00:00:00.000Z" })
			.where(eq(artifactChunks.artifactId, KIT_STORAGE_ID))
			.run();
		db.delete(artifacts).where(eq(artifacts.id, a.id)).run();
		await reclaimArtifactOrphans();
		expect(parts()).toHaveLength(2);
		db.delete(artifacts).where(eq(artifacts.id, b.id)).run();
		await reclaimArtifactOrphans();
		expect(parts()).toHaveLength(0);
	} finally {
		overview.mockRestore();
		bundle.mockRestore();
		await rm(temp, { recursive: true, force: true });
	}
}, 30000);

test("parallel publications by separate owners queue even when the codec is saturated", async () => {
	const overview = spyOn(kitService, "overview").mockResolvedValue({
		status: { state: "builtin", components: [] },
		request: null,
	});
	try {
		const authors = Array.from({ length: 6 }, (_, i) => ({
			userId: `burst-${i}`,
			narratorId: `burst-session-${i}`,
		}));
		for (const { userId, narratorId } of authors) {
			db.insert(users)
				.values({ id: userId, username: userId, passwordHash: "test", createdAt: now })
				.run();
			db.insert(narrators)
				.values({
					id: narratorId,
					ownerUserId: userId,
					cwd: process.cwd(),
					createdAt: now,
					updatedAt: now,
				})
				.run();
		}
		const results = await Promise.allSettled(
			authors.map((author, i) => recordCanvasArtifact({ ...show(`busy-${i}`), ...author })),
		);
		expect(results.filter((r) => r.status === "rejected")).toEqual([]);
	} finally {
		overview.mockRestore();
	}
});

test("two concurrent handoffs target the same revision: exactly one pointer swap wins", async () => {
	const overview = spyOn(kitService, "overview").mockResolvedValue({
		status: { state: "builtin", components: [] },
		request: null,
	});
	try {
		const original = await recordCanvasArtifact(show("seed"));
		const grant = createArtifactHandoff(owner, original.id, session);
		const gate = Promise.withResolvers<void>();
		let waiting = 0;
		overview.mockImplementation(async () => {
			if (++waiting === 2) gate.resolve();
			await gate.promise;
			return { status: { state: "builtin", components: [] }, request: null };
		});
		const competing = ["left", "right"].map((id) =>
			recordCanvasArtifact({ ...show(id), artifactId: original.id, handoffId: grant.handoffId }),
		);
		const outcomes = await Promise.allSettled(competing);
		expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
		const winner = outcomes.find((o) => o.status === "fulfilled")!;
		expect(read(original.id).revision).toBe(winner.value.revision);
		expect(outcomes.find((o) => o.status === "rejected")?.reason).toMatchObject({
			code: "ARTIFACT_HANDOFF_UNAVAILABLE",
		});
	} finally {
		overview.mockRestore();
	}
});

test("revoked execution authorization between staging and commit leaves the previous version intact", async () => {
	const overview = spyOn(kitService, "overview").mockResolvedValue({
		status: { state: "builtin", components: [] },
		request: null,
	});
	try {
		const original = await recordCanvasArtifact(show("revoke"));
		let checks = 0;
		await expect(
			recordCanvasArtifact({
				...show("revoke"),
				source: "<div>new</div>",
				assertCurrent() {
					if (++checks === 2) throw new Error("revoked");
				},
			}),
		).rejects.toMatchObject({ code: "ARTIFACT_PERMISSION_CHANGED" });
		expect(checks).toBe(2);
		expect(read(original.id).revision).toBe(original.revision);
	} finally {
		overview.mockRestore();
	}
});
