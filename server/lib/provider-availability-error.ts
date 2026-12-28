/**
 * Recognize errors that mean "this model reference cannot be served at all",
 * as opposed to a transient upstream failure (rate limit, overload, network).
 *
 * These errors come from `resolveProviderAndModel()` and mean the persisted
 * `provider:model` reference no longer maps to a usable provider:
 *   - `Provider "x" is not configured.`   — prefix removed from settings
 *   - `<Provider> is not available.`   — provider present but unusable
 *   - `<Provider> is disabled.`        — provider explicitly turned off
 *   - `DefaultModelNotConfiguredError`    — no default model has been chosen
 *
 * Retrying cannot fix any of them; the user has to pick a different model or
 * restore the provider. Callers use this to tell "offer a migration" apart from
 * "back off and retry".
 */
const PROVIDER_REGISTRY_UNAVAILABLE_CODES = new Set([
	"PROVIDER_NOT_FOUND",
	"PROVIDER_UNAVAILABLE",
	"PROVIDER_CONFIG_INVALID",
]);

export function isProviderUnavailableError(err: unknown): boolean {
	// Matched by name rather than message so the wording stays free to change,
	// and so this module needs no import from the settings layer. Getting this
	// wrong is expensive but silent: the summary-model retry wrapper treats
	// anything unrecognized as transient, so an unconfigured default model was
	// retried with backoff for minutes before failing — the caller just appeared
	// to hang instead of reporting "no default model is configured".
	if (err instanceof Error && err.name === "DefaultModelNotConfiguredError") return true;

	// Plugin providers raise ProviderRegistryError with a stable code and a
	// free-form reason ("Provider x is unavailable: runtime-crash"). Before the
	// plugin resolver started surfacing these, a disabled plugin fell through to
	// "not configured"; classify by code so that stays an availability error.
	if (err instanceof Error && err.name === "ProviderRegistryError") {
		const code = (err as Error & { code?: unknown }).code;
		if (typeof code === "string" && PROVIDER_REGISTRY_UNAVAILABLE_CODES.has(code)) return true;
	}

	const message = err instanceof Error ? err.message : typeof err === "string" ? err : null;
	if (!message) return false;
	const normalized = message.toLowerCase();
	return (
		normalized.includes("not configured") ||
		normalized.includes("not available") ||
		normalized.includes("is disabled")
	);
}

/** `String(error)` prefixes the class name; some paths store that, others the bare message. */
const STORED_PROVIDER_UNAVAILABLE = [
	/^(?:\w*Error: )?Provider "[^"]*" is not configured\. /,
	/^(?:\w*Error: )?Provider \S+ is unavailable: /,
	/^(?:\w*Error: )?\w+ API key not configured for provider "/,
	/^(?:\w*Error: )?TokenDance connection is not configured/,
	/^DefaultModelNotConfiguredError: /,
];

/**
 * The same question for a message read back from `narrators.errorMessage`, where only text is
 * left. Deliberately narrower than {@link isProviderUnavailableError}: that one may match
 * loosely because a wrong hit only skips a retry, while this one decides whether a recorded
 * failure is removed. It accepts just the sentences NarraFork itself writes, so an upstream
 * "model is not available in your region" stays.
 */
export function isStoredProviderUnavailableError(message: string | null | undefined): boolean {
	if (!message) return false;
	if (STORED_PROVIDER_UNAVAILABLE.some((pattern) => pattern.test(message))) return true;
	if (!message.startsWith("{")) return false;
	try {
		const payload = JSON.parse(message) as { type?: unknown; messageCode?: unknown };
		return (
			payload.type === "catalog_error" && payload.messageCode === "DEFAULT_MODEL_NOT_CONFIGURED"
		);
	} catch {
		return false;
	}
}
