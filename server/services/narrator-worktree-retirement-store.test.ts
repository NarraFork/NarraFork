import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { db, sqlite } from "../db";
import {
	createWorktreeResourceRegistry,
	worktreeResourceId,
} from "./narrator-worktree-resource-store";
import { hasPendingRetirementConflict } from "./narrator-worktree-retirement-guard";
import {
	durableRetirement as store,
	inspectRetirement,
} from "./narrator-worktree-retirement-store";

// Tests use only the migrated SQLite database created by the isolated test preload. No checkout
// is needed: the durability boundary knows nothing about Git commands or authorization tokens.
const path = "/repo/.worktrees/retire_me";
const key = {
	worktreePath: path,
	repositoryKey: "repo",
	operationId: "removal-1",
	evidence: '{"mode":"remove","head":"1234"}',
};
const resource = {
	deviceId: "local",
	worktreePath: path,
	repositoryKey: key.repositoryKey,
	ownerNarratorId: "lead",
	createRequestId: "creation-1",
};
const id = worktreeResourceId(resource.deviceId, path);
const registry = createWorktreeResourceRegistry(db, (_target, commit) => commit());

function releaseInput(settlingItemId?: string) {
	const inspected = inspectRetirement(path, settlingItemId);
	expect(inspected.pending).toBe(false);
	return {
		...key,
		registrationId: id,
		recoveryDigest: inspected.registration?.recoveryDigest,
		settlingItemId,
	};
}
function state() {
	return {
		owner: sqlite
			.query("SELECT * FROM narrator_worktree_resources WHERE worktree_path = ?")
			.get(path),
		items: sqlite
			.query("SELECT id, worktree_resource_id, updated_at FROM team_work_items ORDER BY id")
			.all(),
		ports: sqlite.query("SELECT * FROM port_allocations ORDER BY port").all(),
		layouts: sqlite.query("SELECT * FROM terminal_view_state ORDER BY id").all(),
	};
}

beforeEach(() => {
	sqlite.exec(`INSERT INTO users(id,username,password_hash,created_at) VALUES('owner','worktree-retirement-owner','x','now');
		INSERT INTO projects(id,name,owner_user_id,created_at,updated_at) VALUES('project','repo','owner','now','now');
		INSERT INTO narrators(id,owner_user_id,created_at,updated_at) VALUES('lead','owner','now','now');
		INSERT INTO project_teams(narrator_id,project_id,base_branch,created_at,updated_at) VALUES('lead','project','main','now','now');
		INSERT INTO narrator_worktree_resources(id,owner_narrator_id,scope_kind,scope_project_id,scope_owner_user_id,ownership_revision,container_config,device_id,repository_key,worktree_path,state,create_request_id,created_at,updated_at)
		VALUES('${id}','lead','project','project','owner',7,'{ "composeFile": "dev.yaml" }','local','repo','${path}','ready','creation-1','created','updated');
		INSERT INTO port_allocations(port,worktree_resource_id,service_name,allocated_at) VALUES (14201,'${id}','web','now'),(14202,'${id}',NULL,'later');
		INSERT INTO terminal_view_state(id,user_id,worktree_resource_id,layout,active_tab_id,panel_assignments,updated_at) VALUES('layout','owner','${id}','quad','tab','{ "pane": "中文", "index": 3 }','now');
		INSERT INTO team_work_items(id,team_id,project_id,title,state,worktree_resource_id,created_at,updated_at)
		VALUES('item-a','lead','project','First','merged','${id}','created','v1'),('item-b','lead','project','Second','cancelled','${id}','created','v2');`);
});
afterEach(() => {
	sqlite.exec(`DELETE FROM team_work_items; DELETE FROM project_teams; DELETE FROM terminals;
		DELETE FROM port_allocations; DELETE FROM terminal_view_state; DELETE FROM narrator_worktree_retirements;
		DELETE FROM narrator_worktree_resources; DELETE FROM narrators WHERE id='lead';
		DELETE FROM projects WHERE id='project'; DELETE FROM users WHERE id='owner';`);
});

