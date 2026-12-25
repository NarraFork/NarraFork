import { describe, expect, test } from "bun:test";
import { DEFAULT_DISK_SAFETY } from "../../server/lib/disk-safety-config";
import { diskSafetySettingsSchema } from "../../server/lib/validators/settings";
import {
	DISK_SAFETY_MAX_MB,
	DISK_SAFETY_MODES,
	formatDiskSize,
	resolveDiskSafetyDraft,
} from "./disk-safety-form";

const stored = { ...DEFAULT_DISK_SAFETY };

describe("disk space protection form", () => {
	test("sends only what changed", () => {
		expect(resolveDiskSafetyDraft(stored, {})).toMatchObject({ patch: {}, canSave: false });
		expect(resolveDiskSafetyDraft(stored, { warningFreeMb: 2048, blockFreeMb: 256 })).toMatchObject(
			{ patch: { warningFreeMb: 2048 }, canSave: true },
		);
		expect(resolveDiskSafetyDraft(stored, { mode: "warn" })).toMatchObject({
			patch: { mode: "warn" },
			canSave: true,
		});
	});

	test("the warning comes no later than the refusal, the refusal no later than the stop", () => {
		const late = resolveDiskSafetyDraft(stored, { warningFreeMb: 200 });
		expect(late.problems).toEqual({ warningFreeMb: "belowBlock" });
		expect(late.canSave).toBe(false);
		expect(resolveDiskSafetyDraft(stored, { warningFreeMb: 256 }).canSave).toBe(true);
		expect(resolveDiskSafetyDraft(stored, { blockFreeMb: 63 }).problems).toEqual({
			blockFreeMb: "belowCritical",
		});
		expect(resolveDiskSafetyDraft(stored, { blockFreeMb: 64 }).canSave).toBe(true);
	});

	test("an emptied or out-of-range field blocks saving", () => {
		for (const warningFreeMb of ["", -1, DISK_SAFETY_MAX_MB + 1])
			expect(resolveDiskSafetyDraft(stored, { warningFreeMb })).toMatchObject({
				problems: { warningFreeMb: "range" },
				canSave: false,
			});
	});

	test("a threshold the chosen mode does not use is neither checked nor sent", () => {
		expect(
			resolveDiskSafetyDraft(stored, { mode: "off", warningFreeMb: "", blockFreeMb: 500 }),
		).toMatchObject({ patch: { mode: "off" }, problems: {}, canSave: true });
		expect(
			resolveDiskSafetyDraft(stored, { mode: "warn", warningFreeMb: 100, blockFreeMb: "" }),
		).toMatchObject({ patch: { mode: "warn", warningFreeMb: 100 }, problems: {}, canSave: true });
	});

	test("modes and limits are the server's", () => {
		for (const mode of DISK_SAFETY_MODES)
			expect(diskSafetySettingsSchema.safeParse({ mode }).success).toBe(true);
		for (const field of ["warningFreeMb", "blockFreeMb"]) {
			expect(diskSafetySettingsSchema.safeParse({ [field]: DISK_SAFETY_MAX_MB }).success).toBe(
				true,
			);
			expect(diskSafetySettingsSchema.safeParse({ [field]: DISK_SAFETY_MAX_MB + 1 }).success).toBe(
				false,
			);
		}
	});

	test("sizes read in MB, GB or TB", () => {
		const MB = 1024 ** 2;
		expect([0, 500 * MB, 1024 * MB, 1536 * MB, 2 * 1024 ** 2 * MB].map(formatDiskSize)).toEqual([
			"0 MB",
			"500 MB",
			"1 GB",
			"1.5 GB",
			"2 TB",
		]);
	});
});
