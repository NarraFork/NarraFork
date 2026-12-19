import { describe, expect, test } from "bun:test";
import {
	compactStoredExecutionTargets,
	expandStoredExecutionTargets,
	flatColumnsForTarget,
	flatExecutionTarget,
	normalizeStoredExecutionTarget,
	ROW_TARGET,
	type StoredExecutionTarget,
} from "../tool-execution-plan-storage";
import { toolCallWithExecutionTargets } from "../tool-execution-target-projection";

const local: StoredExecutionTarget = {
	deviceId: "local",
	backendKind: "local",
	cwd: "/work/repo",
	pathFlavor: "posix",
	lexicalPath: "/work/repo/src/a.ts",
	canonicalPath: "/real/repo/src/a.ts",
	runtimeGeneration: 3,
	selectionSource: "session_default",
};
const remote: StoredExecutionTarget = {
	deviceId: "dev_remote",
	backendKind: "remote",
	cwd: "C:\\work",
	pathFlavor: "windows",
	selectionSource: "explicit",
};

describe("execution target storage", () => {
	test("a single-endpoint plan stores its primary target as the row marker and reads back whole", () => {
		const flat = flatColumnsForTarget(local);
		const plan = {
			kind: "single",
			primaryKey: "file",
			endpoints: [
				{ key: "file", operation: "write", target: normalizeStoredExecutionTarget(local) },
			],
		};
		const stored = compactStoredExecutionTargets(plan, flat);
		expect(stored).toEqual({
			kind: "single",
			primaryKey: "file",
			endpoints: [{ key: "file", operation: "write", target: ROW_TARGET }],
		});
		expect(JSON.stringify(stored).length).toBeLessThan(JSON.stringify(plan).length / 2);
		expect(expandStoredExecutionTargets(stored, flat)).toEqual(plan);
	});

	test("a plan with a target the flat columns do not describe is stored in full", () => {
		// TransferFile lists the host endpoint first while the primary is the remote one. An older
		// build falls back to the flat columns only when no target object survives, so marking
		// just the primary would leave it reading the host endpoint alone.
		const flat = flatColumnsForTarget(remote);
		const plan = {
			kind: "multi",
			primaryKey: "remote",
			endpoints: [
				{ key: "host", operation: "read", target: normalizeStoredExecutionTarget(local) },
				{ key: "remote", operation: "write", target: normalizeStoredExecutionTarget(remote) },
			],
		};
		expect(compactStoredExecutionTargets(plan, flat)).toBe(plan);
		expect(expandStoredExecutionTargets(plan, flat)).toBe(plan);

		// Every endpoint on the primary target: nothing is lost, so it compacts.
		const same = {
			kind: "multi",
			primaryKey: "a",
			endpoints: [
				{ key: "a", operation: "read", target: normalizeStoredExecutionTarget(remote) },
				{ key: "b", operation: "write", target: normalizeStoredExecutionTarget(remote) },
			],
		};
		const stored = compactStoredExecutionTargets(same, flat) as {
			endpoints: { target: unknown }[];
		};
		expect(stored.endpoints.map((endpoint) => endpoint.target)).toEqual([ROW_TARGET, ROW_TARGET]);
		expect(expandStoredExecutionTargets(stored, flat)).toEqual(same);
	});

	test("the legacy array and bare-target forms compact and expand the same way", () => {
		const flat = flatColumnsForTarget(local);
		const array = [normalizeStoredExecutionTarget(local)];
		const storedArray = compactStoredExecutionTargets(array, flat);
		expect(storedArray).toEqual([ROW_TARGET]);
		expect(expandStoredExecutionTargets(storedArray, flat)).toEqual(array);
		const mixed = [normalizeStoredExecutionTarget(local), normalizeStoredExecutionTarget(remote)];
		expect(compactStoredExecutionTargets(mixed, flat)).toBe(mixed);

		const bare = normalizeStoredExecutionTarget(local);
		expect(compactStoredExecutionTargets(bare, flat)).toBe(ROW_TARGET);
		expect(expandStoredExecutionTargets(ROW_TARGET, flat)).toEqual(bare);
	});

	test("a target that differs from the flat columns in any field is stored in full", () => {
		const flat = flatColumnsForTarget(local);
		for (const changed of [
			{ ...local, cwd: "/elsewhere" },
			{ ...local, canonicalPath: undefined },
			{ ...local, runtimeGeneration: 4 },
			{ ...local, selectionSource: "explicit" as const },
			// The flat columns derive backendKind from the device id.
			{ ...local, backendKind: "remote" as const },
		]) {
			const plan = { kind: "single", primaryKey: "k", endpoints: [{ key: "k", target: changed }] };
			expect(compactStoredExecutionTargets(plan, flat)).toBe(plan);
		}
	});

	test("rows whose flat columns pin no target are stored and read as given", () => {
		const plan = { kind: "single", primaryKey: "k", endpoints: [{ key: "k", target: local }] };
		expect(compactStoredExecutionTargets(plan, { executionDeviceId: "local" })).toBe(plan);
		expect(flatExecutionTarget({ executionDeviceId: "local" })).toBeUndefined();
		// A marker with nothing to expand stays a marker, which readers treat as no target.
		expect(expandStoredExecutionTargets([ROW_TARGET], {})).toEqual([ROW_TARGET]);
		expect(expandStoredExecutionTargets(null, flatColumnsForTarget(local))).toBeNull();
	});

	test("malformed stored values pass through untouched", () => {
		const flat = flatColumnsForTarget(local);
		const malformed = { kind: "single", primaryKey: "k", endpoints: [null, 7, { key: "k" }] };
		expect(compactStoredExecutionTargets(malformed, flat)).toBe(malformed);
		expect(expandStoredExecutionTargets(malformed, flat)).toBe(malformed);
		expect(expandStoredExecutionTargets("not json", flat)).toBe("not json");
	});

	test("the API projection reads a compacted plan exactly like the full one", () => {
		const flat = flatColumnsForTarget(remote);
		const plan = {
			kind: "single",
			primaryKey: "remote",
			endpoints: [
				{ key: "remote", operation: "write", target: normalizeStoredExecutionTarget(remote) },
			],
		};
		const full = toolCallWithExecutionTargets({ ...flat, executionTargetsJson: plan });
		const compact = toolCallWithExecutionTargets({
			...flat,
			executionTargetsJson: compactStoredExecutionTargets(plan, flat),
		});
		expect(compact).toEqual(full);
		expect(compact.executionPlan).toEqual(plan);
		expect(JSON.stringify(compactStoredExecutionTargets(plan, flat))).toContain(ROW_TARGET);
	});

	test("a build that predates the marker falls back to the flat columns for it", () => {
		// What an older reader does with a stored plan: keep only endpoint values that are
		// target objects, and use the flat columns when none survive.
		const flat = flatColumnsForTarget(local);
		const stored = compactStoredExecutionTargets(
			{ kind: "single", primaryKey: "k", endpoints: [{ key: "k", target: local }] },
			flat,
		) as { endpoints: Array<{ target: unknown }> };
		const survivors = stored.endpoints
			.map((endpoint) => endpoint.target)
			.filter((target) => target && typeof target === "object");
		expect(survivors).toEqual([]);
		expect(flatExecutionTarget(flat)).toEqual(normalizeStoredExecutionTarget(local));
	});
});