describe("worktree retirement journal", () => {
	for (const phase of ["prepared", "dispatching"] as const) {
		test(`recover exact owner, links and original serialized layout from ${phase}`, async () => {
			const before = state();
			const registration = await store.releaseRegistration(releaseInput());
			expect(registration).toMatchObject({
				id,
				state: "ready",
				ownershipRevision: 7,
				createRequestId: "creation-1",
			});
			expect(sqlite.inTransaction).toBe(false);
			expect(state()).toEqual({
				owner: null,
				ports: [],
				layouts: [],
				items: [
					{ id: "item-a", worktree_resource_id: null, updated_at: "v1" },
					{ id: "item-b", worktree_resource_id: null, updated_at: "v2" },
				],
			});
			if (phase === "dispatching") await store.markDispatching(key.operationId);
			expect(await store.pendingRetirement(path)).toMatchObject({
				phase,
				evidence: key.evidence,
				registration,
			});
			expect(inspectRetirement(path)).toEqual({ registration: null, pending: true });
			await store.restoreRetirement(key.operationId);
			expect(state()).toEqual(before);
			expect(await store.pendingRetirement(path)).toBeNull();
			expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
		});
	}
	test("late terminal FK failure rolls back journal and attachment removal together", async () => {
		const before = state();
		const input = releaseInput();
		sqlite.run(
			"INSERT INTO terminals(id,worktree_resource_id,name,created_at) VALUES('late',?,'late','now')",
			[id],
		);
		await expect(store.releaseRegistration(input)).rejects.toThrow();
		expect(state()).toEqual(before);
		expect(await store.pendingRetirement(path)).toBeNull();
	});
	test("preflight measures UTF-8 bytes and JSON escapes, never accepting a partial layout", () => {
		for (const value of ["大".repeat(90000), '"'.repeat(70000)]) {
			sqlite.run("UPDATE terminal_view_state SET panel_assignments=?", [JSON.stringify({ value })]);
			const before = state();
			expect(() => inspectRetirement(path)).toThrow(
				expect.objectContaining({ code: "WORKTREE_REMOVAL_INVENTORY_LIMIT" }),
			);
			expect(state()).toEqual(before);
		}
	});
	test("the reservation checks the full inventory again before process teardown", async () => {
		const input = releaseInput();
		store.assertRetirementReady(input);
		sqlite.run("UPDATE terminal_view_state SET panel_assignments=?", [
			JSON.stringify("大".repeat(90000)),
		]);
		expect(() => store.assertRetirementReady(input)).toThrow(
			expect.objectContaining({ code: "WORKTREE_REMOVAL_INVENTORY_LIMIT" }),
		);
		expect(await store.pendingRetirement(path)).toBeNull();
	});
	test("a fresh worker claim cannot bypass the preflight's item and ownership revision", async () => {
		for (const mutation of [
			"UPDATE narrator_worktree_resources SET create_request_id='new'",
			"UPDATE narrator_worktree_resources SET ownership_revision=ownership_revision+1",
			"UPDATE team_work_items SET updated_at='changed' WHERE id='item-b'",
			"UPDATE team_work_items SET worker_narrator_id='lead' WHERE id='item-b'",
			"UPDATE port_allocations SET allocated_at='changed' WHERE port=14201",
			"UPDATE terminal_view_state SET layout='single'",
		]) {
			const input = releaseInput();
			sqlite.run(mutation);
			const before = state();
			expect(() => store.assertRetirementReady(input)).toThrow(
				expect.objectContaining({ code: "WORKTREE_REMOVAL_CHANGED" }),
			);
			await expect(store.releaseRegistration(input)).rejects.toMatchObject({
				code: "WORKTREE_REMOVAL_CHANGED",
			});
			expect(state()).toEqual(before);
			expect(await store.pendingRetirement(path)).toBeNull();
		}
	});
	test("only the matching item may still be unfinished for settlement", async () => {
		sqlite.run("UPDATE team_work_items SET state='in_progress' WHERE id='item-a'");
		expect(inspectRetirement(path, "item-a").registration?.unfinishedTeamItem).toBe(true);
		sqlite.run("UPDATE team_work_items SET kind='isolated' WHERE id='item-a'");
		expect(inspectRetirement(path).registration?.unfinishedTeamItem).toBe(true);
		expect(inspectRetirement(path, "item-a").registration?.unfinishedTeamItem).toBe(false);
		await expect(store.releaseRegistration(releaseInput("item-b"))).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_CHANGED",
		});
		sqlite.run("UPDATE team_work_items SET state='queued' WHERE id='item-b'");
		await expect(store.releaseRegistration(releaseInput("item-a"))).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_CHANGED",
		});
		sqlite.run("UPDATE team_work_items SET state='cancelled' WHERE id='item-b'");
		await store.releaseRegistration(releaseInput("item-a"));
		await store.restoreRetirement(key.operationId);
		expect(inspectRetirement(path).registration?.unfinishedTeamItem).toBe(true);
	});
	for (const [reason, statement] of [
		["team item changed", "UPDATE team_work_items SET updated_at='new-version' WHERE id='item-b'"],
		[
			"port now owned elsewhere",
			"INSERT INTO port_allocations(port,service_name,allocated_at) VALUES (14202,'other','later')",
		],
		[
			"replacement owner",
			`INSERT INTO narrator_worktree_resources(id,device_id,repository_key,worktree_path,state,create_request_id) VALUES('new','local','repo','${path}','ready','new')`,
		],
	]) {
		test(`conflict retains the journal without partial recovery: ${reason}`, async () => {
			await store.releaseRegistration(releaseInput());
			sqlite.run(statement);
			const current = state();
			await expect(store.restoreRetirement(key.operationId)).rejects.toMatchObject({
				code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT",
			});
			expect(state()).toEqual(current);
			expect((await store.pendingRetirement(path))?.phase).toBe("prepared");
		});
	}
	test("a pending removal prevents rebuilding ownership until confirmed cleanup", async () => {
		await store.releaseRegistration(releaseInput());
		await expect(store.finishRetirement(key.operationId)).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT",
		});
		await store.markDispatching(key.operationId);
		await store.markGitRemoved(key.operationId);
		await expect(store.restoreRetirement(key.operationId)).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT",
		});
		await expect(store.markDispatching(key.operationId)).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT",
		});
		await expect(registry.register(resource)).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_RECOVERY_REQUIRED",
		});
		await store.markGitRemoved(key.operationId);
		await store.finishRetirement(key.operationId);
		expect(await store.pendingRetirement(path)).toBeNull();
		expect(await registry.register(resource)).toEqual({ inserted: true });
	});
	test("record-only preparations reject a newly registered path and cover unregistered checkouts", async () => {
		await expect(store.prepareUnregistered(key)).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_CHANGED",
		});
		const other = { ...key, worktreePath: `${path}-other` };
		await store.prepareUnregistered(other);
		expect(await store.pendingRetirement(other.worktreePath)).toMatchObject({
			phase: "prepared",
			registration: null,
		});
		await expect(
			store.prepareUnregistered({ ...other, operationId: "other" }),
		).rejects.toMatchObject({ code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT" });
		await store.restoreRetirement(key.operationId);
		expect(await store.pendingRetirement(other.worktreePath)).toBeNull();
	});
	test("verification cannot promote a different generation of a historical unknown", async () => {
		sqlite.run("UPDATE narrator_worktree_resources SET state='unknown'");
		const captured = inspectRetirement(path).registration;
		if (!captured) throw new Error("Missing fixture registration");
		sqlite.run("UPDATE narrator_worktree_resources SET create_request_id='different'");
		await expect(store.markVerifiedReady(captured)).rejects.toMatchObject({
			code: "WORKTREE_REMOVAL_RECOVERY_CONFLICT",
		});
		expect(inspectRetirement(path).registration?.state).toBe("unknown");
		sqlite.run("UPDATE narrator_worktree_resources SET create_request_id='creation-1'");
		await store.markVerifiedReady(captured);
		expect(inspectRetirement(path).registration?.state).toBe("ready");
	});
});

