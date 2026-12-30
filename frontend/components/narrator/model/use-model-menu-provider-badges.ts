import type { QuotaSnapshotEntry } from "@shared/quota-snapshot";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useLocalNumberPref } from "../../../hooks/useLocalPref";
import {
	selectQuotaEntries,
	useCommandCodeCliQuota,
	useQuotaSnapshots,
} from "../../../hooks/useQuotaSnapshots";
import {
	formatQuotaBadgeText,
	formatQuotaSummaryLines,
	pickLimitingWindow,
	QUOTA_LEVEL_COLORS,
	type QuotaPanelT,
	worstQuotaLevel,
} from "./quota-panel-view";
import { quotaSnapshotText, quotaSnapshotView } from "./quota-snapshot-view";
import { useQuotaNow } from "./QuotaPanelIndicator";
import type { QuotaBarSpec } from "./QuotaWindowBars";

/** Provider-neutral model-picker glyphs. Neither type describes an upstream payload. */
export interface ProviderQuotaBadge {
	text: string;
	color: string;
	tooltip?: string;
	bars?: QuotaBarSpec[];
	stale?: boolean;
}
export interface ProviderBalanceBadge {
	text: string;
	tooltip?: string;
	stale?: boolean;
}

interface BadgeSettings {
	customApiProviders?: unknown;
	nugProviders?: unknown;
	tokendance?: unknown;
	commandCode?: unknown;
	agent?: unknown;
}

/** Build the same window/amount presentation for every source, without reading detail. */
export function buildModelMenuProviderBadges(
	entries: QuotaSnapshotEntry[],
	now: number,
	t: QuotaPanelT,
	settingsData?: BadgeSettings,
	decimals?: number,
) {
	const disabled = new Set<string>();
	for (const values of [settingsData?.customApiProviders, settingsData?.nugProviders]) {
		if (!Array.isArray(values)) continue;
		for (const provider of values) {
			if (provider.disabled) disabled.add(provider.id);
		}
	}
	if ((settingsData?.tokendance as { disabled?: boolean } | undefined)?.disabled) {
		disabled.add("tokendance");
	}
	if ((settingsData?.commandCode as { disabled?: boolean } | undefined)?.disabled) {
		disabled.add("CommandCode");
	}
	const agentDisabled = (settingsData?.agent as { disabledProviders?: unknown } | undefined)
		?.disabledProviders;
	if (Array.isArray(agentDisabled)) {
		for (const prefix of agentDisabled) {
			if (typeof prefix === "string" && prefix) disabled.add(prefix);
		}
	}
	const groups = new Map<string, QuotaSnapshotEntry[]>();
	for (const entry of selectQuotaEntries(entries)) {
		if (disabled.has(entry.groupId) || disabled.has(entry.prefix)) continue;
		// Antigravity models always execute on the currently active account; keep inactive
		// accounts out of the model-picker badge so windows stay clean and unambiguous.
		if (entry.templateId === "antigravity" && entry.primary === false) continue;
		const group = groups.get(entry.prefix) ?? [];
		group.push(entry);
		groups.set(entry.prefix, group);
	}
	const providerBadges: Record<string, ProviderQuotaBadge> = {};
	const providerBalances: Record<string, ProviderBalanceBadge> = {};
	for (const [prefix, group] of groups) {
		const views = group.map((entry) => quotaSnapshotView(entry.snapshot, prefix, t, now, decimals));
		const windows = views.flatMap((view, index) => {
			const entry = group[index];
			const plan = entry?.snapshot?.plan;
			const entryLabel =
				group.length > 1
					? entry?.templateId === "antigravity" && plan
						? /^gemini/i.test(plan)
							? "Gemini"
							: /claude|gpt/i.test(plan)
								? "Claude/GPT"
								: plan
						: String(index + 1)
					: null;
			return view.windows.map((window) => ({
				...window,
				id: `${index}:${window.id}`,
				label: entryLabel ? `${entryLabel} · ${window.label}` : window.label,
			}));
		});
		const failed = views.some((view) => view.failed);
		if (windows.length) {
			const level = worstQuotaLevel(windows.map((window) => window.level));
			const combined = {
				...views[0],
				windows,
				limiting: pickLimitingWindow(windows),
				level,
				failed,
			};
			providerBadges[prefix] = {
				text: formatQuotaBadgeText(combined, t),
				color: QUOTA_LEVEL_COLORS[level],
				tooltip: formatQuotaSummaryLines(combined, now, t).join("\n"),
				bars: windows,
				stale: failed,
			};
		}
		const balances = group.flatMap((entry) =>
			entry.snapshot?.balances.length &&
			(entry.snapshot.expiresAt == null ||
				!Number.isFinite(entry.snapshot.expiresAt) ||
				entry.snapshot.expiresAt > now)
				? [quotaSnapshotText({ ...entry.snapshot, windows: [] }, t, now, decimals)]
				: [],
		);
		if (balances.length) {
			// Do not sum balances: separate credentials can share an upstream wallet.
			providerBalances[prefix] = {
				text: balances.map((balance) => balance.balance).join(" / "),
				tooltip: balances.map((balance) => balance.detailsText).join("\n"),
				stale: failed,
			};
		} else if (!windows.length && group.some((entry) => entry.supported !== false)) {
			providerBadges[prefix] = {
				text: views[0].unavailableText,
				color: "gray",
				tooltip: failed ? t("quotaPanel.staleHint") : undefined,
				stale: failed,
			};
		}
	}
	return {
		providerBadges: Object.keys(providerBadges).length ? providerBadges : undefined,
		providerBalances: Object.keys(providerBalances).length ? providerBalances : undefined,
	};
}

/** One shared cache/query for windows, wallets, subscriptions and stream balances. */
export function useModelMenuProviderBadges(
	settingsData: BadgeSettings | undefined,
	enabled: boolean,
) {
	const { t } = useTranslation("narrator");
	const { data } = useQuotaSnapshots(enabled);
	useCommandCodeCliQuota(enabled);
	const now = useQuotaNow(enabled);
	const [decimals] = useLocalNumberPref("narrafork_balance_decimals");
	return useMemo(
		() => buildModelMenuProviderBadges(data?.entries ?? [], now, t, settingsData, decimals),
		[data, settingsData, t, now, decimals],
	);
}
