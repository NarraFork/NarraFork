/**
 * Listing skills reads each root's directory cache; the read must not keep rewriting the row.
 * A cache hit records its access at most once a minute, and a rescan that finds the same
 * signature moves only the scan time, never re-serializing the stored signature.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlite } from "../../db";
import { loadSkillSummariesForContext } from "../skill-service";

const roots: string[] = [];

afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace(): Promise<string> {
	const root = await realpath(mkdtempSync(join(tmpdir(), "skill-cache-writes-")));
	roots.push(root);
	const dir = join(root, ".narrafork", "skills", "probe");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "SKILL.md"), '---\nname: "probe-skill"\ndescription: "probe"\n---\n');
	return root;
}

/** Load the workspace's skills; returns the path its cache row is keyed by. */
async function load(root: string) {
	const result = await loadSkillSummariesForContext({ projectGitPath: null, cwd: root });
	expect(result.skills.some((skill) => skill.name === "probe-skill")).toBe(true);
	const meta = result.roots.find((entry) => entry.rootKind === "workspace");
	if (!meta) throw new Error("workspace root missing");
	return meta;
}

function cacheRow(path: string) {
	return sqlite
		.prepare(
			`SELECT signature_json AS signature, scanned_at AS scannedAt,
			last_accessed_at AS lastAccessedAt, expires_at AS expiresAt
			FROM skill_directory_caches WHERE root_kind = 'workspace' AND normalized_root_path = ?`,
		)
		.get(path) as {
		signature: string;
		scannedAt: string;
		lastAccessedAt: string;
		expiresAt: string;
	};
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe("skill directory cache writes", () => {
	it("a cache hit records its access at most once a minute", async () => {
		const root = await workspace();
		const { normalizedRootPath: path } = await load(root);
		const recent = ago(30_000);
		sqlite.run(
			"UPDATE skill_directory_caches SET last_accessed_at = ?, expires_at = 'kept' WHERE normalized_root_path = ?",
			[recent, path],
		);
		const hit = await load(root);
		expect(hit).toMatchObject({ cacheHit: true, lastAccessedAt: recent, expiresAt: "kept" });
		expect(cacheRow(path)).toMatchObject({ lastAccessedAt: recent, expiresAt: "kept" });

		const stale = ago(120_000);
		sqlite.run(
			"UPDATE skill_directory_caches SET last_accessed_at = ? WHERE normalized_root_path = ?",
			[stale, path],
		);
		const touched = await load(root);
		expect(touched.cacheHit).toBe(true);
		const row = cacheRow(path);
		expect(row.lastAccessedAt > stale).toBe(true);
		expect(row.expiresAt).not.toBe("kept");
		expect(touched).toMatchObject({ lastAccessedAt: row.lastAccessedAt, expiresAt: row.expiresAt });
	});

	it("a rescan that finds the same signature keeps the stored signature", async () => {
		const root = await workspace();
		const { normalizedRootPath: path } = await load(root);
		// Same entries, different text: a rewrite of the column would compact it again.
		const stored = JSON.stringify(JSON.parse(cacheRow(path).signature), null, 2);
		const scannedAt = ago(60_000);
		sqlite.run(
			"UPDATE skill_directory_caches SET signature_json = ?, scanned_at = ? WHERE normalized_root_path = ?",
			[stored, scannedAt, path],
		);
		const refreshed = await load(root);
		expect(refreshed).toMatchObject({ cacheHit: false, refreshed: true });
		const row = cacheRow(path);
		expect(row.signature).toBe(stored);
		expect(row.scannedAt > scannedAt).toBe(true);
	});
});
