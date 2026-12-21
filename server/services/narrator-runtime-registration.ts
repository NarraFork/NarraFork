/**
 * Runtime registration between narrators: a plain, bounded record of who a narrator
 * takes its capability / model source from, who may control it and what its current
 * run is bound to. None of it depends on a parent/child relationship, so two
 * unrelated narrators can be related the same way a delegation is.
 *
 * Internal service only: no route exposes these writers, and model input never
 * reaches them.
 *
 * Policy source: stored in the indexed `policy_source_narrator_id` column, so its
 * dependents are an index lookup. `narratorService.remove` deletes delegated children
 * and freezes every other dependent's effective ceiling before the source goes.
 */
import { and, eq, isNull, type SQL, sql } from "drizzle-orm";
import { activeDatabaseBackend, db, postgresRuntime } from "../db";
import { narrators as pgNarrators } from "../db/postgres-schema";
import { narrators } from "../db/schema";
import { readQuery, readQueryFirst } from "../db/worker-read";
import { withRunDbRetry } from "../lib/db-resilience";
import { NotFoundError, ValidationError } from "../lib/errors";
import { eventBus } from "../lib/event-bus";
import {
	MAX_POLICY_SOURCE_DEPTH,
	policySourceIdOf,
	RUNTIME_SOURCE_COLUMNS,
	type RuntimeSourceRow,
} from "../lib/runtime-source";
import {
	parseRuntimeRegistration,
	readRuntimeRegistrationColumn,
	registerRun,
	RUNTIME_REGISTRATION_MAX_BYTES,
	type RuntimeRegistration,
} from "../lib/validators/runtime-registration";

// === Registration ===

export async function getRuntimeRegistration(
	narratorId: string,
): Promise<RuntimeRegistration | null> {
	const row = await readQueryFirst(
		db.query.narrators.findMany({
			limit: 1,
			where: eq(narrators.id, narratorId),
			columns: { runtimeRegistrationJson: true },
		}),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 30_000 },
	);
	if (!row) throw new NotFoundError("Narrator", narratorId);
	return readRuntimeRegistrationColumn(row.runtimeRegistrationJson);
}

/** Refuse a policy source that is missing, the narrator itself, or would close a cycle. */
async function assertPolicySource(narratorId: string, sourceId: string): Promise<void> {
	let current: string | null = sourceId;
	for (let depth = 0; current; depth++) {
		if (current === narratorId) throw new ValidationError("Policy source would form a cycle");
		if (depth >= MAX_POLICY_SOURCE_DEPTH) throw new ValidationError("Policy source chain too deep");
		const row: RuntimeSourceRow | undefined = await readQueryFirst(
			db.query.narrators.findMany({
				limit: 1,
				where: eq(narrators.id, current),
				columns: RUNTIME_SOURCE_COLUMNS,
			}),
			{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 30_000 },
		);
		if (!row) throw new NotFoundError("Narrator", current);
		current = policySourceIdOf(row);
	}
}

/**
 * Register (or clear, with `null`) the narrator whose ceiling, execution rules,
 * permission-mode updates and followed model this narrator takes. Any narrator may be
 * a source. Server-side callers decide; model input never reaches this.
 */
export async function setPolicySource(narratorId: string, sourceId: string | null): Promise<void> {
	if (sourceId) await assertPolicySource(narratorId, sourceId);
	const updated = await db
		.update(narrators)
		.set({ policySourceNarratorId: sourceId, updatedAt: new Date().toISOString() })
		.where(eq(narrators.id, narratorId))
		.returning({ id: narrators.id });
	if (updated.length === 0) throw new NotFoundError("Narrator", narratorId);
}

type RegistrationObservation = { logicalRunId: string | null; raw: string | null };

/** Compare the exact stored JSON text, not a re-encoded observation. */
async function updateRuntimeRegistrationCas(
	narratorId: string,
	update: (
		source: RegistrationObservation,
	) =>
		{ runtimeRegistrationJson: RuntimeRegistration | SQL | null; updatedAt?: string } | undefined,
): Promise<void> {
	let updated: { id: string }[];
	if (activeDatabaseBackend === "postgres") {
		const pg = postgresRuntime?.client.db;
		if (!pg) throw new Error("PostgreSQL runtime registration is unavailable");
		const raw = sql<string | null>`${pgNarrators.runtimeRegistrationJson}`;
		const [source] = await pg
			.select({ logicalRunId: pgNarrators.logicalRunId, raw })
			.from(pgNarrators)
			.where(eq(pgNarrators.id, narratorId))
			.limit(1);
		if (!source) throw new NotFoundError("Narrator", narratorId);
		const next = update(source);
		if (!next) return;
		updated = await pg
			.update(pgNarrators)
			.set(next)
			.where(
				and(
					eq(pgNarrators.id, narratorId),
					source.logicalRunId === null
						? isNull(pgNarrators.logicalRunId)
						: eq(pgNarrators.logicalRunId, source.logicalRunId),
					source.raw === null ? isNull(raw) : eq(raw, source.raw),
				),
			)
			.returning({ id: pgNarrators.id });
	} else {
		const raw = sql<string | null>`${narrators.runtimeRegistrationJson}`;
		const source = await readQueryFirst(
			db
				.select({ logicalRunId: narrators.logicalRunId, raw })
				.from(narrators)
				.where(eq(narrators.id, narratorId))
				.limit(1),
			{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 30_000 },
		);
		if (!source) throw new NotFoundError("Narrator", narratorId);
		const next = update(source);
		if (!next) return;
		// One autocommit compare-and-set: an attempt that lost the lock changed nothing.
		updated = await withRunDbRetry("updateRuntimeRegistrationCas", () =>
			db
				.update(narrators)
				.set(next)
				.where(
					and(
						eq(narrators.id, narratorId),
						source.logicalRunId === null
							? isNull(narrators.logicalRunId)
							: eq(narrators.logicalRunId, source.logicalRunId),
						source.raw === null ? isNull(raw) : eq(raw, source.raw),
					),
				)
				.returning({ id: narrators.id })
				.all(),
		);
	}
	if (updated.length !== 1) throw new ValidationError("Runtime registration lost its CAS");
}

