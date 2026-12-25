import type { GatewayPlatformStatus } from "@shared/gateway-status";

/** Session permission modes, named with the narrator namespace's `perm_*` strings. */
export const GATEWAY_PERMISSION_MODES = [
	"default",
	"acceptEdits",
	"bypassPermissions",
	"readOnly",
	"dontAsk",
] as const;

export type GatewayPermissionMode = (typeof GATEWAY_PERMISSION_MODES)[number];

/**
 * The mode the gateway uses for a stored value. Mirrors `normalizeLegacyPermissionMode`
 * on the server: an unset or unknown value means asking every time. For display only;
 * the stored value itself changes when the user picks another mode.
 */
export function effectiveGatewayPermissionMode(value: unknown): GatewayPermissionMode {
	const known = GATEWAY_PERMISSION_MODES.find((mode) => mode === value);
	if (known) return known;
	if (value === "allowByDefault") return "acceptEdits";
	if (value === "denyByDefault") return "dontAsk";
	return "default";
}

export interface NewGatewayPlatform<P extends string> {
	platform: P;
	enabled: true;
	dmPolicy?: "allowlist";
	groupPolicy?: "allowlist";
}

/** A platform as added in the form. QQ is open to everyone when no policy is stored. */
export function newGatewayPlatform<P extends string>(platform: P): NewGatewayPlatform<P> {
	return platform === "qqbot"
		? { platform, enabled: true, dmPolicy: "allowlist", groupPolicy: "allowlist" }
		: { platform, enabled: true };
}

/** Enabled platforms that did not connect; one that is still connecting is not a failure. */
export function failedGatewayPlatforms(
	platforms: readonly GatewayPlatformStatus[],
): GatewayPlatformStatus[] {
	return platforms.filter((status) => !status.connected && status.reason !== "connecting");
}
