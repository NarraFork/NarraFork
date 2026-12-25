/**
 * What the disk space protection card shows, checks and sends. Sizes are in MiB, as
 * `settings.diskSafety` stores them.
 */
export const DISK_SAFETY_MODES = ["enforce", "warn", "off"] as const;
export type DiskSafetyMode = (typeof DISK_SAFETY_MODES)[number];
export type DiskSafetyThreshold = "warningFreeMb" | "blockFreeMb";

/** The fields of `settings.diskSafety` the card reads. */
export interface DiskSafetyValues {
	mode: DiskSafetyMode;
	warningFreeMb: number;
	warningFreePercent: number;
	blockFreeMb: number;
	criticalFreeMb: number;
}

export type DiskSafetyDraft = { mode?: DiskSafetyMode } & Partial<
	Record<DiskSafetyThreshold, number | string>
>;

export type DiskSafetyProblem = "range" | "belowBlock" | "belowCritical";

/** Upper bound of the server's `diskSafetySettingsSchema`. */
export const DISK_SAFETY_MAX_MB = 1_000_000;

/** Thresholds that mean something in a mode; the others stay stored and are neither shown nor sent. */
const THRESHOLDS: Record<DiskSafetyMode, DiskSafetyThreshold[]> = {
	enforce: ["warningFreeMb", "blockFreeMb"],
	warn: ["warningFreeMb"],
	off: [],
};

export function resolveDiskSafetyDraft(stored: DiskSafetyValues, draft: DiskSafetyDraft) {
	const mode = draft.mode ?? stored.mode;
	const values = {
		warningFreeMb: draft.warningFreeMb ?? stored.warningFreeMb,
		blockFreeMb: draft.blockFreeMb ?? stored.blockFreeMb,
	};
	const problems: Partial<Record<DiskSafetyThreshold, DiskSafetyProblem>> = {};
	/** Only what differs from the stored values. */
	const patch: Partial<DiskSafetyValues> = {};
	if (mode !== stored.mode) patch.mode = mode;
	for (const field of THRESHOLDS[mode]) {
		const mb = values[field];
		if (typeof mb !== "number" || mb < 0 || mb > DISK_SAFETY_MAX_MB) problems[field] = "range";
		else if (mb !== stored[field]) patch[field] = mb;
	}
	if (mode === "enforce" && !problems.warningFreeMb && !problems.blockFreeMb) {
		const block = Number(values.blockFreeMb);
		// The server refuses below its critical tier in any case: a smaller value would do nothing.
		if (block < stored.criticalFreeMb) problems.blockFreeMb = "belowCritical";
		else if (Number(values.warningFreeMb) < block) problems.warningFreeMb = "belowBlock";
	}
	return {
		mode,
		values,
		problems,
		patch,
		canSave: Object.keys(patch).length > 0 && Object.keys(problems).length === 0,
	};
}

/** "500 MB", "1.5 GB"; never smaller units, a data disk is not measured in them. */
export function formatDiskSize(bytes: number): string {
	const units = ["MB", "GB", "TB"];
	let value = bytes / 1024 ** 2;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${Number(value.toFixed(1))} ${units[unit]}`;
}