test("preflight checks beyond page one of terminals and freezes local context-only claims", async () => {
	const { createWorktreeRetirementPorts } = await import("./narrator-worktree-retirement");
	const { backgroundOccupancyStore } = await import("./background-occupancy-store");
	await backgroundOccupancyStore.start();
	const runtime = createWorktreeRetirementPorts();
	sqlite.run(
		"UPDATE narrators SET cwd='/repo', workspace_revision=8, workspace_context=? WHERE id='lead'",
		[JSON.stringify({ deviceId: "local", cwd: `${path}/nested` })],
	);
	sqlite.exec(`WITH RECURSIVE rows(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM rows WHERE i<500)
		INSERT INTO terminals(id,name,narrator_id,cwd,created_at) SELECT 'outside-' || i, 'name', 'lead', '/repo', 'now' FROM rows;
		INSERT INTO terminals(id,name,narrator_id,cwd,created_at) VALUES('z-inside','name','lead','${path}/shell','now');
		INSERT INTO terminals(id,name,narrator_id,device_id,cwd,created_at) VALUES('z-remote','name','lead','remote','${path}/shell','now');`);
	const signal = AbortSignal.timeout(5000);
	const result = await runtime
		.inspect({
			worktreePath: path,
			requestorId: "lead",
			signal,
			target: {
				workspace: {
					deviceId: "local",
					cwd: "/repo",
					rootPath: "/repo",
					workspaceKey: "workspace",
					repositoryKey: "repo",
					state: "ready",
					capabilities: { read: true, write: true },
				},
			},
		})
		.finally(() => backgroundOccupancyStore.stop());
	expect(result.inventory.terminals).toBe(1);
	expect(result.dependentPaths?.get("lead")).toEqual([`${path}/nested`]);
	expect(result.dependents[0]).toMatchObject({ id: "lead", workspaceRevision: 8 });
	sqlite.run("UPDATE narrators SET workspace_revision=9 WHERE id='lead'");
	const stopped = await runtime
		.stopRuntime({ dependent: result.dependents[0], worktreePath: path, signal })
		.catch((error) => error);
	expect(stopped).toMatchObject({ code: "WORKSPACE_CONTEXT_STALE" });
});

