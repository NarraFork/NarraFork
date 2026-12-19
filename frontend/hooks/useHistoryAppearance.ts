import { appearanceDefinition } from "@shared/appearance-preferences";
import { setTypography } from "@shared/pretext-layout/typography";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { getAuthSnapshot } from "../lib/api/client";
import type { UIPreferences } from "../lib/api/settings";
import { appearanceStore } from "../lib/appearance-preference-store";
import instance, {
	ensureI18nNamespaces,
	getNamespacesForPath,
	normalizeLanguage,
} from "../lib/i18n";
import { ensureTypographyCssVars } from "../lib/typography-css-vars";
import {
	type TypographyPreferences,
	typographyFromPreferences,
} from "../lib/typography-preferences";
import type { useUserPreferences } from "./useUserPreferences";

export const HISTORY_APPEARANCE_WAIT_MS = 1_500;

type LayoutPrefs = TypographyPreferences &
	Pick<UIPreferences, "showTokenUsage" | "compactAuxiliaryContent" | "autoLoadOlderMessages"> & {
		centeredColumn: boolean;
		language?: UIPreferences["language"];
	};
interface HistoryAppearance {
	ready: boolean;
	prefs?: LayoutPrefs;
	failed?: boolean;
	admitFallback?: () => void;
	retainFallback?: () => () => void;
}

// Public shares have no authenticated shell. Do not issue an account query or
// wait for one just because this browser happens to have a token.
export const HistoryAppearanceContext = createContext<HistoryAppearance>({ ready: true });

export function useHistoryLayoutPreferences() {
	const { ready, prefs, failed, admitFallback, retainFallback } =
		useContext(HistoryAppearanceContext);
	useLayoutEffect(() => retainFallback?.(), [retainFallback]);
	useEffect(() => {
		if (ready || !admitFallback) return;
		if (failed) return admitFallback();
		const timer = setTimeout(admitFallback, HISTORY_APPEARANCE_WAIT_MS);
		return () => clearTimeout(timer);
	}, [ready, failed, admitFallback]);
	return { ready, prefs };
}

/** The same local/pending/account precedence as useUserPreferences. On loss of
 * identity default rather than borrowing another reader's cached typography. */
function layoutSnapshot(): LayoutPrefs {
	const { userId } = getAuthSnapshot();
	const scoped = userId && appearanceStore.getUserId() === userId;
	const value = (
		key: Exclude<keyof LayoutPrefs, "centeredColumn"> | "narrafork_narrator_centered_column",
	) => (scoped ? appearanceStore.get(key) : appearanceDefinition(key).fallback);
	return {
		narratorFontScalePercent: value("narratorFontScalePercent") as number,
		narratorLetterSpacingPercent: value("narratorLetterSpacingPercent") as number,
		narratorLineHeightV2Percent: value("narratorLineHeightV2Percent") as number,
		narratorParagraphScalePercent: value("narratorParagraphScalePercent") as number,
		showTokenUsage: value("showTokenUsage") as boolean,
		compactAuxiliaryContent: value("compactAuxiliaryContent") as boolean,
		autoLoadOlderMessages: value("autoLoadOlderMessages") as boolean,
		centeredColumn: value("narrafork_narrator_centered_column") as boolean,
	};
}

/** Both authenticated shells own the one typography source and language. Publish
 * admission only after hydration, typography and locale application, not on HTTP
 * success. Admission is per login, not per list or background preference read. */
export function useHistoryAppearance(query: ReturnType<typeof useUserPreferences>) {
	const generation = query.queryKey[3];
	const effective = query.appearanceReady ? query.data : undefined;
	// The effective projection changes on every appearance store revision.
	const prefs = useMemo<LayoutPrefs | undefined>(
		() => (effective ? { ...layoutSnapshot(), language: effective.language } : undefined),
		[effective],
	);
	const [applied, setApplied] = useState<number>();
	const [hold, setHold] = useState<{
		generation: number;
		prefs: LayoutPrefs;
		baseline?: LayoutPrefs;
	}>();
	const fallback = hold?.generation === generation ? hold : undefined;
	const layout = fallback?.prefs ?? prefs;
	const language = layout?.language;
	const ready = !query.hasToken || (!!layout && applied === generation);
	const failed = !effective && (query.isError || query.identityFailed);

	useLayoutEffect(() => {
		ensureTypographyCssVars();
		if (layout) setTypography(typographyFromPreferences(layout));
	}, [layout]);

	// Do not depend on the current language: a manual switch must not be rolled
	// back by stale backend preferences. Check ownership again after chunk loading.
	const hasLayout = !!layout;
	useEffect(() => {
		if (!hasLayout) {
			setApplied(undefined);
			return;
		}
		const current = () => normalizeLanguage(instance.resolvedLanguage ?? instance.language);
		const initial = current();
		if (!language || normalizeLanguage(language) === initial) {
			setApplied(generation);
			return;
		}
		let cancelled = false;
		const active = () => !cancelled && generation === getAuthSnapshot().generation;
		void (async () => {
			try {
				await ensureI18nNamespaces(getNamespacesForPath(window.location.pathname), language);
				if (active() && current() === initial) await instance.changeLanguage(language);
			} catch (error) {
				if (active()) console.warn("Failed to apply preferred language", error);
			} finally {
				if (active()) setApplied(generation);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [generation, hasLayout, language]);

	// Only a waiting list starts a deadline. If it expires, retain the scoped
	// fallback while readers are mounted. A late first response sets a baseline,
	// not a second layout. Later edits apply only the changed fields (a font
	// edit must not also switch to the previously delayed language).
	const controls = useMemo(() => {
		let readers = 0;
		return {
			admitFallback: () => {
				if (getAuthSnapshot().generation !== generation) return;
				const snapshot = layoutSnapshot();
				setHold((old) => (old?.generation === generation ? old : { generation, prefs: snapshot }));
			},
			retainFallback: () => {
				readers++;
				return () => {
					if (--readers === 0) setHold((old) => (old?.generation === generation ? undefined : old));
				};
			},
		};
	}, [generation]);
	useEffect(() => {
		if (!fallback || !prefs) return;
		if (!fallback.baseline) {
			setHold({ ...fallback, baseline: prefs });
			return;
		}
		let next: LayoutPrefs | undefined;
		for (const key of Object.keys(prefs) as (keyof LayoutPrefs)[]) {
			if (fallback.baseline[key] === prefs[key]) continue;
			next ??= { ...fallback.prefs };
			Object.assign(next, { [key]: prefs[key] });
		}
		if (next) setHold({ ...fallback, prefs: next, baseline: prefs });
	}, [fallback, prefs]);
	const pinned = !!fallback;
	return useMemo<HistoryAppearance>(
		() => ({
			ready,
			prefs: layout,
			failed,
			admitFallback: controls.admitFallback,
			retainFallback: pinned ? controls.retainFallback : undefined,
		}),
		[ready, layout, failed, controls, pinned],
	);
}
