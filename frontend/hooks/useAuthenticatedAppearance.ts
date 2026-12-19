import {
	type MantineColorScheme,
	useComputedColorScheme,
	useMantineColorScheme,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import {
	appearanceStore,
	subscribeAppearancePreferences,
} from "../lib/appearance-preference-store";
import { setStreamAnimDurationMs } from "../lib/stream-anim-duration";
import { useHistoryAppearance } from "./useHistoryAppearance";
import { useLocalNumberPref, useLocalPref } from "./useLocalPref";
import type { useUserPreferences } from "./useUserPreferences";
import { useUserPreferencesChangeSync } from "./useUserPreferencesChangeSync";

/** Presentation and account-preference invalidation shared by app and standalone windows. */
export function useAuthenticatedAppearance(preferences: ReturnType<typeof useUserPreferences>) {
	const { t: settingsText } = useTranslation("settings");
	useUserPreferencesChangeSync();
	const theme = useSyncExternalStore(
		subscribeAppearancePreferences,
		() => appearanceStore.get("colorScheme"),
		() => "auto",
	) as MantineColorScheme;
	const syncError = useSyncExternalStore(
		subscribeAppearancePreferences,
		() => appearanceStore.error,
		() => null,
	);
	const { setColorScheme } = useMantineColorScheme();
	useEffect(() => {
		setColorScheme(theme);
	}, [theme, setColorScheme]);
	useEffect(() => {
		if (syncError)
			notifications.show({ color: "red", message: settingsText("appearanceSyncFailed") });
	}, [syncError, settingsText]);
	const [oledMode] = useLocalPref("narrafork_oled");
	const [advancedAnim] = useLocalPref("narrafork_advanced_anim");
	const [blurInMs] = useLocalNumberPref("narrafork_blur_in_ms");
	const [streamTokenMs] = useLocalNumberPref("narrafork_stream_token_ms");
	const computedScheme = useComputedColorScheme("dark");

	// Sync OLED mode data attribute on <html>
	useEffect(() => {
		const html = document.documentElement;
		if (oledMode) {
			html.setAttribute("data-oled", "true");
		} else {
			html.removeAttribute("data-oled");
		}
	}, [oledMode]);

	// Sync advanced animation data attribute on <html>
	useEffect(() => {
		const html = document.documentElement;
		if (advancedAnim) {
			html.setAttribute("data-advanced-anim", "true");
		} else {
			html.removeAttribute("data-advanced-anim");
		}
	}, [advancedAnim]);

	// Publish the configured blur-in duration as a CSS variable on <html>.
	// Removing it (rather than writing the default) when advanced animation is
	// off keeps the stylesheet's own fallback as the single source of the default.
	useEffect(() => {
		const html = document.documentElement;
		if (advancedAnim) {
			html.style.setProperty("--nf-blur-in-duration", `${blurInMs}ms`);
		} else {
			html.style.removeProperty("--nf-blur-in-duration");
		}
	}, [advancedAnim, blurInMs]);

	// The streaming per-grapheme fade has TWO consumers that must agree: the CSS
	// animation and the JS retirement clock in stream-token-anim, which decides
	// when a grapheme's span may be folded back into static text. A JS duration
	// SHORTER than the CSS one seals spans mid-animation and snaps the character
	// to its end state — so both are written here, from one value, in one effect.
	//
	// The JS side is set first: it only takes effect on the next animation frame,
	// while the CSS var applies to spans already on screen. Setting the (longer)
	// clock before the (shorter) CSS duration can only over-retain spans for a
	// frame, which is invisible; the reverse order truncates fades in flight.
	useEffect(() => {
		setStreamAnimDurationMs(streamTokenMs);
		const html = document.documentElement;
		html.style.setProperty("--nf-stream-token-duration", `${streamTokenMs}ms`);
	}, [streamTokenMs]);

	// Sync theme-color meta tag with actual background color
	useEffect(() => {
		const color = computedScheme === "dark" ? (oledMode ? "#000000" : "#1a1b1e") : "#ffffff";
		for (const el of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
			el.setAttribute("content", color);
		}
	}, [computedScheme, oledMode]);

	return useHistoryAppearance(preferences);
}
