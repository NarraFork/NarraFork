/** In-memory API-key routing shared by templates; no adapter construction or quota restore. */
import { type QuotaSnapshot, quotaUnusableUntil } from "@shared/quota-snapshot";
import { keyCooldown } from "../agent/pooled-provider";
import { peekProviderKeyStore, withProviderKey } from "../provider-keys";
import { quotaStore, STREAM_QUOTA_SOURCE } from "./quota-store";
import type { SourceGroupView } from "./source-groups";

export interface RoutingPreview {
	label?: string;
	resetsAt?: number;
	rotating?: boolean;
}

export interface CredentialRouting {
	hasAvailableCredentials: (group: SourceGroupView, now: number, model?: string) => boolean;
	routingPreview: (group: SourceGroupView, now: number) => RoutingPreview | null;
}

type KeyConfig = { apiKey: string };
type Block = { blocked: boolean; until?: number };

/** Stream-only balances have no refill probe of their own; periodically allow a fresh attempt. */
export const STREAM_BALANCE_MAX_AGE_MS = 60_000;

/** Unknown/error/unlimited balances are not zero; different currencies may fund a request. */
function quotaBlock(snapshot: QuotaSnapshot | undefined, now: number, checkBalances = true): Block {
	if (!snapshot || snapshot.error) return { blocked: false };
	const balances = snapshot.balances;
	if (
		checkBalances &&
		balances.length > 0 &&
		balances.every(
			(balance) =>
				!balance.unlimited &&
				typeof balance.remaining === "number" &&
				Number.isFinite(balance.remaining) &&
				balance.remaining <= 0,
		)
	) {
		return { blocked: true };
	}
	const exhausted = snapshot.windows.filter(
		(window) =>
			typeof window.usedRatio === "number" &&
			window.usedRatio >= 1 &&
			(window.resetsAt === null || window.resetsAt > now),
	);
	if (!exhausted.length) return { blocked: false };
	return {
		blocked: true,
		...(exhausted.every((window) => window.resetsAt !== null) && {
			until: Math.max(...exhausted.map((window) => window.resetsAt as number)),
		}),
	};
}

function combine(blocks: Block[]): Block {
	const blocked = blocks.filter((block) => block.blocked);
	return {
		blocked: blocked.length > 0,
		...(blocked.length > 0 &&
			blocked.every((block) => block.until !== undefined) && {
				until: Math.max(...blocked.map((block) => block.until as number)),
			}),
	};
}

/** Group/owner spelling is resolved by the key facade, including legacy NUG and builtins. */
export function keyRouting<T extends KeyConfig>(
	configOf: (group: SourceGroupView) => T | undefined,
	identity: (config: T) => string,
	options: {
		/** Command Code can use CLI auth; do not read auth.json to prove readiness here. */
		allowUnconfigured?: boolean;
		/** OpenCode's optional wallet is a fallback, not a prerequisite for its plan. */
		probeBalanceIsFallback?: boolean;
		streamIdentity?: (config: T) => string;
		/** Model-specific transport constraints are checked on the same credential as quota. */
		isEligible?: (config: T, model?: string) => boolean;
		/** Source owner decides comparable balance authority; generic windows/errors stay separate. */
		balanceSources?: (
			probe: QuotaSnapshot | undefined,
			stream: QuotaSnapshot | undefined,
			now: number,
			streamMaxAgeMs: number,
		) => { probe: boolean; stream: boolean };
	} = {},
): CredentialRouting {
	function state(group: SourceGroupView, now: number, model?: string) {
		const config = configOf(group);
		const stored = peekProviderKeyStore()?.listGroup(group.id) ?? [];
		const keys = stored.length
			? stored.filter((key) => !key.disabled && !!key.apiKey)
			: config?.apiKey
				? [{ id: group.id, apiKey: config.apiKey, label: "", priority: 0 }]
				: [];
		const candidates = keys.map((key) => {
			const current = config && withProviderKey(config, key);
			const failure = keyCooldown(key.id, now, false);
			const stream =
				current && options.streamIdentity
					? quotaStore.peekForIdentity(key.id, options.streamIdentity(current), STREAM_QUOTA_SOURCE)
					: undefined;
			const probe = current && quotaStore.peekForIdentity(key.id, identity(current));
			const balances = options.balanceSources?.(probe, stream, now, STREAM_BALANCE_MAX_AGE_MS);
			const block = combine([
				{ blocked: !!current && options.isEligible?.(current, model) === false },
				{
					blocked: !!failure && failure.reason !== "rate_limited",
					until: failure?.until,
				},
				// No `until`: this is when to look again, not a promised recovery. A stream's own
				// expiry only dates its numbers, so just the direct probe counts here.
				{ blocked: quotaUnusableUntil(probe, now) !== undefined },
				quotaBlock(probe, now, !options.probeBalanceIsFallback && (balances?.probe ?? true)),
				// Only the owner's comparable NUG balance choice changes; windows remain independent.
				quotaBlock(
					stream,
					now,
					balances?.stream ?? (!!stream && now - stream.fetchedAt < STREAM_BALANCE_MAX_AGE_MS),
				),
			]);
			return { key, block, rateLimited: failure?.reason === "rate_limited" };
		});
		return {
			candidates,
			cli: stored.length === 0 && !config?.apiKey && !!options.allowUnconfigured,
		};
	}
	return {
		hasAvailableCredentials(group, now, model) {
			const { candidates, cli } = state(group, now, model);
			return cli || candidates.some(({ block }) => !block.blocked);
		},
		routingPreview(group, now) {
			const { candidates } = state(group, now);
			const ready = candidates.filter(({ block }) => !block.blocked);
			const reset = candidates.reduce<number | undefined>((earliest, { block }) => {
				if (block.until === undefined) return earliest;
				return earliest === undefined ? block.until : Math.min(earliest, block.until);
			}, undefined);
			// Cooling pools still fall back to a key; its label is independent of availability.
			const chosen =
				ready.find(({ rateLimited }) => !rateLimited) ??
				ready[0] ??
				candidates.find(({ block }) => block.until === reset) ??
				candidates[0];
			return {
				...(chosen?.key.label ? { label: chosen.key.label } : {}),
				...(!ready.length && reset !== undefined ? { resetsAt: reset } : {}),
			};
		},
	};
}
