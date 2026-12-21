import type { Database } from "bun:sqlite";
import type { Dir, Dirent } from "node:fs";
import { constants } from "node:fs";
import { type FileHandle, lstat, open, opendir, readlink, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	type ProtectionSource,
	protectionSources,
	protectionTables,
	receiptProjectionPrefix,
	type ReceiptProjectionProgress,
} from "../db/resource-protection-index";
import { readNativeRows } from "../db/worker-read";
import { localPathSemantics } from "../lib/agent/execution/path-semantics";
import type { ReadBind } from "../lib/db-worker/protocol";
import { hotSafe } from "../lib/hot-safe";
import { normalizeRealpathResult } from "../lib/platform-path";
import { worktreeReceiptHasResourceEffect } from "./narrator-worktree-journal";
import { treeSnapshotKey, treeSnapshotPhysicalDir } from "./tree-snapshot-paths";
import type { LifecycleTarget, ResourceClaim } from "./worktree-lifecycle-guard";

const PAGE = 64;
const MAX_ROW_BYTES = 64 * 1024;
// 16 × (64KiB JSON + bounded scalars) stays well below the 4MiB Worker transport cap.
const FACT_BATCH = 16;
type NarratorRawRow = {
	id: string;
	cwd: string | null;
	default_device_id: string | null;
	workspace_revision: number;
	context: string | null;
	context_bytes: number | null;
};
type RawRow = NarratorRawRow | Omit<ResourceClaim, "kind">;
type CandidateFact = PathRow & {
	claim_json: string | null;
	dirty: number | null;
	saved_slot: number | null;
};
const MAX_RECEIPT_BYTES = 32 * 1024;
const PENDING_RECEIPT =
	/^([a-f0-9]{64}\.json)\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.pending$/;
const tick = () => new Promise<void>((done) => setTimeout(done, 0));

function check(deadline: number, signal?: AbortSignal) {
	if (performance.now() > deadline || signal?.aborted)
		throw new Error("Protection index budget exceeded");
}
async function bounded<T>(work: Promise<T>, deadline: number, signal?: AbortSignal): Promise<T> {
	try {
		check(deadline, signal);
	} catch (error) {
		void work.catch(() => {});
		throw error;
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: (() => void) | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Protection index deadline")),
					Math.max(0, deadline - performance.now()),
				);
				abort = () => reject(new Error("Protection index cancelled"));
				signal?.addEventListener("abort", abort, { once: true });
			}),
		]);
	} finally {
		clearTimeout(timer);
		if (abort) signal?.removeEventListener("abort", abort);
	}
}

/** Same admission semantics as the lifecycle guard, including a dangling symlink leaf. */
export async function canonicalProtectionAdmissionPath(path: string): Promise<string> {
	if (!isAbsolute(path) || path.length > 4096 || path.includes("\0"))
		throw new Error("Invalid resource path");
	let current = path;
	const suffix: string[] = [];
	for (let depth = 0; depth < 64; depth++) {
		try {
			return resolve(normalizeRealpathResult(await realpath(current)), ...suffix);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const node = await lstat(current).catch((cause) => {
				if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw cause;
			});
			if (node?.isSymbolicLink()) {
				const link = await readlink(current);
				if (Buffer.byteLength(link) > 4096) throw new Error("Symlink target exceeds budget");
				current = resolve(dirname(current), link);
				continue;
			}
			const parent = dirname(current);
			if (parent === current) throw error;
			suffix.unshift(localPathSemantics.basename(current));
			current = parent;
		}
	}
	throw new Error("Resource path ancestry exceeded budget");
}
export async function canonicalProtectionPath(path: string): Promise<string> {
	return localPathSemantics.identityKey(await canonicalProtectionAdmissionPath(path));
}

type SourceState = {
	source: ProtectionSource;
	source_id: string;
	revision: number;
};
type PathRow = {
	source: ProtectionSource;
	source_id: string;
	slot: number;
	canonical_path?: string | null;
};
type IndexedClaim = {
	claim: ResourceClaim;
	/** Immutable receipt upgrades retain the original serialized source evidence. */
	claimJson?: string;
	/** Canonical logical reference; claim.shadowKey retains the persisted physical hash input. */
	shadowKey?: string;
	canonicalPath: string | null;
	deviceId: string;
	alias: number;
};

