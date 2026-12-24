import type { ChatParams, ProviderAdapter } from "./provider";

/** Each layer contributes its own request-time identity without losing the delegate's checks. */
export function credentialRequestStart(
	onRequestStart: ChatParams["onRequestStart"],
	isCurrent: () => boolean,
	credentialId?: string,
): ChatParams["onRequestStart"] {
	if (!onRequestStart) return undefined;
	return (info) =>
		onRequestStart({
			...info,
			...(credentialId !== undefined ? { credentialId } : {}),
			validateCredential: credentialValidator(isCurrent, info?.validateCredential),
		});
}

/**
 * The replay anchor keeps this for as long as the session is remembered. Built out here it
 * captures only the two checks; inside the callback above it would also hold `onRequestStart`,
 * and with it the whole request.
 */
function credentialValidator(
	isCurrent: () => boolean,
	inner: (() => boolean) | undefined,
): () => boolean {
	return () => {
		try {
			return isCurrent() && inner?.() !== false;
		} catch {
			// A removed route or expired runtime generation is no longer usable.
			return false;
		}
	};
}

/**
 * Make an adapter that runs on exactly one credential name it on every accounted path:
 * the request start, each stream event and the non-streaming `*WithMeta` results. The
 * value is forced, so whatever an inner adapter reports (its own `config.id`) never
 * reaches the books.
 *
 * The instance is patched in place rather than wrapped, so `instanceof` checks,
 * state set by `prepareForModel`, and hooks the registry attaches afterwards
 * (`isConnectionCurrent`) keep working on the same object.
 */
export function reportCredentialId<T extends ProviderAdapter>(adapter: T, credentialId: string): T {
	const chat = adapter.chat.bind(adapter);
	const isCurrent = () => adapter.isConnectionCurrent?.() !== false;
	adapter.chat = async function* (params) {
		const { replay } = params;
		if (
			replay &&
			((replay.credentialId !== undefined && replay.credentialId !== credentialId) ||
				!isCurrent() ||
				replay.validateCredential?.() === false)
		)
			throw new Error("The parent credential is unavailable");
		for await (const event of chat({
			...params,
			onRequestStart: credentialRequestStart(params.onRequestStart, isCurrent, credentialId),
		})) {
			yield { ...event, credentialId };
		}
	};
	const generateWithMeta = adapter.generateWithMeta.bind(adapter);
	adapter.generateWithMeta = async (...args) => ({
		...(await generateWithMeta(...args)),
		credentialId,
	});
	const generateWithHistoryWithMeta = adapter.generateWithHistoryWithMeta?.bind(adapter);
	if (generateWithHistoryWithMeta) {
		adapter.generateWithHistoryWithMeta = async (...args) => ({
			...(await generateWithHistoryWithMeta(...args)),
			credentialId,
		});
	}
	return adapter;
}
