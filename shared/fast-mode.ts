export const FAST_MODE_OVERRIDE_VALUES = ["inherit", "on", "off", "ultrafast"] as const;
export type FastModeOverride = (typeof FAST_MODE_OVERRIDE_VALUES)[number];
export type FastModeTier = "priority" | "ultrafast";

export function normalizeFastModeOverride(value: unknown): FastModeOverride {
	return FAST_MODE_OVERRIDE_VALUES.find((override) => override === value) ?? "inherit";
}

/** The boolean user default can only opt into ordinary priority, never Ultra Fast. */
export function resolveFastModeTier(
	override: FastModeOverride,
	userDefault: boolean,
): FastModeTier | null {
	if (override === "ultrafast") return "ultrafast";
	return override === "on" || (override === "inherit" && userDefault) ? "priority" : null;
}
