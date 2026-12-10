import { Group, NumberInput, SegmentedControl, Slider, Stack, Text, Title } from "@mantine/core";
import type { AppearancePreferenceKey } from "@shared/appearance-preferences";
import {
	DEFAULT_PASTE_ATTACHMENT_CHARS,
	PASTE_ATTACHMENT_CHARS_MAX,
	PASTE_ATTACHMENT_CHARS_MIN,
} from "@shared/composer-paste";
import {
	DEFAULT_TYPOGRAPHY,
	setTypography,
	TYPOGRAPHY_RANGE,
} from "@shared/pretext-layout/typography";
import type { UseMutationResult } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocalPref } from "../../hooks/useLocalPref";
import {
	pluginThemeKey,
	usePluginAvailableThemes,
	usePluginThemePref,
} from "../../hooks/usePluginThemes";
import { typographyPreferencePatch } from "../../lib/typography-preferences";
import { LanguageSwitcher } from "../LanguageSwitcher";
import { BackgroundCard } from "../settings/BackgroundCard";
import { ThemeColorCard } from "../settings/ThemeColorCard";
import { ThemeSwitcher } from "../ThemeSwitcher";
import { TERMINAL_THEMES } from "../terminal/terminal-theme";
import {
	AppearanceCustomSyncSwitch,
	AppearancePreferenceRow,
	AppearanceSelect as Select,
	AppearanceSwitch as Switch,
} from "./AppearanceSyncControl";

// biome-ignore lint/suspicious/noExplicitAny: dynamic prefs type
type AnyPrefs = any;
// biome-ignore lint/suspicious/noExplicitAny: mutation hook type
type AnyMutation = UseMutationResult<any, any, any, any>;

export interface AppearanceSectionProps {
	userPrefs: AnyPrefs;
	updateUserPref: AnyMutation;
	oledMode: boolean;
	setOledMode: (v: boolean) => void;
	isFullscreen: boolean;
	setIsFullscreen: (v: boolean) => void;
	wakeLock: boolean;
	setWakeLock: (v: boolean) => void;
	advancedAnim: boolean;
	setAdvancedAnim: (v: boolean) => void;
	blurInMs: number;
	setBlurInMs: (v: number) => void;
	streamTokenMs: number;
	setStreamTokenMs: (v: number) => void;
	expandReasoning: boolean;
	setExpandReasoning: (v: boolean) => void;
	centeredColumn: boolean;
	setCenteredColumn: (v: boolean) => void;
	lodAltGesture: boolean;
	setLodAltGesture: (v: boolean) => void;
	/** 整轮折叠（已完成的轮折成一条「已处理 Xm Ys」），与详细程度档位独立。 */
	roundFolding: boolean;
	setRoundFolding: (v: boolean) => void;
}

/**
 * One typography slider.
 *
 * Same two-phase contract as the docked panel's knob: the drag writes the module
 * (visible immediately, and cheap) while the preference is saved once on release.
 * Writing per frame would re-measure every open transcript on every pointer move.
 */
function TypographyKnob({
	preferenceKey,
	label,
	description,
	value,
	min,
	max,
	step,
	marks,
	onPreview,
	onCommit,
}: {
	preferenceKey: AppearancePreferenceKey;
	label: string;
	description: string;
	value: number;
	min: number;
	max: number;
	step: number;
	marks: { value: number; label: string }[];
	onPreview: (value: number) => void;
	onCommit: (value: number) => void;
}) {
	const [dragging, setDragging] = useState<number | null>(null);
	return (
		<AppearancePreferenceRow preferenceKey={preferenceKey} label={label}>
			<Stack gap={4}>
				<Group justify="space-between" wrap="nowrap" gap="xs">
					<Text size="sm" fw={500}>
						{label}
					</Text>
					<Text size="xs" c="dimmed">
						{`${dragging ?? value}%`}
					</Text>
				</Group>
				<Text size="xs" c="dimmed">
					{description}
				</Text>
				<Slider
					value={dragging ?? value}
					onChange={(next) => {
						setDragging(next);
						onPreview(next);
					}}
					onChangeEnd={(next) => {
						setDragging(null);
						onCommit(next);
					}}
					min={min}
					max={max}
					step={step}
					label={(v) => `${v}%`}
					marks={marks}
					mb="md"
				/>
			</Stack>
		</AppearancePreferenceRow>
	);
}