/** Replace a validated registration, without clearing a restriction from the current run. */
export async function setRuntimeRegistration(
	narratorId: string,
	registration: RuntimeRegistration | null,
): Promise<RuntimeRegistration | null> {
	const next = registration ? parseRuntimeRegistration(registration) : null;
	await updateRuntimeRegistrationCas(narratorId, (source) => {
		const current = readRuntimeRegistrationColumn(
			source.raw === null ? null : JSON.parse(source.raw),
		);
		if (
			current?.run?.crossRecallRestricted &&
			current.run.logicalRunId === source.logicalRunId &&
			(next?.run?.logicalRunId !== source.logicalRunId || !next.run.crossRecallRestricted)
		)
			throw new ValidationError("Cannot clear the current logical run Recall restriction");
		return { runtimeRegistrationJson: next, updatedAt: new Date().toISOString() };
	});
	eventBus.emit({ type: "narrator:execution_principal_changed", narratorId });
	return next;
}

/** Set the restriction on the still-current durable run before its mixed answer reaches a model. */
export async function restrictCrossRecallForLogicalRun(
	narratorId: string,
	logicalRunId: string,
): Promise<void> {
	return updateRuntimeRegistrationCas(narratorId, (source) => {
		const decoded: unknown = source.raw === null ? null : JSON.parse(source.raw);
		const current = readRuntimeRegistrationColumn(decoded);
		if (source.logicalRunId !== logicalRunId || current?.run?.logicalRunId !== logicalRunId)
			throw new ValidationError("Stale logical run Recall restriction");
		if (current.run.crossRecallRestricted) return;
		const next = JSON.stringify({
			...(decoded as object),
			run: { ...current.run, crossRecallRestricted: true },
		});
		if (Buffer.byteLength(next, "utf-8") > RUNTIME_REGISTRATION_MAX_BYTES)
			throw new ValidationError("Runtime registration exceeds its size limit");
		return { runtimeRegistrationJson: sql`${next}` };
	});
}

/** A human input changes the identity of the same run, not its deadline/relations. */
export async function registerRunPrincipal(
	narratorId: string,
	logicalRunId: string,
	userId: string,
): Promise<void> {
	const [source] = await readQuery(
		db
			.select({ runtimeRegistrationJson: narrators.runtimeRegistrationJson })
			.from(narrators)
			.where(eq(narrators.id, narratorId))
			.limit(1),
		{ executionPolicy: "worker-required", maxRows: 1, timeoutMs: 30_000 },
	);
	if (!source) throw new NotFoundError("Narrator", narratorId);
	const registration = readRuntimeRegistrationColumn(source.runtimeRegistrationJson);
	if (source.runtimeRegistrationJson === null || registration?.run?.logicalRunId !== logicalRunId)
		return;
	if (activeDatabaseBackend === "sqlite") {
		const changed = await withRunDbRetry("registerRunPrincipal", () =>
			db.transaction((tx) => {
				const current = tx.query.narrators
					.findFirst({
						where: eq(narrators.id, narratorId),
						columns: { runtimeRegistrationJson: true },
					})
					.sync();
				if (!current) throw new NotFoundError("Narrator", narratorId);
				const latest = readRuntimeRegistrationColumn(current.runtimeRegistrationJson);
				if (latest?.run?.logicalRunId !== logicalRunId) return false;
				if (latest.run.principal?.userId === userId) return false;
				// Keep relationships changed during the Worker pre-read and update only
				// the still-current run's principal under the same small write lock.
				tx.update(narrators)
					.set({
						runtimeRegistrationJson: registerRun(
							latest,
							logicalRunId,
							{ principal: { userId } },
							undefined,
						),
					})
					.where(eq(narrators.id, narratorId))
					.run();
				return true;
			}),
		);
		if (changed) eventBus.emit({ type: "narrator:execution_principal_changed", narratorId });
		return;
	}
	if (registration.run.principal?.userId === userId) return;
	const updated = await db
		.update(narrators)
		.set({
			runtimeRegistrationJson: registerRun(
				registration,
				logicalRunId,
				{ principal: { userId } },
				undefined,
			),
		})
		.where(
			and(
				eq(narrators.id, narratorId),
				eq(narrators.runtimeRegistrationJson, source.runtimeRegistrationJson),
			),
		)
		.returning({ id: narrators.id });
	if (updated.length > 0)
		eventBus.emit({ type: "narrator:execution_principal_changed", narratorId });
}
