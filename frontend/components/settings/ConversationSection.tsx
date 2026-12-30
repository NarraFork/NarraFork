import { NumberInput, SegmentedControl, Stack, Text } from "@mantine/core";
import { MAX_BALANCE_DECIMALS } from "@shared/appearance-preferences";
import {
	DEFAULT_PASTE_ATTACHMENT_CHARS,
	PASTE_ATTACHMENT_CHARS_MAX,
	PASTE_ATTACHMENT_CHARS_MIN,
} from "@shared/composer-paste";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useLocalNumberPref, useLocalPref } from "../../hooks/useLocalPref";
import { DraftNumberInput } from "../common/DraftNumberInput";
import { LanguageSwitcher } from "../LanguageSwitcher";
import type { AppearanceSectionProps } from "./AppearanceSection";
import {
	AppearanceCustomSyncSwitch,
	AppearancePreferenceRow,
	AppearanceSwitch as Switch,
} from "./AppearanceSyncControl";
import { SettingsCard } from "./SettingsCard";

/**
 * How sessions behave for this person: language, sending, reading, tabs. What things look
 * like is on the appearance page (`AppearanceSection`); both sync the same way.
 */
export function ConversationSection({
	userPrefs,
	updateUserPref,
}: Pick<AppearanceSectionProps, "userPrefs" | "updateUserPref">) {
	const { t } = useTranslation("settings");
	const [bottomSpacingResize, setBottomSpacingResize] = useLocalPref(
		"narrafork_narrator_bottom_spacing_resize",
	);
	const [lodAltGesture, setLodAltGesture] = useLocalPref("narrafork_lod_alt_gesture");
	const [selectionButtons, setSelectionButtons] = useLocalPref("narrafork_selection_buttons");
	const [canvasActions, setCanvasActions] = useLocalPref("narrafork_canvas_actions");
	const [balanceDecimals, setBalanceDecimals] = useLocalNumberPref("narrafork_balance_decimals");
	const [localPasteChars, setLocalPasteChars] = useState<number | string | null>(null);

	return (
		<Stack>
			<AppearanceCustomSyncSwitch />
			<SettingsCard title={t("languageSubSection")}>
				<AppearancePreferenceRow preferenceKey="language" label={t("languageSubSection")}>
					<LanguageSwitcher />
				</AppearancePreferenceRow>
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
			</SettingsCard>
			<SettingsCard title={t("inputSubSection")}>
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
			</SettingsCard>
			<SettingsCard title={t("conversationReadingCard")}>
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
					preferenceKey="narrafork_selection_buttons"
					label={t("selectionButtons")}
					description={t("selectionButtonsDesc")}
					checked={selectionButtons}
					onChange={(e) => setSelectionButtons(e.currentTarget.checked)}
				/>
				<Switch
					preferenceKey="narrafork_canvas_actions"
					label={t("canvasActions")}
					description={t("canvasActionsDesc")}
					checked={canvasActions}
					onChange={(e) => setCanvasActions(e.currentTarget.checked)}
				/>
				<Switch
					preferenceKey="narrafork_lod_alt_gesture"
					label={t("lodAltGesture")}
					description={t("lodAltGestureDesc")}
					checked={lodAltGesture}
					onChange={(e) => setLodAltGesture(e.currentTarget.checked)}
				/>
				<Switch
					preferenceKey="narrafork_narrator_bottom_spacing_resize"
					label={t("bottomSpacingResize")}
					description={t("bottomSpacingResizeDesc")}
					checked={bottomSpacingResize}
					onChange={(e) => setBottomSpacingResize(e.currentTarget.checked)}
				/>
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
				<AppearancePreferenceRow
					preferenceKey="narrafork_balance_decimals"
					label={t("balanceDecimals")}
				>
					<DraftNumberInput
						label={t("balanceDecimals")}
						description={t("balanceDecimalsDesc")}
						value={balanceDecimals}
						onCommit={setBalanceDecimals}
						min={0}
						max={MAX_BALANCE_DECIMALS}
						allowDecimal={false}
					/>
				</AppearancePreferenceRow>
			</SettingsCard>
			<SettingsCard title={t("recentTabsSubSection")}>
				<Switch
					preferenceKey="addSubagentToRecentTabs"
					label={t("addSubagentToRecentTabs")}
					description={t("addSubagentToRecentTabsDesc")}
					checked={userPrefs?.addSubagentToRecentTabs ?? true}
					onChange={(e) =>
						updateUserPref.mutate({ addSubagentToRecentTabs: e.currentTarget.checked })
					}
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
			</SettingsCard>
			<SettingsCard title={t("conversationFilesCard")}>
				<Switch
					preferenceKey="treatAsLocalAccess"
					label={t("treatAsLocalAccess")}
					description={t("treatAsLocalAccessDesc")}
					checked={userPrefs?.treatAsLocalAccess ?? false}
					disabled={updateUserPref.isPending}
					onChange={(e) => updateUserPref.mutate({ treatAsLocalAccess: e.currentTarget.checked })}
				/>
			</SettingsCard>
		</Stack>
	);
}