export function AppearanceSection({
	userPrefs,
	updateUserPref,
	oledMode,
	setOledMode,
	isFullscreen,
	setIsFullscreen,
	wakeLock,
	setWakeLock,
	advancedAnim,
	setAdvancedAnim,
	blurInMs,
	setBlurInMs,
	streamTokenMs,
	setStreamTokenMs,
	expandReasoning,
	setExpandReasoning,
	centeredColumn,
	setCenteredColumn,
	lodAltGesture,
	setLodAltGesture,
	roundFolding,
	setRoundFolding,
}: AppearanceSectionProps) {
	const { t } = useTranslation("settings");
	const [bottomSpacingResize, setBottomSpacingResize] = useLocalPref(
		"narrafork_narrator_bottom_spacing_resize",
	);
	const [localFontSize, setLocalFontSize] = useState<number | null>(null);
	const [localPasteChars, setLocalPasteChars] = useState<number | string | null>(null);
	const [localBlurInMs, setLocalBlurInMs] = useState<number | null>(null);
	const [localStreamTokenMs, setLocalStreamTokenMs] = useState<number | null>(null);
	const { themes: availableThemes, setEnabled: setThemeEnabled } = usePluginAvailableThemes();
	const [pluginThemePref, setPluginThemePref] = usePluginThemePref();

	return (
		<Stack>
			<AppearanceCustomSyncSwitch />
			{/* Theme */}
			<Title order={5}>{t("themeSubSection")}</Title>
			<AppearancePreferenceRow preferenceKey="colorScheme" label={t("themeSubSection")}>
				<ThemeSwitcher />
			</AppearancePreferenceRow>
			<Switch
				preferenceKey="narrafork_oled"
				label={t("oledMode")}
				description={t("oledModeDesc")}
				checked={oledMode}
				onChange={(e) => setOledMode(e.currentTarget.checked)}
			/>
			{availableThemes.length > 0 && (
				<Select
					preferenceKey="pluginTheme"
					label={t("pluginTheme")}
					description={t("pluginThemeDesc")}
					data={[
						{ value: "", label: t("pluginThemeDefault") },
						...availableThemes.map((theme) => ({
							value: pluginThemeKey(theme),
							label: theme.title,
						})),
					]}
					value={pluginThemePref ?? ""}
					onChange={(v) => {
						// Selecting a theme enables it for this user (if not already) and
						// sets it as the active device preference. Choosing "None" only
						// clears the active preference; it does not disable the theme.
						if (!v) {
							setPluginThemePref(null);
							return;
						}
						const theme = availableThemes.find((it) => pluginThemeKey(it) === v);
						if (theme && !theme.enabled) {
							void setThemeEnabled(theme.pluginId, theme.themeId, true);
						}
						setPluginThemePref(v);
					}}
					allowDeselect={false}
				/>
			)}

			<ThemeColorCard />
			<BackgroundCard />

			{/* Display */}
			<Title order={5} mt="sm">
				{t("displaySubSection")}
			</Title>
			<Switch
				preferenceKey="narrafork_fullscreen"
				label={t("ignoreSafeArea")}
				description={t("ignoreSafeAreaDesc")}
				checked={isFullscreen}
				onChange={(e) => {
					const on = e.currentTarget.checked;
					setIsFullscreen(on);
					localStorage.setItem("narrafork_fullscreen", String(on));
					if (on) {
						document.documentElement.requestFullscreen?.().catch(() => {});
					} else if (document.fullscreenElement) {
						document.exitFullscreen?.().catch(() => {});
					}
				}}
			/>
			<Switch
				preferenceKey="recentTabsShowDirectory"
				label={t("recentTabsShowDirectory")}
				description={t("recentTabsShowDirectoryDesc")}
				checked={userPrefs?.recentTabsShowDirectory ?? false}
				onChange={(e) =>
					updateUserPref.mutate({ recentTabsShowDirectory: e.currentTarget.checked })
				}
			/>
			<Switch
				preferenceKey="narrafork_narrator_bottom_spacing_resize"
				label={t("bottomSpacingResize")}
				description={t("bottomSpacingResizeDesc")}
				checked={bottomSpacingResize}
				onChange={(e) => setBottomSpacingResize(e.currentTarget.checked)}
			/>
			<Switch
				preferenceKey="narrafork_wakelock"
				label={t("wakeLock")}
				description={t("wakeLockDesc")}
				checked={wakeLock}
				onChange={(e) => setWakeLock(e.currentTarget.checked)}
			/>
			<Switch
				preferenceKey="narrafork_advanced_anim"
				label={t("advancedAnimation")}
				description={t("advancedAnimationDesc")}
				checked={advancedAnim}
				onChange={(e) => setAdvancedAnim(e.currentTarget.checked)}
			/>
			{/* Duration of the card-level blur-in. Shown always but disabled while the
			    switch above is off, so the control that owns it stays discoverable
			    instead of appearing out of nowhere after a toggle. Local state during
			    the drag keeps the slider responsive; the pref is written on release. */}
			<AppearancePreferenceRow preferenceKey="narrafork_blur_in_ms" label={t("blurInDuration")}>
				<Stack gap={4} ml="xl" opacity={advancedAnim ? 1 : 0.5}>
					<Text size="sm" fw={500}>
						{t("blurInDuration")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("blurInDurationDesc")}
					</Text>
					<Slider
						disabled={!advancedAnim}
						value={localBlurInMs ?? blurInMs}
						onChange={setLocalBlurInMs}
						onChangeEnd={(v) => {
							setLocalBlurInMs(null);
							setBlurInMs(v);
						}}
						min={0}
						max={2000}
						step={50}
						label={(v) => (v === 0 ? t("blurInDurationInstant") : `${v}ms`)}
						marks={[
							{ value: 0, label: t("blurInDurationInstant") },
							{ value: 400, label: "400ms" },
							{ value: 1000, label: "1s" },
							{ value: 2000, label: "2s" },
						]}
						mb="md"
					/>
				</Stack>
			</AppearancePreferenceRow>
			{/* Duration of the streaming per-grapheme fade. Both renderers (the virtual
			    list and the classic one) follow this value. Note the setting is a
			    request, not a guarantee: past ~1s a fast stream hits the live-span cap
			    in stream-token-anim and the oldest graphemes seal early, so the fade
			    shortens on its own. The description text says so. */}
			<AppearancePreferenceRow
				preferenceKey="narrafork_stream_token_ms"
				label={t("streamTokenDuration")}
			>
				<Stack gap={4} ml="xl" opacity={advancedAnim ? 1 : 0.5}>
					<Text size="sm" fw={500}>
						{t("streamTokenDuration")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("streamTokenDurationDesc")}
					</Text>
					<Slider
						disabled={!advancedAnim}
						value={localStreamTokenMs ?? streamTokenMs}
						onChange={setLocalStreamTokenMs}
						onChangeEnd={(v) => {
							setLocalStreamTokenMs(null);
							setStreamTokenMs(v);
						}}
						min={0}
						max={5000}
						step={20}
						label={(v) => (v === 0 ? t("blurInDurationInstant") : `${v}ms`)}
						marks={[
							{ value: 0, label: t("blurInDurationInstant") },
							{ value: 320, label: "320ms" },
							{ value: 2500, label: "2.5s" },
							{ value: 5000, label: "5s" },
						]}
						mb="md"
					/>
				</Stack>
			</AppearancePreferenceRow>
			<Switch
				preferenceKey="narrafork_narrator_centered_column"
				label={t("narratorCenteredColumn")}
				description={t("narratorCenteredColumnDesc")}
				checked={centeredColumn}
				onChange={(e) => setCenteredColumn(e.currentTarget.checked)}
			/>
			<Switch
				preferenceKey="narrafork_lod_alt_gesture"
				label={t("lodAltGesture")}
				description={t("lodAltGestureDesc")}
				checked={lodAltGesture}
				onChange={(e) => setLodAltGesture(e.currentTarget.checked)}
			/>
			<Switch
				preferenceKey="narrafork_round_folding"
				label={t("roundFolding")}
				description={t("roundFoldingDesc")}
				checked={roundFolding}
				onChange={(e) => setRoundFolding(e.currentTarget.checked)}
			/>
			<Select
				preferenceKey="compactAuxiliaryContent"
				label={t("auxiliaryContentDisplay")}
				description={t("auxiliaryContentDisplayDesc")}
				value={userPrefs?.compactAuxiliaryContent === false ? "legacy" : "compact"}
				data={[
					{ value: "compact", label: t("auxiliaryContentDisplayCompact") },
					{ value: "legacy", label: t("auxiliaryContentDisplayLegacy") },
				]}
				allowDeselect={false}
				disabled={!userPrefs || updateUserPref.isPending}
				onChange={(value) => {
					if (value) updateUserPref.mutate({ compactAuxiliaryContent: value === "compact" });
				}}
			/>
			{/* Narrator typography — the same three knobs the in-session Typography panel
			    exposes. Both write the SAME user preference; this surface exists so the
			    controls are reachable without opening a conversation, while the docked
			    panel exists so they can be judged against real content. */}
			<Title order={5} mt="sm">
				{t("narratorTypographySubSection")}
			</Title>
			<Text size="xs" c="dimmed">
				{t("narratorTypographyDesc")}
			</Text>
			<TypographyKnob
				preferenceKey="narratorFontScalePercent"
				label={t("narratorFontScale")}
				description={t("narratorFontScaleDesc")}
				value={userPrefs?.narratorFontScalePercent ?? DEFAULT_TYPOGRAPHY.fontScalePercent}
				min={TYPOGRAPHY_RANGE.fontScalePercent.min}
				max={TYPOGRAPHY_RANGE.fontScalePercent.max}
				step={5}
				marks={[
					{ value: 70, label: "70%" },
					{ value: 100, label: "100%" },
					{ value: 180, label: "180%" },
				]}
				onPreview={(v) => setTypography({ fontScalePercent: v })}
				onCommit={(v) => updateUserPref.mutate(typographyPreferencePatch({ fontScalePercent: v }))}
			/>
			<TypographyKnob
				preferenceKey="narratorLetterSpacingPercent"
				label={t("narratorLetterSpacing")}
				description={t("narratorLetterSpacingDesc")}
				value={userPrefs?.narratorLetterSpacingPercent ?? DEFAULT_TYPOGRAPHY.letterSpacingPercent}
				min={TYPOGRAPHY_RANGE.letterSpacingPercent.min}
				max={TYPOGRAPHY_RANGE.letterSpacingPercent.max}
				step={1}
				marks={[
					{ value: -5, label: "-5%" },
					{ value: 0, label: "0" },
					{ value: 25, label: "25%" },
				]}
				onPreview={(v) => setTypography({ letterSpacingPercent: v })}
				onCommit={(v) =>
					updateUserPref.mutate(typographyPreferencePatch({ letterSpacingPercent: v }))
				}
			/>
			<TypographyKnob
				preferenceKey="narratorLineHeightV2Percent"
				label={t("narratorLineHeight")}
				description={t("narratorLineHeightDesc")}
				value={userPrefs?.narratorLineHeightV2Percent ?? DEFAULT_TYPOGRAPHY.lineHeightScalePercent}
				min={TYPOGRAPHY_RANGE.lineHeightScalePercent.min}
				max={TYPOGRAPHY_RANGE.lineHeightScalePercent.max}
				step={5}
				marks={[
					{
						value: TYPOGRAPHY_RANGE.lineHeightScalePercent.min,
						label: `${TYPOGRAPHY_RANGE.lineHeightScalePercent.min}%`,
					},
					{ value: 100, label: "100%" },
					{
						value: TYPOGRAPHY_RANGE.lineHeightScalePercent.max,
						label: `${TYPOGRAPHY_RANGE.lineHeightScalePercent.max}%`,
					},
				]}
				onPreview={(v) => setTypography({ lineHeightScalePercent: v })}
				onCommit={(v) =>
					updateUserPref.mutate(typographyPreferencePatch({ lineHeightScalePercent: v }))
				}
			/>
			<TypographyKnob
				preferenceKey="narratorParagraphScalePercent"
				label={t("narratorParagraphScale")}
				description={t("narratorParagraphScaleDesc")}
				value={userPrefs?.narratorParagraphScalePercent ?? DEFAULT_TYPOGRAPHY.paragraphScalePercent}
				min={TYPOGRAPHY_RANGE.paragraphScalePercent.min}
				max={TYPOGRAPHY_RANGE.paragraphScalePercent.max}
				step={5}
				marks={[
					{ value: 50, label: "50%" },
					{ value: 100, label: "100%" },
					{ value: 250, label: "250%" },
				]}
				onPreview={(v) => setTypography({ paragraphScalePercent: v })}
				onCommit={(v) =>
					updateUserPref.mutate(typographyPreferencePatch({ paragraphScalePercent: v }))
				}
			/>

			{/* Word Wrap */}
			<Title order={5} mt="sm">
				{t("wordWrapSubSection")}
			</Title>
			<Switch
				preferenceKey="wordWrapMarkdown"
				label={t("wordWrapMarkdown")}
				checked={userPrefs?.wordWrapMarkdown ?? true}
				onChange={(e) =>
					updateUserPref.mutate({
						wordWrapMarkdown: e.currentTarget.checked,
					})
				}
			/>
			<Switch
				preferenceKey="wordWrapCode"
				label={t("wordWrapCode")}
				checked={userPrefs?.wordWrapCode ?? true}
				onChange={(e) => updateUserPref.mutate({ wordWrapCode: e.currentTarget.checked })}
			/>
			<Switch
				preferenceKey="wordWrapDiff"
				label={t("wordWrapDiff")}
				checked={userPrefs?.wordWrapDiff ?? true}
				onChange={(e) => updateUserPref.mutate({ wordWrapDiff: e.currentTarget.checked })}
			/>

			<Switch
				preferenceKey="treatAsLocalAccess"
				label={t("treatAsLocalAccess")}
				description={t("treatAsLocalAccessDesc")}
				checked={userPrefs?.treatAsLocalAccess ?? false}
				disabled={updateUserPref.isPending}
				onChange={(e) => updateUserPref.mutate({ treatAsLocalAccess: e.currentTarget.checked })}
			/>

			{/* Recent Tabs */}
			<Title order={5} mt="sm">
				{t("recentTabsSubSection")}
			</Title>
			<Switch
				preferenceKey="addSubagentToRecentTabs"
				label={t("addSubagentToRecentTabs")}
				description={t("addSubagentToRecentTabsDesc")}
				checked={userPrefs?.addSubagentToRecentTabs ?? true}
				onChange={(e) =>
					updateUserPref.mutate({ addSubagentToRecentTabs: e.currentTarget.checked })
				}
			/>

			{/* Terminal */}
			<Title order={5} mt="sm">
				{t("terminalSubSection")}
			</Title>
			<Select
				preferenceKey="terminalTheme"
				label={t("terminalTheme")}
				data={[
					{ value: "auto", label: t("terminalThemeAuto") },
					...TERMINAL_THEMES.map((th) => ({
						value: th.key,
						label: th.label,
					})),
				]}
				value={userPrefs?.terminalTheme ?? "auto"}
				onChange={(v) => updateUserPref.mutate({ terminalTheme: v ?? "auto" })}
			/>
			<AppearancePreferenceRow preferenceKey="terminalFontSize" label={t("terminalFontSize")}>
				<Stack gap={4}>
					<Text size="sm" fw={500}>
						{t("terminalFontSize")}
					</Text>
					<Group>
						<Slider
							value={localFontSize ?? userPrefs?.terminalFontSize ?? 14}
							onChange={setLocalFontSize}
							onChangeEnd={(v) => {
								setLocalFontSize(null);
								updateUserPref.mutate({ terminalFontSize: v });
							}}
							min={8}
							max={32}
							step={1}
							style={{ flex: 1 }}
							marks={[
								{ value: 8, label: "8" },
								{ value: 14, label: "14" },
								{ value: 20, label: "20" },
								{ value: 32, label: "32" },
							]}
						/>
					</Group>
				</Stack>
			</AppearancePreferenceRow>

			{/* Language */}
			<Title order={5} mt="sm">
				{t("languageSubSection")}
			</Title>
			<AppearancePreferenceRow preferenceKey="language" label={t("languageSubSection")}>
				<LanguageSwitcher />
			</AppearancePreferenceRow>

			{/* Input */}
			<Title order={5} mt="sm">
				{t("inputSubSection")}
			</Title>
			<Stack gap={4}>
				<Text size="sm" fw={500}>
					{t("sendMode")}
				</Text>
				<Text size="xs" c="dimmed">
					{t("sendModeDesc")}
				</Text>
				<AppearancePreferenceRow preferenceKey="enterQueueMode" label={t("enterKeyBehavior")}>
					<Stack gap={4}>
						<Text size="xs" fw={500} mt={4}>
							{t("enterKeyBehavior")}
						</Text>
						<SegmentedControl
							value={userPrefs?.enterQueueMode ?? "turn"}
							onChange={(v) => updateUserPref.mutate({ enterQueueMode: v })}
							data={[
								{ value: "turn", label: t("queueMode_turn") },
								{ value: "tool", label: t("queueMode_tool") },
								{ value: "interrupt", label: t("queueMode_interrupt") },
							]}
						/>
					</Stack>
				</AppearancePreferenceRow>
				<AppearancePreferenceRow
					preferenceKey="ctrlEnterQueueMode"
					label={t("ctrlEnterKeyBehavior")}
				>
					<Stack gap={4}>
						<Text size="xs" fw={500} mt={4}>
							{t("ctrlEnterKeyBehavior")}
						</Text>
						<SegmentedControl
							value={userPrefs?.ctrlEnterQueueMode ?? "tool"}
							onChange={(v) => updateUserPref.mutate({ ctrlEnterQueueMode: v })}
							data={[
								{ value: "turn", label: t("queueMode_turn") },
								{ value: "tool", label: t("queueMode_tool") },
								{ value: "interrupt", label: t("queueMode_interrupt") },
							]}
						/>
					</Stack>
				</AppearancePreferenceRow>
				<AppearancePreferenceRow
					preferenceKey="composerPasteAttachmentChars"
					label={t("composerPasteAttachmentChars")}
				>
					<Stack gap={4}>
						<Text size="xs" fw={500} mt={4}>
							{t("composerPasteAttachmentChars")}
						</Text>
						<NumberInput
							aria-label={t("composerPasteAttachmentChars")}
							value={
								localPasteChars ??
								userPrefs?.composerPasteAttachmentChars ??
								DEFAULT_PASTE_ATTACHMENT_CHARS
							}
							// The raw edit (including "" while the box is being cleared) is what the
							// field shows; only `null` means "no edit in progress". Saving on every
							// render would either restore the saved value mid-typing or send a
							// value the API rejects.
							onChange={setLocalPasteChars}
							onBlur={() => {
								const typed = localPasteChars;
								setLocalPasteChars(null);
								// An emptied box is "not an edit", not "0" or the old value.
								if (typed === null || typed === "") return;
								const numeric = typeof typed === "number" ? typed : Number(typed);
								if (!Number.isFinite(numeric)) return;
								const next = Math.min(
									PASTE_ATTACHMENT_CHARS_MAX,
									Math.max(PASTE_ATTACHMENT_CHARS_MIN, Math.round(numeric)),
								);
								if (next !== userPrefs?.composerPasteAttachmentChars)
									updateUserPref.mutate({ composerPasteAttachmentChars: next });
							}}
							min={PASTE_ATTACHMENT_CHARS_MIN}
							max={PASTE_ATTACHMENT_CHARS_MAX}
							step={500}
							allowDecimal={false}
							style={{ maxWidth: 200 }}
						/>
						<Text size="xs" c="dimmed">
							{t("composerPasteAttachmentCharsDesc")}
						</Text>
					</Stack>
				</AppearancePreferenceRow>
				<Text size="xs" c="dimmed" mt={4}>
					{t("shiftEnterNewlineHint")}
				</Text>
			</Stack>

			{/* Session — per-user, kept here so non-admins can still reach them */}
			<Title order={5} mt="sm">
				{t("sessionSubSection")}
			</Title>
			<Switch
				preferenceKey="autoLoadOlderMessages"
				label={t("autoLoadOlderMessages")}
				description={t("autoLoadOlderMessagesDesc")}
				checked={userPrefs?.autoLoadOlderMessages ?? true}
				onChange={(e) =>
					updateUserPref.mutate({
						autoLoadOlderMessages: e.currentTarget.checked,
					})
				}
			/>
			<Switch
				preferenceKey="replyInUserLanguage"
				label={t("replyInUserLanguage")}
				description={t("replyInUserLanguageDesc")}
				checked={userPrefs?.replyInUserLanguage ?? true}
				onChange={(e) =>
					updateUserPref.mutate({
						replyInUserLanguage: e.currentTarget.checked,
					})
				}
			/>
			<Switch
				preferenceKey="narrafork_expand_reasoning"
				label={t("expandReasoning")}
				description={t("expandReasoningDesc")}
				checked={expandReasoning}
				onChange={(e) => setExpandReasoning(e.currentTarget.checked)}
			/>

			{/* Debug — per-user display toggles */}
			<Title order={5} mt="sm">
				{t("debugSubSection")}
			</Title>
			<Switch
				preferenceKey="showTokenUsage"
				label={t("showTokenUsage")}
				description={t("showTokenUsageDesc")}
				checked={userPrefs?.showTokenUsage ?? false}
				onChange={(e) =>
					updateUserPref.mutate({
						showTokenUsage: e.currentTarget.checked,
					})
				}
			/>
			<Switch
				preferenceKey="showOutputStats"
				label={t("showOutputStats")}
				description={t("showOutputStatsDesc")}
				checked={userPrefs?.showOutputStats ?? false}
				onChange={(e) =>
					updateUserPref.mutate({
						showOutputStats: e.currentTarget.checked,
					})
				}
			/>
		</Stack>
	);
}