test("pending retirement guard excludes only the exact operation and path on the same device", async () => {
	await store.releaseRegistration(releaseInput());
	for (const candidate of [path, `${path}/inside`, "/repo", "/repo/.worktrees"]) {
		expect(await hasPendingRetirementConflict({ path: candidate })).toBe(true);
	}
	expect(
		await hasPendingRetirementConflict({ path: `${path}-sibling`, repositoryKey: "repo" }),
	).toBe(false);
	expect(await hasPendingRetirementConflict({ path, deviceId: "remote" })).toBe(false);
	expect(await hasPendingRetirementConflict({ repositoryKey: "repo" })).toBe(true);
	expect(await hasPendingRetirementConflict({ scopeProjectId: "project" })).toBe(true);
	expect(await hasPendingRetirementConflict({ scopeProjectId: "different" })).toBe(false);
	expect(await hasPendingRetirementConflict({ path, retiringOperationId: "other" })).toBe(true);
	expect(await hasPendingRetirementConflict({ path, retiringOperationId: key.operationId })).toBe(
		false,
	);
	expect(
		await hasPendingRetirementConflict({
			path: `${path}/sub`,
			retiringOperationId: key.operationId,
		}),
	).toBe(true);
	expect(
		await hasPendingRetirementConflict({
			path,
			retiringOperationId: key.operationId,
			repositoryKey: "changed",
		}),
	).toBe(true);
	await store.prepareUnregistered({ ...key, operationId: "second", worktreePath: `${path}/sub` });
	expect(await hasPendingRetirementConflict({ path, retiringOperationId: key.operationId })).toBe(
		true,
	);
});
