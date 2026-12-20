/** SQLite-only durability for the protected removal sequence. The owning service holds the
 * repository lock / lifecycle reservation. All mutations here are short, synchronous and
 * independent of Git, terminals and permission prompts. No authorization is persisted. */
import { createHash } from "node:crypto";
import { TEAM_ISOLATED_WORK_KIND, TEAM_WORK_ITEM_FINISHED_STATES } from "@shared/project-teams";
import { and, eq, getTableColumns, isNull, notExists, type SQLWrapper, sql } from "drizzle-orm";
import { db } from "../db";
import {
	teamWorkItems as items,
	narratorWorktreeRetirements as journal,
	terminalViewState as layouts,
	portAllocations as ports,
	narratorWorktreeResources as resources,
} from "../db/schema";
import { AppError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import { logger } from "../lib/logger";
import type {
	PendingRetirement,
	WorktreeRegistrationSnapshot,
	WorktreeRetirementKey,
	WorktreeRetirementPorts,
} from "./narrator-worktree-service";

const MAX_BYTES = 256 * 1024;
// The service supplies Git evidence after inspect. Reserve its full budget before any cleanup.
const MAX_EVIDENCE_BYTES = 4096;
const MAX_ROWS = 500;
const finished: ReadonlySet<string> = new Set(TEAM_WORK_ITEM_FINISHED_STATES);

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Release = Parameters<WorktreeRetirementPorts["releaseRegistration"]>[0];
type JournalRow = typeof journal.$inferSelect;

// These are the item's version and binding, not a copy of its text, change lists or history.
const version = {
	id: items.id,
	teamId: items.teamId,
	projectId: items.projectId,
	kind: items.kind,
	state: items.state,
	branchName: items.branchName,
	baseRef: items.baseRef,
	headSha: items.headSha,
	workerNarratorId: items.workerNarratorId,
	createdBy: items.createdBy,
	createdAt: items.createdAt,
	updatedAt: items.updatedAt,
};

type Registration = Omit<typeof resources.$inferSelect, "containerConfig"> & {
	containerConfig: string | null;
};
interface Recovery {
	settlingItemId?: string;
	registration: Registration | null;
	ports: (typeof ports.$inferSelect)[];
	layouts: (Omit<typeof layouts.$inferSelect, "panelAssignments"> & {
		panelAssignments: string | null;
	})[];
	items: Pick<typeof items.$inferSelect, keyof typeof version>[];
}

function tooLarge(): never {
	throw new AppError(
		"Worktree recovery data exceeds the 256 KiB or row limit. Reduce the linked resources and preview again.",
		409,
		"WORKTREE_REMOVAL_INVENTORY_LIMIT",
	);
}
function changed(): never {
	throw new AppError("Worktree ownership changed; preview again.", 409, "WORKTREE_REMOVAL_CHANGED");
}
function conflict(): never {
	throw new AppError(
		"The worktree registration or a linked resource has changed. Reconcile the pending removal first.",
		409,
		"WORKTREE_REMOVAL_RECOVERY_CONFLICT",
	);
}
function atPath(worktreePath: string) {
	return and(eq(journal.deviceId, "local"), eq(journal.worktreePath, worktreePath));
}
function resourceAt(worktreePath: string) {
	return and(eq(resources.deviceId, "local"), eq(resources.worktreePath, worktreePath));
}
function snapshot(row: Registration | null): WorktreeRegistrationSnapshot | null {
	if (!row) return null;
	return {
		...row,
		containerConfig: row.containerConfig === null ? null : JSON.parse(row.containerConfig),
	};
}

/** Project only byte lengths first. One legacy panel_assignments alone may be enormous;
 * never select it into JS in order to decide it cannot fit. Both passes share one snapshot. */
function checkBudget(
	tx: Tx,
	table: typeof resources | typeof ports | typeof layouts | typeof items,
	columns: Record<string, SQLWrapper>,
	where: ReturnType<typeof and>,
	remaining: number,
): number {
	const terms = Object.values(columns).map(
		(column) => sql`coalesce(length(cast(${column} as blob)), 0)`,
	);
	const lengths = tx
		.select({ bytes: sql<number>`${sql.join(terms, sql` + `)}` })
		.from(table)
		.where(where)
		.limit(MAX_ROWS + 1)
		.all();
	if (lengths.length > MAX_ROWS) tooLarge();
	for (const row of lengths) {
		remaining -= row.bytes;
		if (remaining < 0) tooLarge();
	}
	return remaining;
}

function capture(tx: Tx, worktreePath: string, settlingItemId?: string) {
	const predicate = resourceAt(worktreePath);
	const registrationColumns = getTableColumns(resources);
	let remaining = checkBudget(
		tx,
		resources,
		registrationColumns,
		predicate,
		MAX_BYTES - MAX_EVIDENCE_BYTES,
	);
	// Preserve serialized columns exactly (including NULL vs JSON null and historical formatting).
	const registration =
		tx
			.select({
				...registrationColumns,
				containerConfig: sql<string | null>`${resources.containerConfig}`,
			})
			.from(resources)
			.where(predicate)
			.limit(1)
			.get() ?? null;
	const data: Recovery = { registration, settlingItemId, ports: [], layouts: [], items: [] };
	if (registration) {
		const byPort = eq(ports.worktreeResourceId, registration.id);
		const byLayout = eq(layouts.worktreeResourceId, registration.id);
		const byItem = eq(items.worktreeResourceId, registration.id);
		remaining = checkBudget(tx, ports, getTableColumns(ports), byPort, remaining);
		remaining = checkBudget(tx, layouts, getTableColumns(layouts), byLayout, remaining);
		checkBudget(tx, items, version, byItem, remaining);
		data.ports = tx.select().from(ports).where(byPort).orderBy(ports.port).limit(MAX_ROWS).all();
		data.layouts = tx
			.select({
				...getTableColumns(layouts),
				panelAssignments: sql<string | null>`${layouts.panelAssignments}`,
			})
			.from(layouts)
			.where(byLayout)
			.orderBy(layouts.id)
			.limit(MAX_ROWS)
			.all();
		data.items = tx
			.select(version)
			.from(items)
			.where(byItem)
			.orderBy(items.id)
			.limit(MAX_ROWS)
			.all();
	}
	const recoveryJson = JSON.stringify(data);
	// Include JSON escapes, key names and row metadata. A digest is never a replacement for
	// the payload: if it cannot be saved in full, reject before the first side effect.
	if (
		Buffer.byteLength(recoveryJson) +
			MAX_EVIDENCE_BYTES +
			Buffer.byteLength(worktreePath) +
			Buffer.byteLength(registration?.repositoryKey ?? "") +
			Buffer.byteLength(registration?.scopeProjectId ?? "") +
			128 >
		MAX_BYTES
	)
		tooLarge();
	return {
		registration: snapshot(registration),
		recoveryJson,
		recoveryDigest: createHash("sha256").update(recoveryJson).digest("hex"),
		unfinishedTeamItem:
			(settlingItemId !== undefined &&
				!data.items.some(
					(item) =>
						item.id === settlingItemId &&
						item.kind === TEAM_ISOLATED_WORK_KIND &&
						item.state === "in_progress",
				)) ||
			data.items.some((item) => item.id !== settlingItemId && !finished.has(item.state)),
	};
}

export function inspectRetirement(worktreePath: string, settlingItemId?: string) {
	return db.transaction(
		(tx) => {
			const pending = !!tx
				.select({ id: journal.operationId })
				.from(journal)
				.where(atPath(worktreePath))
				.limit(1)
				.get();
			const { registration, recoveryDigest, unfinishedTeamItem } = capture(
				tx,
				worktreePath,
				settlingItemId,
			);
			return {
				pending,
				registration: registration ? { ...registration, recoveryDigest, unfinishedTeamItem } : null,
			};
		},
		{ behavior: "deferred" },
	);
}

type Preflight = Parameters<WorktreeRetirementPorts["assertRetirementReady"]>[0];

function assertGeneration(
	expected: Preflight,
	current: ReturnType<typeof inspectRetirement>["registration"],
) {
	if (expected.registrationId === null) {
		if (current || expected.settlingItemId !== undefined) changed();
		return;
	}
	if (
		!current ||
		current.id !== expected.registrationId ||
		current.state !== "ready" ||
		current.recoveryDigest !== expected.recoveryDigest ||
		current.unfinishedTeamItem
	)
		changed();
}

function prepare(input: WorktreeRetirementKey | Release) {
	if (
		Buffer.byteLength(input.evidence) > MAX_EVIDENCE_BYTES ||
		Buffer.byteLength(input.operationId) > 64
	)
		tooLarge();
	return db.transaction((tx) => {
		const release = "registrationId" in input ? input : null;
		const { registration, recoveryJson, recoveryDigest, unfinishedTeamItem } = capture(
			tx,
			input.worktreePath,
			release?.settlingItemId,
		);
		assertGeneration(
			release ?? { worktreePath: input.worktreePath, registrationId: null },
			registration ? { ...registration, recoveryDigest, unfinishedTeamItem } : null,
		);
		if (registration && registration.repositoryKey !== input.repositoryKey) changed();
		const row = {
			operationId: input.operationId,
			deviceId: "local",
			worktreePath: input.worktreePath,
			repositoryKey: input.repositoryKey,
			scopeProjectId: registration?.scopeProjectId ?? null,
			phase: "prepared" as const,
			evidence: input.evidence,
			recoveryJson,
			createdAt: new Date().toISOString(),
		};
		if (
			!tx
				.insert(journal)
				.values(row)
				.onConflictDoNothing()
				.returning({ id: journal.operationId })
				.get()
		)
			conflict();
		if (!registration) return null;
		tx.delete(layouts).where(eq(layouts.worktreeResourceId, registration.id)).run();
		tx.delete(ports).where(eq(ports.worktreeResourceId, registration.id)).run();
		// FK SET NULL detaches exactly the item links covered by the checked digest. The write
		// lock excludes any version/association changes between capture and this deletion.
		const result = tx
			.delete(resources)
			.where(
				and(
					resourceAt(input.worktreePath),
					eq(resources.id, registration.id),
					eq(resources.createRequestId, registration.createRequestId),
					eq(resources.ownershipRevision, registration.ownershipRevision),
					eq(resources.state, registration.state),
				),
			)
			.returning({ id: resources.id })
			.get();
		if (!result) changed();
		return registration;
	});
}

function decode(row: JournalRow): Recovery {
	let data: Recovery;
	try {
		data = JSON.parse(row.recoveryJson);
	} catch {
		conflict();
	}
	if (
		!data ||
		!Array.isArray(data.items) ||
		!Array.isArray(data.ports) ||
		!Array.isArray(data.layouts) ||
		data.items.length > MAX_ROWS ||
		data.ports.length > MAX_ROWS ||
		data.layouts.length > MAX_ROWS
	)
		conflict();
	const owner = data.registration;
	if (owner === null) {
		if (data.items.length || data.ports.length || data.layouts.length) conflict();
	} else if (
		!owner?.id ||
		owner.worktreePath !== row.worktreePath ||
		owner.repositoryKey !== row.repositoryKey ||
		owner.deviceId !== row.deviceId ||
		owner.scopeProjectId !== row.scopeProjectId ||
		owner.state !== "ready" ||
		data.ports.some((port) => port.worktreeResourceId !== owner.id) ||
		data.layouts.some((layout) => layout.worktreeResourceId !== owner.id)
	)
		conflict();
	return data;
}

function detachedItemVersion(item: Recovery["items"][number]) {
	return and(
		isNull(items.worktreeResourceId),
		...Object.entries(version).map(
			([key, column]) => sql`${column} is ${item[key as keyof typeof item]}`,
		),
	);
}

function restore(operationId: string) {
	try {
		db.transaction((tx) => {
			const row = tx
				.select()
				.from(journal)
				.where(eq(journal.operationId, operationId))
				.limit(1)
				.get();
			if (!row || row.phase === "git_removed") conflict();
			if (
				tx
					.select({ id: resources.id })
					.from(resources)
					.where(resourceAt(row.worktreePath))
					.limit(1)
					.get()
			)
				conflict();
			const data = decode(row);
			const registration = data.registration;
			if (registration) {
				// No upserts. Even a port reassigned during Git or a missing FK parent must roll
				// back *all* inserts and leave the original journal intact for reconciliation.
				tx.insert(resources)
					.values({ ...registration, containerConfig: sql`${registration.containerConfig}` })
					.run();
				for (const port of data.ports) tx.insert(ports).values(port).run();
				for (const layout of data.layouts)
					tx.insert(layouts)
						.values({ ...layout, panelAssignments: sql`${layout.panelAssignments}` })
						.run();
				for (const item of data.items) {
					const result = tx
						.update(items)
						.set({ worktreeResourceId: registration.id })
						.where(detachedItemVersion(item))
						.returning({ id: items.id })
						.get();
					if (!result) conflict();
				}
			}
			if (
				!tx
					.delete(journal)
					.where(eq(journal.operationId, operationId))
					.returning({ id: journal.operationId })
					.get()
			)
				conflict();
		});
	} catch (error) {
		if (error instanceof AppError) throw error;
		logger.error("Could not restore the worktree registration and its links", {
			operationId,
			error: String(error),
		});
		conflict();
	}
}

export const durableRetirement = {
	// Recheck the read-only inventory after acquiring the reservation and before touching
	// the first process. A changed item or an oversized layout must not cause partial teardown.
	assertRetirementReady(input: Preflight) {
		const { pending, registration } = inspectRetirement(input.worktreePath, input.settlingItemId);
		if (pending) conflict();
		assertGeneration(input, registration);
	},
	async releaseRegistration(input: Release) {
		return prepare(input);
	},
	async prepareUnregistered(input: WorktreeRetirementKey) {
		prepare(input);
	},
	async markDispatching(operationId: string) {
		if (
			!db
				.update(journal)
				.set({ phase: "dispatching" })
				.where(and(eq(journal.operationId, operationId), eq(journal.phase, "prepared")))
				.returning({ id: journal.operationId })
				.get()
		)
			conflict();
	},
	async markGitRemoved(operationId: string) {
		// Record-only retirements never spawn Git, so they can advance directly from prepared.
		if (
			!db
				.update(journal)
				.set({ phase: "git_removed" })
				.where(eq(journal.operationId, operationId))
				.returning({ id: journal.operationId })
				.get()
		)
			conflict();
	},
	async finishRetirement(operationId: string) {
		const removed = and(eq(journal.operationId, operationId), eq(journal.phase, "git_removed"));
		const row = db.select().from(journal).where(removed).limit(1).get();
		if (!row) conflict();
		const data = decode(row);
		const item = data.items.find((candidate) => candidate.id === data.settlingItemId);
		// Load the team service only for an explicitly bound settlement and never await it
		// under the SQLite writer lock. The exact payload is rechecked at commit.
		const settle = data.settlingItemId
			? (await import("./teams/work-items")).finishIsolatedWorkItemRetirement
			: null;
		db.transaction((tx) => {
			if (
				!tx
					.delete(journal)
					.where(and(removed, eq(journal.recoveryJson, row.recoveryJson)))
					.returning({ id: journal.operationId })
					.get()
			)
				conflict();
			if (!settle) return;
			if (
				!item ||
				!data.registration ||
				!tx.select({ id: items.id }).from(items).where(detachedItemVersion(item)).limit(1).get()
			)
				conflict();
			settle(tx, item, data.registration.worktreePath);
		});
		if (settle && item) eventBus.emit({ type: "team:communication_changed", teamId: item.teamId });
	},
	async restoreRetirement(operationId: string) {
		restore(operationId);
	},
	async pendingRetirement(worktreePath: string): Promise<PendingRetirement | null> {
		const row = db.select().from(journal).where(atPath(worktreePath)).limit(1).get();
		if (!row) return null;
		const { operationId, repositoryKey, phase, evidence } = row;
		return {
			operationId,
			repositoryKey,
			phase,
			evidence,
			registration: snapshot(decode(row).registration),
		};
	},
	async markVerifiedReady(row: WorktreeRegistrationSnapshot) {
		const noRetirement = notExists(
			db.select({ id: journal.operationId }).from(journal).where(atPath(row.worktreePath)),
		);
		if (row.state !== "unknown" || row.deviceId !== "local") conflict();
		const result = db
			.update(resources)
			.set({ state: "ready", updatedAt: new Date().toISOString() })
			.where(
				and(
					resourceAt(row.worktreePath),
					eq(resources.id, row.id),
					eq(resources.repositoryKey, row.repositoryKey),
					eq(resources.state, "unknown"),
					eq(resources.createRequestId, row.createRequestId),
					eq(resources.ownershipRevision, row.ownershipRevision),
					eq(resources.createdAt, row.createdAt),
					eq(resources.scopeKind, row.scopeKind),
					sql`${resources.ownerNarratorId} is ${row.ownerNarratorId}`,
					sql`${resources.scopeProjectId} is ${row.scopeProjectId}`,
					sql`${resources.scopeOwnerUserId} is ${row.scopeOwnerUserId}`,
					noRetirement,
				),
			)
			.returning({ id: resources.id })
			.get();
		if (!result) conflict();
	},
} satisfies Partial<WorktreeRetirementPorts>;