function validText(value: unknown, max = 4096): value is string {
	return (
		typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0")
	);
}
function receiptClaim(record: unknown, id: string): ResourceClaim {
	if (!record || typeof record !== "object" || Array.isArray(record))
		throw new Error("Invalid receipt");
	const row = record as Record<string, unknown>;
	if (
		Object.hasOwn(row, "__proto__") ||
		Object.hasOwn(row, "version") ||
		!validText(row.destination) ||
		!validText(row.repositoryKey) ||
		!row.repositoryKey.trim() ||
		(Object.hasOwn(row, "deviceId") &&
			(typeof row.deviceId !== "string" || !/^[-A-Za-z0-9_]{1,128}$/.test(row.deviceId)))
	)
		throw new Error("Invalid receipt");
	const deviceId = (row.deviceId as string | undefined) ?? "local";
	if (deviceId === "local" && !isAbsolute(row.destination)) throw new Error("Invalid receipt");
	treeSnapshotKey(deviceId, row.destination);
	return {
		kind: "receipt",
		id,
		deviceId,
		path: row.destination,
		repositoryKey: row.repositoryKey,
	};
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000;
class ProtectionIndexStoppedError extends Error {
	constructor() {
		super("Protection index stopped");
	}
}
function track<T>(pending: Set<Promise<unknown>>, work: Promise<T>): Promise<T> {
	pending.add(work);
	void work.then(
		() => pending.delete(work),
		() => pending.delete(work),
	);
	return work;
}
async function waitForShutdown(work: Promise<unknown>, deadlineAt: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("Resource protection shutdown deadline exceeded")),
					Math.max(0, deadlineAt - Date.now()),
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Injectable handles keep custom fixtures entirely out of the production database. */
export function createResourceProtectionIndex(database: Database, receiptDirectory: string) {
	const controller = new AbortController();
	const pending = new Set<Promise<unknown>>();
	let stopped = false;
	let draining: Promise<void> | undefined;
	const assertOpen = () => {
		if (stopped) throw new ProtectionIndexStoppedError();
	};
	function owned<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
		try {
			assertOpen();
			return track(
				pending,
				run(signal ? AbortSignal.any([controller.signal, signal]) : controller.signal),
			);
		} catch (error) {
			return Promise.reject(error);
		}
	}
	let dirtyCursor: [string, string] = ["", ""];
	let receiptEntries: Dir | undefined;
	let receiptEntry: Dirent | null | undefined;
	let receiptImport: Promise<void> | undefined;
	let receiptRetryCursor = "";
	/**
	 * Chapters were removed. Their rows in the index would otherwise stay as permanent,
	 * unmaintained claims; retire them one bounded page per maintenance pass.
	 */
	async function readRows<T>(
		query: string,
		values: readonly ReadBind[],
		deadline: number,
		signal?: AbortSignal,
		maxRows = PAGE + 1,
	): Promise<T[]> {
		assertOpen();
		check(deadline, signal);
		const rows = await readNativeRows<T>(database, query, values, {
			executionPolicy: "worker-required",
			signal,
			timeoutMs: Math.max(1, deadline - performance.now()),
			maxRows,
		});
		assertOpen();
		check(deadline, signal);
		return rows;
	}
	let chapterSourcePurged = false;
	function purgeRemovedChapterSource() {
		if (chapterSourcePurged) return;
		let removed = 0;
		database.transaction(() => {
			removed += database
				.query(
					`DELETE FROM resource_protection_paths WHERE source = 'chapter'
				AND source_id IN (SELECT source_id FROM resource_protection_paths
					WHERE source = 'chapter' LIMIT ?)`,
				)
				.run(PAGE).changes;
			removed += database
				.query(
					`DELETE FROM resource_protection_sources WHERE source = 'chapter'
				AND source_id IN (SELECT source_id FROM resource_protection_sources
					WHERE source = 'chapter' LIMIT ?)`,
				)
				.run(PAGE).changes;
		})();
		if (removed === 0) chapterSourcePurged = true;
	}
	// Project bounded scalars before crossing the SQLite/JS boundary, including malformed legacy rows.
	const smallText = (column: string, max = 4096) =>
		`CASE WHEN length(cast(${column} AS blob)) > ${max} THEN char(0) ELSE ${column} END`;
	function requireSmall(row: object | null): void {
		if (row && Object.values(row).some((value) => value === "\0"))
			throw new Error("Protection source scalar exceeds row budget");
	}
	async function rawPage(
		source: Exclude<ProtectionSource, "receipt">,
		ids: readonly string[],
		deadline: number,
		signal?: AbortSignal,
	): Promise<Map<string, RawRow>> {
		if (ids.length > PAGE || ids.some((id) => !validText(id)))
			throw new Error("Invalid protection source page");
		const rows = new Map<string, RawRow>();
		for (let offset = 0; offset < ids.length; offset += FACT_BATCH) {
			check(deadline, signal);
			const batch = ids.slice(offset, offset + FACT_BATCH);
			const placeholders = batch.map(() => "?").join(",");
			const projection =
				source === "registry"
					? `SELECT id, ${smallText("device_id", 256)} AS deviceId,
				${smallText("worktree_path")} AS path, ${smallText("repository_key")} AS repositoryKey,
				${smallText("scope_project_id")} AS scopeProjectId, ${smallText("state", 256)} AS state
				FROM narrator_worktree_resources`
					: `SELECT id, ${smallText("cwd")} AS cwd,
				${smallText("default_device_id", 256)} AS default_device_id, workspace_revision,
				CASE WHEN length(cast(workspace_context AS blob)) <= ${MAX_ROW_BYTES} THEN workspace_context END AS context,
				length(cast(workspace_context AS blob)) AS context_bytes FROM narrators`;
			for (const row of await readRows<RawRow>(
				`${projection} WHERE id IN (${placeholders}) LIMIT ${FACT_BATCH}`,
				batch,
				deadline,
				signal,
				FACT_BATCH,
			))
				rows.set(row.id, row);
			if (offset + FACT_BATCH < ids.length) await tick();
		}
		return rows;
	}
	async function rawFacts(
		states: readonly { source: ProtectionSource; id: string }[],
		deadline: number,
		signal?: AbortSignal,
	) {
		const facts = new Map<string, RawRow>();
		for (const source of ["narrator", "registry"] as const) {
			const ids = states.filter((state) => state.source === source).map((state) => state.id);
			for (const [id, row] of await rawPage(source, ids, deadline, signal))
				facts.set(`${source}\0${id}`, row);
		}
		return facts;
	}
	function rawClaims(source: ProtectionSource, raw: RawRow | undefined): ResourceClaim[] {
		if (source === "receipt" || !raw) return [];
		if (source === "registry") {
			requireSmall(raw);
			return [{ kind: "registry", ...(raw as Omit<ResourceClaim, "kind">) }];
		}
		const row = raw as NarratorRawRow;
		requireSmall(row);
		if ((row.context_bytes ?? 0) > MAX_ROW_BYTES)
			throw new Error("Workspace context exceeds row budget");
		const context = row.context === null ? null : JSON.parse(row.context);
		const contextCwd = context?.cwd ?? null;
		const contextDevice = context?.deviceId ?? null;
		for (const device of [row.default_device_id, contextDevice])
			if (device !== null && !validText(device, 256))
				throw new Error("Legacy claim device is unverifiable");
		for (const path of [row.cwd, contextCwd])
			if (path !== null && !validText(path)) throw new Error("Legacy claim cwd is unverifiable");
		if (contextCwd && !contextDevice && row.default_device_id && row.default_device_id !== "local")
			throw new Error("Legacy context device is unverifiable");
		const deviceId = contextDevice ?? row.default_device_id ?? "local";
		// Modern switches commit cwd/context together. The older SwitchDevice left
		// an absolute host cwd untouched while committing a different remote context;
		// require that inconsistent pair AND matching explicit remote devices before
		// retaining its local owner. Absolute syntax alone never proves local ownership.
		const legacyHostCwd =
			row.cwd !== null &&
			isAbsolute(row.cwd) &&
			contextCwd !== null &&
			row.cwd !== contextCwd &&
			contextDevice !== null &&
			contextDevice !== "local" &&
			row.default_device_id === contextDevice;
		const rawDevice = legacyHostCwd ? "local" : deviceId;
		const base = {
			kind: "narrator" as const,
			id: row.id,
			revision: row.workspace_revision,
		};
		const claims: ResourceClaim[] = [];
		if (row.cwd)
			claims.push({
				...base,
				path: rawDevice === "local" ? localPathSemantics.resolve(process.cwd(), row.cwd) : row.cwd,
				deviceId: rawDevice,
			});
		if (contextCwd) {
			const repositoryKey = context?.git?.repositoryKey;
			if (repositoryKey != null && !validText(repositoryKey))
				throw new Error("Invalid repository key");
			claims.push({
				...base,
				deviceId,
				path:
					deviceId === "local" ? localPathSemantics.resolve(process.cwd(), contextCwd) : contextCwd,
				...(repositoryKey ? { repositoryKey } : {}),
			});
		}
		return claims;
	}

	async function indexedPath(
		claim: ResourceClaim,
		path: string | undefined,
		deviceId: string,
		deadline: number,
		signal?: AbortSignal,
	): Promise<IndexedClaim> {
		if (!validText(deviceId, 256)) throw new Error("Invalid resource device");
		if (!path) return { claim, canonicalPath: null, deviceId, alias: 0 };
		if (!validText(path)) throw new Error("Invalid resource path");
		if (deviceId !== "local") return { claim, canonicalPath: path, deviceId, alias: 0 };
		assertOpen();
		const canonicalPath = await bounded(
			track(pending, canonicalProtectionPath(path)),
			deadline,
			signal,
		);
		assertOpen();
		check(deadline, signal);
		const metadata = await bounded(
			track(
				pending,
				lstat(path).catch((error) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				}),
			),
			deadline,
			signal,
		);
		return {
			claim,
			canonicalPath,
			deviceId,
			alias:
				canonicalPath !== localPathSemantics.identityKey(path) || metadata?.isSymbolicLink()
					? 1
					: 0,
		};
	}
	async function indexed(
		claim: ResourceClaim,
		deadline: number,
		signal?: AbortSignal,
	): Promise<IndexedClaim[]> {
		if (Buffer.byteLength(JSON.stringify(claim)) > MAX_ROW_BYTES)
			throw new Error("Claim exceeds row budget");
		const { shadowKey, ...direct } = claim;
		const rows: IndexedClaim[] = [];
		if (shadowKey) {
			const parts = shadowKey.split("\0");
			const [deviceId, logicalPath] = parts;
			if (
				parts.length !== 2 ||
				!deviceId ||
				!logicalPath ||
				(deviceId === "local" && !isAbsolute(logicalPath))
			)
				throw new Error("Invalid shadow reference");
			// Snapshot identity validates remote absolute grammar without resolving it on the host.
			treeSnapshotKey(deviceId, logicalPath);
			const reference = { ...claim, path: undefined };
			const logical = await indexedPath(reference, logicalPath, deviceId, deadline, signal);
			const physical = await indexedPath(
				reference,
				treeSnapshotPhysicalDir(deviceId, logicalPath),
				deviceId,
				deadline,
				signal,
			);
			rows.push({
				...physical,
				shadowKey: treeSnapshotKey(deviceId, logical.canonicalPath ?? logicalPath),
				alias: logical.alias || physical.alias,
			});
		}
		if (claim.path || !shadowKey)
			rows.push(await indexedPath(direct, claim.path, claim.deviceId ?? "local", deadline, signal));
		return rows;
	}

	function changedSource(source: ProtectionSource) {
		database
			.query(
				"UPDATE resource_protection_sources SET revision = revision + 1 WHERE source = ? AND source_id = ''",
			)
			.run(source);
	}
	function save(
		source: ProtectionSource,
		id: string,
		revision: number,
		rows: IndexedClaim[],
	): boolean {
		assertOpen();
		return database.transaction(() => {
			const state = database
				.query(
					"SELECT revision, dirty FROM resource_protection_sources WHERE source = ? AND source_id = ?",
				)
				.get(source, id) as { revision: number; dirty: number } | null;
			if (!state || state.revision !== revision) return false;
			const old = database
				.query(
					"SELECT slot, device_id, canonical_path, shadow_key, alias_sensitive, claim_json FROM resource_protection_paths WHERE source = ? AND source_id = ? ORDER BY slot LIMIT ?",
				)
				.all(source, id, PAGE + 1) as {
				slot: number;
				device_id: string;
				canonical_path: string | null;
				shadow_key: string | null;
				alias_sensitive: number;
				claim_json: string;
			}[];
			const unchanged =
				old.length === rows.length &&
				rows.every(
					(row, i) =>
						old[i]?.slot === (row.shadowKey ? -1 : i) &&
						old[i]?.device_id === row.deviceId &&
						old[i]?.canonical_path === row.canonicalPath &&
						old[i]?.shadow_key === (row.shadowKey ?? null) &&
						old[i]?.alias_sensitive === row.alias &&
						old[i]?.claim_json === (row.claimJson ?? JSON.stringify(row.claim)),
				);
			if (!state.dirty && unchanged) return true;
			database
				.query(
					"UPDATE resource_protection_sources SET dirty = 0 WHERE source = ? AND source_id = ?",
				)
				.run(source, id);
			changedSource(source);
			if (unchanged) return true;
			database
				.query("DELETE FROM resource_protection_paths WHERE source = ? AND source_id = ?")
				.run(source, id);
			for (const [slot, row] of rows.entries())
				database
					.query(
						`INSERT INTO resource_protection_paths
				(source, source_id, slot, device_id, canonical_path, repository_key, shadow_key, scope_project_id, alias_sensitive, claim_json)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
					)
					.run(
						source,
						id,
						row.shadowKey ? -1 : slot,
						row.deviceId,
						row.canonicalPath,
						row.claim.repositoryKey ?? null,
						row.shadowKey ?? null,
						row.claim.scopeProjectId ?? null,
						row.alias,
						row.claimJson ?? JSON.stringify(row.claim),
					);
			return true;
		})();
	}

	async function readReceipt(
		filePath: string,
		deadline: number,
		signal?: AbortSignal,
	): Promise<ResourceClaim | null | false> {
		check(deadline, signal);
		let file: FileHandle;
		try {
			file = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		try {
			check(deadline, signal);
			const before = await file.stat();
			check(deadline, signal);
			if (!before.isFile() || before.size > MAX_RECEIPT_BYTES)
				throw new Error("Receipt exceeds row budget");
			const buffer = Buffer.alloc(MAX_RECEIPT_BYTES + 1);
			const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
			check(deadline, signal);
			const after = await file.stat();
			check(deadline, signal);
			if (
				bytesRead > MAX_RECEIPT_BYTES ||
				before.size !== after.size ||
				before.mtimeMs !== after.mtimeMs ||
				before.ctimeMs !== after.ctimeMs
			)
				throw new Error("Receipt changed while reading");
			const record: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
			if (
				!record ||
				typeof record !== "object" ||
				Array.isArray(record) ||
				Object.hasOwn(record, "__proto__") ||
				Object.hasOwn(record, "version")
			)
				throw new Error("Invalid receipt");
			// An explicit no-dispatch result is durable retry metadata, not a claim.
			// Its invalid original destination need not be canonicalizable.
			if (!worktreeReceiptHasResourceEffect(record)) return false;
			return receiptClaim(record, filePath);
		} finally {
			await file.close();
		}
	}

	/** Register a durable retry before consuming the current directory entry. */
	function registerReceipt(filePath: string): number | null {
		return database.transaction(() => {
			const state = database
				.query(
					"SELECT revision, dirty FROM resource_protection_sources WHERE source = 'receipt' AND source_id = ?",
				)
				.get(filePath) as { revision: number; dirty: number } | null;
			if (state && !state.dirty) return null;
			database
				.query(
					`INSERT INTO resource_protection_sources (source, source_id)
			VALUES ('receipt', ?) ON CONFLICT DO NOTHING`,
				)
				.run(filePath);
			return state?.revision ?? 1;
		})();
	}
	/** Legacy files are imported once. Existing pins never follow later journal rewrites/deletes. */
	async function importReceipt(
		filePath: string,
		revision: number,
		deadline: number,
		signal?: AbortSignal,
	) {
		try {
			const claim = await readReceipt(filePath, deadline, signal);
			if (claim === null) throw new Error("Legacy receipt disappeared before import");
			save(
				"receipt",
				filePath,
				revision,
				claim === false ? [] : await indexed(claim, deadline, signal),
			);
		} catch {
			check(deadline, signal); // Retry bad finals after reaching EOF, without starving later files.
		}
	}
	/** Rebuild derived identities from durable pins, never from mutable journal files. */
	async function reprojectReceiptPins(
		progress: ReceiptProjectionProgress,
		initialCursor: string,
		deadline: number,
		signal?: AbortSignal,
	) {
		let expectedCursor = initialCursor;
		const advance = (state: { source_id: string; revision: number; dirty: number }) => {
			const cursor =
				receiptProjectionPrefix + JSON.stringify({ ...progress, after: state.source_id });
			const result = database
				.query(
					`UPDATE resource_protection_sources
				SET cursor = ?, revision = revision + 1
				WHERE source = 'receipt' AND source_id = '' AND cursor = ? AND complete = 0
				AND EXISTS (SELECT 1 FROM resource_protection_sources
					WHERE source = 'receipt' AND source_id = ? AND revision = ? AND dirty = ?)`,
				)
				.run(cursor, expectedCursor, state.source_id, state.revision, state.dirty);
			if (result.changes !== 1) throw new Error("Receipt projection cursor or pin changed");
			expectedCursor = cursor;
		};
		const states = database
			.query(
				`SELECT source_id, revision, dirty FROM resource_protection_sources
			WHERE source = 'receipt' AND source_id > ? ORDER BY source_id LIMIT ?`,
			)
			.all(progress.after, PAGE) as { source_id: string; revision: number; dirty: number }[];
		for (const state of states) {
			check(deadline, signal);
			if (state.dirty) {
				// Keep the import retry pending, but commit this skipped prefix as well.
				progress.complete = 0;
				advance(state);
				continue;
			}
			const saved = database
				.query(
					`SELECT ${smallText("claim_json", MAX_ROW_BYTES)} AS claim_json,
				${smallText("device_id", 256)} AS device_id, ${smallText("canonical_path")} AS canonical_path
				FROM resource_protection_paths WHERE source = 'receipt' AND source_id = ?
				ORDER BY slot LIMIT ?`,
				)
				.all(state.source_id, PAGE + 1) as {
				claim_json: string;
				device_id: string;
				canonical_path: string | null;
			}[];
			if (saved.length > PAGE) throw new Error("Receipt projection exceeds row budget");
			const rows: IndexedClaim[] = [];
			const claims = new Map<string, ResourceClaim>();
			for (const entry of saved) {
				requireSmall(entry);
				if (claims.has(entry.claim_json)) continue;
				const claim = JSON.parse(entry.claim_json) as ResourceClaim;
				if (claim?.kind !== "receipt" || claim.id !== state.source_id)
					throw new Error("Invalid persisted receipt claim");
				claims.set(entry.claim_json, claim);
				rows.push(
					...(await indexed(claim, deadline, signal)).map((row) => ({
						...row,
						claimJson: entry.claim_json,
					})),
				);
			}
			for (const entry of saved) {
				const claim = claims.get(entry.claim_json);
				if (
					!claim?.shadowKey ||
					entry.canonical_path === null ||
					rows.some(
						(row) => row.deviceId === entry.device_id && row.canonicalPath === entry.canonical_path,
					)
				)
					continue;
				// A receipt is immutable historical evidence. Its v1 physical hash may
				// differ from the corrected logical key; retain that old footprint as a
				// direct path alongside the original shadow claim, never a second shadow slot.
				const footprint = {
					...claim,
					shadowKey: undefined,
					deviceId: entry.device_id,
					path: entry.canonical_path,
				};
				rows.push(...(await indexed(footprint, deadline, signal)));
			}
			if (!save("receipt", state.source_id, state.revision, rows))
				throw new Error("Receipt pin changed during projection");
			// Save/CAS stays per pin. A cursor failure may repeat this pin, never undo it;
			// an interrupted page must not repeat its already-committed expensive prefix.
			advance({ ...state, dirty: 0 });
		}
		check(deadline, signal);
		if (states.length < PAGE) {
			const result = database
				.query(
					`UPDATE resource_protection_sources
				SET cursor = ?, complete = ?, revision = revision + 1
				WHERE source = 'receipt' AND source_id = '' AND cursor = ? AND complete = 0`,
				)
				.run(progress.cursor, progress.complete, expectedCursor);
			if (result.changes !== 1) throw new Error("Receipt projection cursor changed");
		}
	}
	async function runLegacyImport(deadline: number, signal?: AbortSignal) {
		const progress =
			(
				await readRows<{ cursor: string | null; complete: number }>(
					"SELECT cursor, complete FROM resource_protection_sources WHERE source = 'receipt' AND source_id = ''",
					[],
					deadline,
					signal,
				)
			)[0] ?? null;
		if (!progress) throw new Error("Protection triggers not installed");
		if (progress.cursor?.startsWith(receiptProjectionPrefix)) {
			await reprojectReceiptPins(
				JSON.parse(progress.cursor.slice(receiptProjectionPrefix.length)),
				progress.cursor,
				deadline,
				signal,
			);
			return;
		}
		if (progress.complete) return;
		if (progress.cursor !== "eof") {
			if (!receiptEntries) {
				const metadata = await lstat(receiptDirectory).catch((error) => {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
					throw error;
				});
				check(deadline, signal);
				if (metadata && (!metadata.isDirectory() || metadata.isSymbolicLink()))
					throw new Error("Unsafe receipt directory");
				if (metadata) receiptEntries = await opendir(receiptDirectory);
			}
			for (let count = 0; count < PAGE; count++) {
				check(deadline, signal);
				if (receiptEntry === undefined) {
					try {
						receiptEntry = receiptEntries ? await receiptEntries.read() : null;
						check(deadline, signal);
					} catch (error) {
						const entries = receiptEntries;
						receiptEntries = undefined;
						receiptEntry = undefined;
						await entries?.close().catch(() => {});
						throw error;
					}
				}
				check(deadline, signal);
				if (!receiptEntry) {
					const entries = receiptEntries;
					receiptEntries = undefined;
					await entries?.close();
					check(deadline, signal);
					database
						.query(
							"UPDATE resource_protection_sources SET cursor = 'eof' WHERE source = 'receipt' AND source_id = ''",
						)
						.run();
					receiptEntry = undefined;
					break;
				}
				if (PENDING_RECEIPT.test(receiptEntry.name)) {
					receiptEntry = undefined;
					continue;
				}
				const filePath = join(receiptDirectory, receiptEntry.name);
				const revision = registerReceipt(filePath);
				receiptEntry = undefined;
				if (revision !== null) await importReceipt(filePath, revision, deadline, signal);
			}
			// Keep the directory handle across bounded batches; restart safely skips imported rows.
			return;
		}
		const failed = await readRows<{ source_id: string }>(
			`SELECT source_id FROM resource_protection_sources
			WHERE dirty = 1 AND source = 'receipt' AND source_id > ? ORDER BY source_id LIMIT ?`,
			[receiptRetryCursor, PAGE],
			deadline,
			signal,
		);
		if (!failed.length) receiptRetryCursor = "";
		for (const row of failed) {
			check(deadline, signal);
			try {
				const revision = registerReceipt(row.source_id);
				if (revision !== null) await importReceipt(row.source_id, revision, deadline, signal);
			} finally {
				receiptRetryCursor = row.source_id;
			}
		}
		database
			.query(
				`UPDATE resource_protection_sources SET complete = 1, revision = revision + 1
			WHERE source = 'receipt' AND source_id = '' AND complete = 0
			AND NOT EXISTS (SELECT 1 FROM resource_protection_sources
				WHERE dirty = 1 AND source = 'receipt' AND source_id != '' LIMIT 1)`,
			)
			.run();
	}

	async function importLegacyReceipts(deadline: number, signal?: AbortSignal) {
		// A timed-out filesystem operation (including close) still owns its handles until it settles.
		// Pause only legacy import instead of reopening it or blocking the three business sources.
		if (receiptImport) return;
		assertOpen();
		const work = track(pending, runLegacyImport(deadline, signal));
		receiptImport = work;
		void work
			.finally(() => {
				if (receiptImport === work) receiptImport = undefined;
			})
			.catch(() => {});
		await bounded(work, deadline, signal);
	}

	async function maintain(
		deadline = performance.now() + 1000,
		signal?: AbortSignal,
	): Promise<void> {
		check(deadline, signal);
		purgeRemovedChapterSource();
		const progressRows = await readRows<{
			source: ProtectionSource;
			cursor: string | null;
			complete: number;
		}>(
			`SELECT source, cursor, complete FROM resource_protection_sources
			WHERE source IN ('narrator', 'registry', 'receipt') AND source_id = '' ORDER BY source`,
			[],
			deadline,
			signal,
			protectionSources.length,
		);
		if (protectionSources.some((source) => !progressRows.some((row) => row.source === source)))
			throw new Error("Protection triggers not installed");
		for (const progress of progressRows) {
			check(deadline, signal);
			const { source } = progress;
			if (source === "receipt" || progress.complete) continue;
			const ids = await readRows<{ id: string }>(
				`SELECT id FROM ${protectionTables[source].table} WHERE id > ? ORDER BY id LIMIT ?`,
				[progress.cursor ?? "", PAGE],
				deadline,
				signal,
			);
			database.transaction(() => {
				for (const { id } of ids)
					database
						.query(
							`INSERT INTO resource_protection_sources (source, source_id)
					VALUES (?, ?) ON CONFLICT(source, source_id) DO UPDATE
					SET revision = revision + 1, dirty = 1`,
						)
						.run(source, id);
				database
					.query(
						"UPDATE resource_protection_sources SET cursor = ?, complete = ?, revision = revision + 1 WHERE source = ? AND source_id = ''",
					)
					.run(ids.at(-1)?.id ?? progress.cursor, ids.length < PAGE ? 1 : 0, source);
			})();
			await tick();
		}
		const dirty = await readRows<SourceState>(
			`SELECT source, source_id, revision FROM resource_protection_sources
			WHERE dirty = 1 AND source_id != '' AND source != 'receipt' AND (source, source_id) > (?, ?)
			ORDER BY source, source_id LIMIT ?`,
			[...dirtyCursor, PAGE],
			deadline,
			signal,
		);
		if (!dirty.length) dirtyCursor = ["", ""];
		const facts = await rawFacts(
			dirty.map((state) => ({ source: state.source, id: state.source_id })),
			deadline,
			signal,
		);
		let processed = 0;
		for (const state of dirty) {
			check(deadline, signal);
			try {
				save(
					state.source,
					state.source_id,
					state.revision,
					(
						await Promise.all(
							rawClaims(state.source, facts.get(`${state.source}\0${state.source_id}`)).map(
								(claim) => indexed(claim, deadline, signal),
							),
						)
					).flat(),
				);
			} catch {
				check(deadline, signal); /* Keep invalid facts dirty and fail closed on reads. */
			} finally {
				dirtyCursor = [state.source, state.source_id];
			}
			if (++processed % 4 === 0) await tick();
		}
		assertOpen();
		check(deadline, signal);
		// Pending imports still read their latest cursor inside the receiptImport single flight.
		if (!progressRows.some((row) => row.source === "receipt" && row.complete))
			await importLegacyReceipts(deadline, signal);
	}

	function pathQueries(
		target: LifecycleTarget,
	): { clause: string; values: ReadBind[]; pathOrder?: boolean }[] {
		const device = target.deviceId ?? "local";
		const queries: { clause: string; values: ReadBind[]; pathOrder?: boolean }[] = [];
		if (target.scopeProjectId)
			queries.push({ clause: "scope_project_id = ?", values: [target.scopeProjectId] });
		if (target.shadowKey) queries.push({ clause: "shadow_key = ?", values: [target.shadowKey] });
		if (target.repositoryKey)
			queries.push({
				clause: "device_id = ? AND repository_key = ?",
				values: [device, target.repositoryKey],
			});
		if (target.path) {
			const separator = device === "local" && process.platform === "win32" ? "\\" : "/";
			let path = target.path;
			for (let depth = 0; depth < 65; depth++) {
				queries.push({ clause: "device_id = ? AND canonical_path = ?", values: [device, path] });
				const parent = localPathSemantics.identityKey(dirname(path));
				if (parent === path) break;
				if (depth === 64) throw new Error("Target ancestry exceeds budget");
				path = parent;
			}
			const prefix = target.path.endsWith(separator) ? target.path : target.path + separator;
			queries.push({
				clause: "device_id = ? AND canonical_path >= ? AND canonical_path < ?",
				values: [
					device,
					prefix,
					prefix.slice(0, -1) + String.fromCharCode(separator.charCodeAt(0) + 1),
				],
				pathOrder: true,
			});
		}
		return queries;
	}
	function matches(targets: readonly LifecycleTarget[], row: IndexedClaim): boolean {
		return targets.some((target) => {
			if (target.scopeProjectId && target.scopeProjectId === row.claim.scopeProjectId) return true;
			if (target.shadowKey && target.shadowKey === row.shadowKey) return true;
			if ((target.deviceId ?? "local") !== row.deviceId) return false;
			if (target.repositoryKey && target.repositoryKey === row.claim.repositoryKey) return true;
			const a = target.path,
				b = row.canonicalPath;
			return !!(
				a &&
				b &&
				(row.deviceId === "local"
					? localPathSemantics.contains(a, b) || localPathSemantics.contains(b, a)
					: a === b ||
						a.startsWith(b.endsWith("/") ? b : `${b}/`) ||
						b.startsWith(a.endsWith("/") ? a : `${a}/`))
			);
		});
	}

	async function read(
		targets: readonly LifecycleTarget[],
		deadline: number,
		signal?: AbortSignal,
		includeLegacyReceipts = true,
	): Promise<{ complete: boolean; claims: AsyncIterable<ResourceClaim> }> {
		const empty = async function* () {};
		check(deadline, signal);
		const sources = includeLegacyReceipts
			? protectionSources
			: protectionSources.filter((source) => source !== "receipt");
		const sourceFilter = `source IN (${sources.map(() => "?").join(", ")})`;
		const progress = await readRows<{ source: ProtectionSource; complete: number }>(
			`SELECT source, complete FROM resource_protection_sources WHERE ${sourceFilter} AND source_id = ''`,
			sources,
			deadline,
			signal,
		);
		if (progress.length !== sources.length) return { complete: false, claims: empty() };
		if (progress.some((state) => state.source === "receipt" && !state.complete))
			return { complete: false, claims: empty() };
		const bootstrapOverlay: { source: Exclude<ProtectionSource, "receipt">; id: string }[] = [];
		// Small fresh databases can be proved completely in memory, without mutating bootstrap state.
		// LIMIT n+1 is a completeness proof, never a truncated inventory interpreted as empty.
		for (const state of progress) {
			if (state.complete || state.source === "receipt") continue;
			const ids = await readRows<{ id: string }>(
				`SELECT id FROM ${protectionTables[state.source].table} ORDER BY id LIMIT ?`,
				[PAGE + 1],
				deadline,
				signal,
			);
			if (ids.length > PAGE) return { complete: false, claims: empty() };
			for (const { id } of ids) bootstrapOverlay.push({ source: state.source, id });
		}
		const version = async () =>
			JSON.stringify(
				await readRows<{ source: string; revision: number }>(
					`SELECT source, revision FROM resource_protection_sources WHERE ${sourceFilter} AND source_id = '' ORDER BY source`,
					sources,
					deadline,
					signal,
				),
			);
		const initialVersion = await version();
		const bootstrapKeys = new Set(bootstrapOverlay.map(({ source, id }) => `${source}\0${id}`));
		const rebuildingSources = new Set(
			progress.filter((state) => !state.complete).map((state) => state.source),
		);
		// LIMIT is applied to raw indexed candidates, never after a dirty-row anti-join.
		const candidateKey = (row: PathRow) => `${row.source}\0${row.source_id}\0${row.slot}`;
		async function candidateFacts(rows: readonly PathRow[]) {
			const facts = new Map<string, CandidateFact>();
			if (rows.length > PAGE) throw new Error("Protection candidate page exceeds budget");
			for (let offset = 0; offset < rows.length; offset += FACT_BATCH) {
				const batch = rows.slice(offset, offset + FACT_BATCH);
				if (
					batch.some(
						(row) =>
							!validText(row.source_id) ||
							!protectionSources.includes(row.source) ||
							!Number.isSafeInteger(row.slot),
					)
				)
					throw new Error("Invalid protection candidate key");
				const saved = await readRows<CandidateFact>(
					`WITH requested(source, source_id, slot) AS (VALUES ${batch.map(() => "(?, ?, ?)").join(",")})
					SELECT r.source, r.source_id, r.slot, p.slot AS saved_slot,
					${smallText("p.claim_json", MAX_ROW_BYTES)} AS claim_json, s.dirty
					FROM requested r LEFT JOIN resource_protection_paths p
					ON p.source = r.source AND p.source_id = r.source_id AND p.slot = r.slot
					LEFT JOIN resource_protection_sources s ON s.source = r.source AND s.source_id = r.source_id
					LIMIT ${FACT_BATCH}`,
					batch.flatMap((row) => [row.source, row.source_id, row.slot]),
					deadline,
					signal,
					FACT_BATCH,
				);
				if (saved.length !== batch.length) throw new Error("Protection candidate facts incomplete");
				for (const fact of saved) facts.set(candidateKey(fact), fact);
				if (offset + FACT_BATCH < rows.length) await tick();
			}
			return facts;
		}
		function candidateClaim(
			row: PathRow,
			facts: ReadonlyMap<string, CandidateFact>,
		): ResourceClaim | null {
			const saved = facts.get(candidateKey(row));
			if (!saved) throw new Error("Protection candidate facts incomplete");
			if (
				row.source === "receipt"
					? !includeLegacyReceipts
					: rebuildingSources.has(row.source) || !!saved.dirty
			)
				return null;
			if (saved.saved_slot === null || saved.claim_json === null)
				throw new Error("Protection candidate disappeared");
			requireSmall(saved);
			return JSON.parse(saved.claim_json) as ResourceClaim;
		}
		async function* claims(): AsyncGenerator<ResourceClaim> {
			const bootstrapFacts = await rawFacts(bootstrapOverlay, deadline, signal);
			let processed = 0;
			for (const { source, id } of bootstrapOverlay) {
				check(deadline, signal);
				for (const claim of rawClaims(source, bootstrapFacts.get(`${source}\0${id}`)))
					for (const row of await indexed(claim, deadline, signal))
						if (matches(targets, row)) yield row.claim;
				if (++processed % 4 === 0) await tick();
			}
			const seen = new Set<string>();
			for (const target of targets)
				for (const query of pathQueries(target)) {
					const order = query.pathOrder
						? "canonical_path, source, source_id, slot"
						: "source, source_id, slot";
					let cursor: ReadBind[] = query.pathOrder ? ["", "", "", -1] : ["", "", -1];
					const cursorParameters = query.pathOrder ? "?, ?, ?, ?" : "?, ?, ?";
					while (true) {
						check(deadline, signal);
						const rows = await readRows<PathRow>(
							`SELECT source, source_id, slot, canonical_path FROM resource_protection_paths
						WHERE ${query.clause}
						AND (${order}) > (${cursorParameters}) ORDER BY ${order} LIMIT ?`,
							[...query.values, ...cursor, PAGE],
							deadline,
							signal,
						);
						const facts = await candidateFacts(rows);
						for (const row of rows) {
							check(deadline, signal);
							if (++processed % 4 === 0) await tick();
							const key = candidateKey(row);
							if (!seen.has(key)) {
								const claim = candidateClaim(row, facts);
								if (!claim) continue;
								seen.add(key);
								if (row.slot >= 0 && claim.shadowKey) {
									for (const projection of await indexed(claim, deadline, signal))
										if (matches(targets, projection)) yield projection.claim;
								} else yield claim;
							}
						}
						if (rows.length < PAGE) break;
						const last = rows.at(-1);
						if (!last) break;
						if (query.pathOrder && last.canonical_path == null)
							throw new Error("Unverifiable path-range cursor");
						cursor = query.pathOrder
							? [last.canonical_path ?? "", last.source, last.source_id, last.slot]
							: [last.source, last.source_id, last.slot];
						await tick();
					}
				}
			// Raw-PK overlay: never repair the database from the guard's read path.
			let cursor: [string, string] = ["", ""];
			while (true) {
				check(deadline, signal);
				const states = await readRows<SourceState>(
					`SELECT source, source_id, revision FROM resource_protection_sources
					WHERE dirty = 1 AND source IN ('narrator', 'registry') AND source_id != '' AND (source, source_id) > (?, ?) ORDER BY source, source_id LIMIT ?`,
					[...cursor, PAGE],
					deadline,
					signal,
				);
				const facts = await rawFacts(
					states.map((state) => ({ source: state.source, id: state.source_id })),
					deadline,
					signal,
				);
				for (const state of states) {
					check(deadline, signal);
					if (++processed % 4 === 0) await tick();
					if (bootstrapKeys.has(`${state.source}\0${state.source_id}`)) continue;
					for (const claim of rawClaims(
						state.source,
						facts.get(`${state.source}\0${state.source_id}`),
					))
						for (const row of await indexed(claim, deadline, signal))
							if (matches(targets, row)) yield row.claim;
				}
				if (states.length < PAGE) break;
				const last = states.at(-1);
				if (!last) break;
				cursor = [last.source, last.source_id];
				await tick();
			}
			let aliasCursor: [string, string, number] = ["", "", -1];
			while (true) {
				check(deadline, signal);
				const rows = await readRows<PathRow>(
					`SELECT source, source_id, slot, canonical_path FROM resource_protection_paths
					WHERE alias_sensitive = 1
					AND (source, source_id, slot) > (?, ?, ?) ORDER BY source, source_id, slot LIMIT ?`,
					[...aliasCursor, PAGE],
					deadline,
					signal,
				);
				const facts = await candidateFacts(rows);
				for (const row of rows) {
					check(deadline, signal);
					if (++processed % 4 === 0) await tick();
					const claim = candidateClaim(row, facts);
					if (!claim) continue;
					for (const projection of await indexed(claim, deadline, signal))
						if (matches(targets, projection)) yield projection.claim;
				}
				if (rows.length < PAGE) break;
				const last = rows.at(-1);
				if (!last) break;
				aliasCursor = [last.source, last.source_id, last.slot];
				await tick();
			}
			check(deadline, signal);
			if ((await version()) !== initialVersion)
				throw new Error("Protection facts changed during inspection");
		}
		return { complete: true, claims: claims() };
	}

	function stop(options: { deadlineAt?: number } = {}): Promise<void> {
		stopped = true;
		controller.abort(new ProtectionIndexStoppedError());
		draining ??= (async () => {
			// Bounded callers may have returned while receipt FS and canonicalization still run.
			while (pending.size) await Promise.allSettled([...pending]);
			const entries = receiptEntries;
			receiptEntries = undefined;
			receiptEntry = undefined;
			if (entries) await track(pending, entries.close());
		})();
		return waitForShutdown(
			draining,
			options.deadlineAt ?? Date.now() + DEFAULT_SHUTDOWN_TIMEOUT_MS,
		);
	}
	return {
		read: (
			targets: readonly LifecycleTarget[],
			deadline: number,
			signal?: AbortSignal,
			includeLegacyReceipts = true,
		) =>
			owned(async (ownedSignal) => {
				const result = await read(targets, deadline, ownedSignal, includeLegacyReceipts);
				return {
					complete: result.complete,
					claims: {
						[Symbol.asyncIterator]() {
							const iterator = result.claims[Symbol.asyncIterator]();
							return {
								next: () => owned(() => iterator.next(), ownedSignal),
								return: () =>
									iterator.return?.() ?? Promise.resolve({ done: true as const, value: undefined }),
							};
						},
					},
				};
			}, signal),
		maintain: (deadline = performance.now() + 1000, signal?: AbortSignal) =>
			owned((ownedSignal) => maintain(deadline, ownedSignal), signal),
		stop,
		getShutdownSnapshot: () => ({
			stopped,
			pendingTasks: pending.size,
			pendingReceiptImports: receiptImport ? 1 : 0,
		}),
	};
}

const maintenance = hotSafe("resource-protection-index-maintenance", () => ({
	timer: undefined as ReturnType<typeof setTimeout> | undefined,
	stopped: false,
	pending: new Set<Promise<unknown>>(),
	index: undefined as ReturnType<typeof createResourceProtectionIndex> | undefined,
}));
// A hot reload can retain the previous timer-only state shape.
maintenance.pending ??= new Set();
maintenance.stopped ??= false;
async function productionIndex() {
	if (maintenance.stopped) throw new ProtectionIndexStoppedError();
	if (maintenance.index) return maintenance.index;
	const { sqlite } = await import("../db");
	const { narraforkDir } = await import("../lib/settings");
	if (maintenance.stopped) throw new ProtectionIndexStoppedError();
	maintenance.index ??= createResourceProtectionIndex(
		sqlite,
		join(narraforkDir, "worktree-requests"),
	);
	return maintenance.index;
}
let lastWarning = -Infinity;
let suppressedWarnings = 0;
async function warnUnavailable(error: unknown): Promise<void> {
	if (
		maintenance.stopped &&
		(error instanceof ProtectionIndexStoppedError ||
			(error instanceof Error &&
				/Protection index (cancelled|budget exceeded)|aborted/i.test(error.message)))
	)
		return;
	if (performance.now() - lastWarning < 60_000) {
		suppressedWarnings++;
		return;
	}
	lastWarning = performance.now();
	const { logger } = await import("../lib/logger");
	logger.warn("Resource protection evidence unavailable", {
		reason: error instanceof Error ? error.message : String(error),
		suppressedWarnings,
	});
	suppressedWarnings = 0;
}
/**
 * The create request a receipt file records, for matching a retirement against the
 * receipt of the resource it retires. Bounded like the index's own receipt read: no
 * symlinks, at most one receipt-sized read, and null for anything unreadable or malformed
 * (which then keeps protecting the path).
 */
export async function readReceiptRequestIdentity(
	filePath: string,
	deadline: number,
): Promise<{ requestId: string; destination: string } | null> {
	if (!isAbsolute(filePath) || filePath.length > 4096 || filePath.includes("\0")) return null;
	let file: FileHandle;
	try {
		file = await bounded(open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW), deadline);
	} catch {
		return null;
	}
	try {
		const stat = await bounded(file.stat(), deadline);
		if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return null;
		const buffer = Buffer.alloc(MAX_RECEIPT_BYTES + 1);
		const { bytesRead } = await bounded(file.read(buffer, 0, buffer.length, 0), deadline);
		if (bytesRead > MAX_RECEIPT_BYTES) return null;
		const record: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
		if (!record || typeof record !== "object" || Array.isArray(record)) return null;
		const { request, destination } = record as { request?: unknown; destination?: unknown };
		const requestId =
			request && typeof request === "object" && !Array.isArray(request)
				? (request as { requestId?: unknown }).requestId
				: undefined;
		return validText(requestId, 256) && validText(destination) ? { requestId, destination } : null;
	} catch {
		return null;
	} finally {
		await file.close().catch(() => {});
	}
}
async function readProductionProtectionClaims(
	targets: readonly LifecycleTarget[],
	deadline: number,
	signal?: AbortSignal,
	includeLegacyReceipts = true,
) {
	try {
		const result = await (
			await productionIndex()
		).read(targets, deadline, signal, includeLegacyReceipts);
		if (!result.complete) await warnUnavailable(new Error("Protection index bootstrap incomplete"));
		return {
			complete: result.complete,
			claims: (async function* () {
				try {
					yield* result.claims;
				} catch (error) {
					await warnUnavailable(error);
					throw error;
				}
			})(),
		};
	} catch (error) {
		await warnUnavailable(error);
		throw error;
	}
}
export function readProtectionClaims(
	targets: readonly LifecycleTarget[],
	deadline: number,
	signal?: AbortSignal,
	includeLegacyReceipts = true,
) {
	if (maintenance.stopped) return Promise.reject(new ProtectionIndexStoppedError());
	return track(
		maintenance.pending,
		readProductionProtectionClaims(targets, deadline, signal, includeLegacyReceipts),
	);
}
export function maintainProtectionIndex(
	deadline = performance.now() + 1000,
	signal?: AbortSignal,
): Promise<void> {
	if (maintenance.stopped) return Promise.reject(new ProtectionIndexStoppedError());
	return track(
		maintenance.pending,
		(async () => {
			try {
				await (await productionIndex()).maintain(deadline, signal);
			} catch (error) {
				await warnUnavailable(error);
				throw error;
			}
		})(),
	);
}
export function startProtectionIndexMaintenance(): void {
	if (maintenance.stopped || maintenance.timer || process.env.NARRAFORK_TEST === "1") return;
	const run = async () => {
		maintenance.timer = undefined;
		if (maintenance.stopped) return;
		try {
			await maintainProtectionIndex();
		} catch {
			/* Backlog or invalid evidence stays dirty; destructive reads fail closed. */
		}
		if (maintenance.stopped) return;
		maintenance.timer = setTimeout(run, 1000);
		maintenance.timer.unref();
	};
	maintenance.timer = setTimeout(run, 0);
	maintenance.timer.unref();
}

/** Permanently close production admission before waiting for its real work to settle. */
export function stopResourceProtectionIndex(options: { deadlineAt?: number } = {}): Promise<void> {
	maintenance.stopped = true;
	clearTimeout(maintenance.timer);
	maintenance.timer = undefined;
	const deadlineAt = options.deadlineAt ?? Date.now() + DEFAULT_SHUTDOWN_TIMEOUT_MS;
	const indexStop = maintenance.index?.stop({ deadlineAt });
	return waitForShutdown(
		(async () => {
			await indexStop;
			while (maintenance.pending.size) await Promise.allSettled([...maintenance.pending]);
		})(),
		deadlineAt,
	);
}
export function getResourceProtectionShutdownSnapshot() {
	const index = maintenance.index?.getShutdownSnapshot();
	return {
		stopped: maintenance.stopped,
		pendingTasks: maintenance.pending.size + (index?.pendingTasks ?? 0),
		pendingReceiptImports: index?.pendingReceiptImports ?? 0,
		maintenanceScheduled: maintenance.timer !== undefined,
	};
}

/** Test fixtures may reopen admission only after the previous owner really drained. */
export async function resetResourceProtectionIndexForTests(
	index?: ReturnType<typeof createResourceProtectionIndex>,
): Promise<void> {
	if (process.env.NARRAFORK_TEST !== "1") throw new Error("Test-only protection index reset");
	await stopResourceProtectionIndex();
	maintenance.index = index;
	maintenance.stopped = false;
}
