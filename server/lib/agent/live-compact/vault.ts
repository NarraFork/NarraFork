/**
 * Live Compact archive vault: original tool results folded out of the model view.
 *
 * One directory per narrator under the NarraFork home. An archive id is derived from the
 * content (sha256, 24 hex chars), so rebuilding the same projection resolves to the same
 * id and renders the same card bytes. Writes are fail-closed: a card is only rendered
 * when the archive was written, and a missing archive never justifies a cut.
 */
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { getNarraforkHome } from "../../narrafork-home";

/** Archive ids are content hashes; never a path. */
export const LIVE_COMPACT_ARCHIVE_ID = /^[a-f0-9]{24}$/;

/** Total bytes kept across all narrators; the oldest archives go first. */
export const LIVE_COMPACT_VAULT_MAX_BYTES = 256 * 1024 * 1024;

const PRUNE_INTERVAL_MS = 10 * 60 * 1000;
const prunedAt = new Map<string, number>();

export function archiveIdFor(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 24);
}

function safeSegment(narratorId: string): string {
	return narratorId.replace(/[^A-Za-z0-9_-]/g, "_");
}

export function liveCompactVaultDir(narratorId: string): string {
	return join(getNarraforkHome(), "live-compact", "archives", safeSegment(narratorId));
}

/** Store the original text once. Returns false when the archive cannot be written. */
export function writeArchive(narratorId: string, id: string, text: string): boolean {
	if (!LIVE_COMPACT_ARCHIVE_ID.test(id)) return false;
	try {
		const dir = liveCompactVaultDir(narratorId);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = join(dir, `${id}.txt`);
		if (!existsSync(file)) writeFileSync(file, text, { encoding: "utf8", flag: "wx", mode: 0o600 });
		pruneVaultIfDue(dir);
		return true;
	} catch {
		return false;
	}
}

export function readArchive(narratorId: string, id: string): string | null {
	if (!LIVE_COMPACT_ARCHIVE_ID.test(id)) return null;
	try {
		return readFileSync(join(liveCompactVaultDir(narratorId), `${id}.txt`), "utf8");
	} catch {
		return null;
	}
}

export function listArchives(narratorId: string): Array<{ id: string; bytes: number }> {
	try {
		const dir = liveCompactVaultDir(narratorId);
		return readdirSync(dir)
			.filter((name) => name.endsWith(".txt") && LIVE_COMPACT_ARCHIVE_ID.test(name.slice(0, -4)))
			.map((name) => {
				const id = name.slice(0, -4);
				let bytes = 0;
				try {
					bytes = statSync(join(dir, name)).size;
				} catch {}
				return { id, bytes };
			})
			.sort((a, b) => b.id.localeCompare(a.id));
	} catch {
		return [];
	}
}

function pruneVaultIfDue(dir: string): void {
	const now = Date.now();
	const last = prunedAt.get(dir);
	if (last !== undefined && now - last < PRUNE_INTERVAL_MS) return;
	prunedAt.set(dir, now);
	pruneVault(dir);
}

/** Delete the oldest archives in `dir` until it fits `maxBytes`. Never throws. */
export function pruneVault(dir: string, maxBytes = LIVE_COMPACT_VAULT_MAX_BYTES): void {
	try {
		const files = readdirSync(dir)
			.filter((name) => name.endsWith(".txt"))
			.map((name) => {
				try {
					const stat = statSync(join(dir, name));
					return { path: join(dir, name), bytes: stat.size, mtime: stat.mtimeMs };
				} catch {
					return null;
				}
			})
			.filter((entry): entry is { path: string; bytes: number; mtime: number } => entry !== null);
		let total = files.reduce((sum, file) => sum + file.bytes, 0);
		if (total <= maxBytes) return;
		files.sort((a, b) => a.mtime - b.mtime);
		for (const file of files) {
			if (total <= maxBytes) break;
			try {
				unlinkSync(file.path);
				total -= file.bytes;
			} catch {}
		}
	} catch {}
}
