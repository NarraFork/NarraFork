import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { withPostgres } from "../../../tests/db/pg-test-harness";
import * as database from "../../db";
import { createPostgresClient } from "../../db/postgres-client";
import { narrators as pgNarrators } from "../../db/postgres-schema";
import { narrators } from "../../db/schema";
import * as bridge from "../../db/worker-read";
import { createPostgresRuntimePublication } from "../agent-runtime/postgres-runtime-publication";
import { createPostgresRuntimeQueue } from "../agent-runtime/postgres-runtime-queue";
import { createRuntimePublicationService } from "../agent-runtime/publication";
import {
	restrictCrossRecallForLogicalRun,
	setRuntimeRegistration,
} from "../narrator-runtime-registration";
import { captureWorkerRejectionThrower } from "./narrator-worker-fixture";

const { db } = database;
const time = "2026-10-02T00:00:00.000Z";
const id = "restricted-recall-test";
const run = {
	logicalRunId: "mixed-answer-run",
	scheduledTaskId: "schedule",
	principal: { userId: "alice" },
	deadlineAt: time,
	historyStartSeq: 5,
};
const registration = {
	version: 1,
	controller: { narratorId: "parent", actions: ["steer"] },
	historyPlacement: { toolUseId: "history" },
	run,
	futureRelationship: { from: "later-version" },
};
const raw = JSON.stringify(registration, null, 2);
const baseRow = { id, logicalRunId: run.logicalRunId, createdAt: time, updatedAt: time };

function seedSqlite() {
	db.insert(narrators)
		.values({ ...baseRow, runtimeRegistrationJson: sql`${raw}` })
		.run();
}

function readSqlite(): unknown {
	return db.select().from(narrators).where(eq(narrators.id, id)).get()?.runtimeRegistrationJson;
}

afterEach(() => {
	db.delete(narrators).where(eq(narrators.id, id)).run();
});

test("SQLite restricts the exact persisted run, keeps relationships, and resumes with the same restriction", async () => {
	seedSqlite();
	await restrictCrossRecallForLogicalRun(id, run.logicalRunId);
	await restrictCrossRecallForLogicalRun(id, run.logicalRunId);
	expect(await captureWorkerRejectionThrower(setRuntimeRegistration(id, null))).toThrow(
		"Cannot clear the current logical run Recall restriction",
	);
	expect(readSqlite()).toEqual({
		...registration,
		run: { ...run, crossRecallRestricted: true },
	});
	const publication = createRuntimePublicationService(db);
	try {
		const resumed = publication.startRun({
			narratorId: id,
			resumeRunId: run.logicalRunId,
			binding: { crossRecallRestricted: undefined, principal: { userId: "bob" } },
		});
		expect(resumed.binding).toEqual({
			...run,
			principal: { userId: "bob" },
			crossRecallRestricted: true,
		});
		const next = publication.startRun({ narratorId: id, binding: {} });
		expect(next.binding.logicalRunId).not.toBe(run.logicalRunId);
		expect(next.binding.crossRecallRestricted).toBeUndefined();
		expect(
			await captureWorkerRejectionThrower(restrictCrossRecallForLogicalRun(id, run.logicalRunId)),
		).toThrow("Stale logical run");
	} finally {
		publication.stop();
	}
});

test("SQLite refuses mismatched durable run identities even when the JSON matches the caller", async () => {
	seedSqlite();
	db.update(narrators).set({ logicalRunId: "another-run" }).where(eq(narrators.id, id)).run();
	for (const logicalRunId of [run.logicalRunId, "another-run"]) {
		expect(
			await captureWorkerRejectionThrower(restrictCrossRecallForLogicalRun(id, logicalRunId)),
		).toThrow("Stale logical run");
	}
	expect(readSqlite()).toEqual(registration);
});

test("SQLite CAS fails closed when registration changes after the Worker observation", async () => {
	seedSqlite();
	const changed = { ...registration, run: { ...run, principal: { userId: "bob" } } };
	const original = bridge.readQueryFirst;
	const read = spyOn(bridge, "readQueryFirst").mockImplementation(async (query, options) => {
		const row = await original(query, options);
		db.update(narrators)
			.set({ runtimeRegistrationJson: sql`${JSON.stringify(changed)}` })
			.where(eq(narrators.id, id))
			.run();
		return row;
	});
	try {
		expect(
			await captureWorkerRejectionThrower(restrictCrossRecallForLogicalRun(id, run.logicalRunId)),
		).toThrow("lost its CAS");
		expect(readSqlite()).toEqual(changed);
	} finally {
		read.mockRestore();
	}
});

test.skipIf(process.env.PG_INTEGRATION !== "1")(
	"PostgreSQL persists the exact restriction without SQLite and retains it on resume",
	async () => {
		const original = { ...database };
		const result = await withPostgres(async ({ port, credentials }) => {
			const url = `postgres://${encodeURIComponent(credentials.user)}:${encodeURIComponent(credentials.password)}@127.0.0.1:${port}/${credentials.database}`;
			const client = createPostgresClient({ driver: "bun-sql", url });
			try {
				const pg = client.db;
				await migrate(pg, { migrationsFolder: "drizzle-postgres" } as Parameters<
					typeof migrate
				>[1]);
				mock.module("../../db", () => ({
					...original,
					activeDatabaseBackend: "postgres",
					db: new Proxy(
						{},
						{
							get: () => {
								throw new Error("Unexpected SQLite path");
							},
						},
					),
					postgresRuntime: { client },
				}));
				await pg.insert(pgNarrators).values({ ...baseRow, runtimeRegistrationJson: sql`${raw}` });
				await restrictCrossRecallForLogicalRun(id, run.logicalRunId);
				await restrictCrossRecallForLogicalRun(id, run.logicalRunId);
				await expect(setRuntimeRegistration(id, { version: 1, run })).rejects.toThrow(
					"Cannot clear the current logical run Recall restriction",
				);
				const [stored] = await pg.select().from(pgNarrators).where(eq(pgNarrators.id, id));
				expect(stored?.runtimeRegistrationJson).toEqual({
					...registration,
					run: { ...run, crossRecallRestricted: true },
				});
				const pub = createPostgresRuntimePublication(
					pg,
					createPostgresRuntimeQueue(pg),
					{ legacyReaders: new Map() },
					{ summarize: (text) => text, snapshotBytes: 64 * 1024 },
				);
				const resumed = await pub.startRun({
					narratorId: id,
					resumeRunId: run.logicalRunId,
					binding: { crossRecallRestricted: undefined },
				});
				expect(resumed.binding).toEqual({ ...run, crossRecallRestricted: true });
				const next = await pub.startRun({ narratorId: id, binding: {} });
				expect(next.binding.crossRecallRestricted).toBeUndefined();
				await expect(restrictCrossRecallForLogicalRun(id, run.logicalRunId)).rejects.toThrow(
					"Stale logical run",
				);
				return "verified" as const;
			} finally {
				mock.module("../../db", () => original);
				await client.close();
			}
		});
		if (result !== "verified")
			throw new Error(result.status === "ready" ? "PG verification did not run" : result.reason);
	},
	120_000,
);
