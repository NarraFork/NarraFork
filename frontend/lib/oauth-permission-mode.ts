import type { OAuthAppPermissionMode } from "./api/oauth-apps";

/** Keys in the `settings` namespace; `<key>Desc` holds the explanation. */
const MODE_KEYS: Record<OAuthAppPermissionMode, string> = {
	readOnly: "oauthAppsPolicyPermissionModeReadOnly",
	dontAsk: "oauthAppsPolicyPermissionModeDontAsk",
	bypassPermissions: "oauthAppsPolicyPermissionModeBypass",
};

function modeKey(mode: string): string | undefined {
	return Object.hasOwn(MODE_KEYS, mode) ? MODE_KEYS[mode as OAuthAppPermissionMode] : undefined;
}

/** A mode this version does not know is shown by its raw name, never as another mode. */
export function oauthPermissionModeLabel(mode: string, t: (key: string) => string): string {
	const key = modeKey(mode);
	return key ? t(key) : mode;
}

export function oauthPermissionModeDescriptionKey(mode: string): string | undefined {
	const key = modeKey(mode);
	return key && `${key}Desc`;
}

/** The mode that runs without approval stands out from the others. */
export function oauthPermissionModeColor(mode: string): string | undefined {
	return mode === "bypassPermissions" ? "red" : undefined;
}
