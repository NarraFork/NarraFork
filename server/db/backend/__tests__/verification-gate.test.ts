/** Manual checks require a supported, read-only, out-of-process verification capability. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IntegrityProbeReport } from "../../integrity-protocol";
import { capabilityDisabled, notApplicable, supported } from "../capability";
import type { DatabaseVerificationPort } from "../lifecycle-port";
import { sqliteVerificationPort } from "../sqlite-verification";

const ENV_KEYS = ["NARRAFORK_HOME"] as const;

let home = "";
let saved: Record<string, string | undefined> = {};

beforeEach(async () => {
	const { resetBackgroundIntegrityCheckForTests } = await import("../../integrity-check");
	await resetBackgroundIntegrityCheckForTests();
	saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
	home = mkdtempSync(join(tmpdir(), "nf-verification-gate-"));
	process.env.NARRAFORK_HOME = home;
});

afterEach(async () => {
	const { resetBackgroundIntegrityCheckForTests } = await import("../../integrity-check");
	await resetBackgroundIntegrityCheckForTests();
	for (const key of ENV_KEYS) {
		const value = saved[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

/** A verification port that reports whatever a test needs, without any engine behind it. */
function portReporting(
	outOfBandProbe: DatabaseVerificationPort["outOfBandProbe"],
	backendId = "test-backend",
): DatabaseVerificationPort {
	return { backendId, outOfBandProbe };
}

async function decide(verification?: DatabaseVerificationPort) {
	const { startDatabaseIntegrityCheck } = await import("../../integrity-check");
	const probed: string[] = [];
	const { status } = startDatabaseIntegrityCheck("full", {
		verification,
		probe: async (mode): Promise<IntegrityProbeReport> => {
			probed.push(mode);
			return { status: "ok", mode, details: "ok", durationMs: 1 };
		},
	});
	return { status, probed };
}

describe("SQLite verification capability", () => {
	test("reports a read-only out-of-band probe", () => {
		const capability = sqliteVerificationPort.outOfBandProbe();
		expect(capability.supported).toBe(true);
		if (!capability.supported) return;
		// Read-only is not a detail: the probe holds no write lock and cannot mutate what it judges.
		expect(capability.value.readOnly).toBe(true);
		expect(capability.value.description.length).toBeGreaterThan(0);
		expect(sqliteVerificationPort.backendId).toBe("sqlite");
	});
});

describe("manual verification gate", () => {
	test("SQLite accepts an explicit full check", async () => {
		expect(await decide()).toEqual({ status: "running", probed: ["full"] });
	});
	test("unavailable, disabled and writable probes neither start nor occupy the slot", async () => {
		for (const port of [
			portReporting(() => notApplicable("server-managed engine")),
			portReporting(() => capabilityDisabled("disabled")),
			portReporting(() => supported({ description: "writable", readOnly: false })),
		]) {
			expect(await decide(port)).toEqual({ status: "unsupported", probed: [] });
		}
		expect(await decide()).toEqual({ status: "running", probed: ["full"] });
	});
});
