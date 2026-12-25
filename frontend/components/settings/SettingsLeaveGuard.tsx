import { Button, Group, Modal, Stack, Text } from "@mantine/core";
import { useBlocker } from "@tanstack/react-router";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useInstanceSettingsContext } from "../../hooks/useInstanceSettings";
import { useSettingsFeatureCapability } from "../../hooks/usePlatform";
import {
	draftsLostByLeaving,
	type SettingsDraftRef,
	useRegisterSettingsDraft,
} from "../../hooks/useSettingsDraft";

/** /settings 唯一的离开确认：管实例设置草稿，以及各页用 useRegisterSettingsDraft 登记的草稿。 */
export function SettingsLeaveGuard({ drafts }: { drafts: readonly SettingsDraftRef[] }) {
	const { t } = useTranslation("settings");
	const { isDirty, save, discard } = useInstanceSettingsContext();
	const { patchSupported } = useSettingsFeatureCapability();
	const [saving, setSaving] = useState(false);
	const nextPathnameRef = useRef("");
	useRegisterSettingsDraft({ path: "/settings", dirty: isDirty, save, discard });
	const blocker = useBlocker({
		// An armed blocker makes every history change asynchronous, so arm it only when needed.
		disabled: drafts.length === 0,
		withResolver: true,
		shouldBlockFn: useCallback(
			({ next }: { next: { pathname: string } }) => {
				nextPathnameRef.current = next.pathname;
				return draftsLostByLeaving(drafts, next.pathname).length > 0;
			},
			[drafts],
		),
		enableBeforeUnload: useCallback(
			() => drafts.some(({ current }) => current.dirty && !current.survivesUnload?.()),
			[drafts],
		),
	});

	const discardAndLeave = () => {
		for (const draft of draftsLostByLeaving(drafts, nextPathnameRef.current))
			draft.current.discard();
		blocker.proceed?.();
	};
	const saveAndLeave = async () => {
		setSaving(true);
		try {
			for (const draft of draftsLostByLeaving(drafts, nextPathnameRef.current)) {
				if (await draft.current.save()) continue;
				// 没存上就留在原页，错误显示在那里。
				blocker.reset?.();
				return;
			}
			blocker.proceed?.();
		} finally {
			setSaving(false);
		}
	};

	return (
		<Modal
			opened={blocker.status === "blocked"}
			onClose={() => blocker.reset?.()}
			title={t("unsavedLeaveTitle")}
			centered
			size="sm"
		>
			<Stack>
				<Text size="sm">{t("unsavedLeaveHint")}</Text>
				<Group justify="flex-end" gap="xs">
					<Button size="xs" variant="subtle" onClick={() => blocker.reset?.()}>
						{t("unsavedKeepEditing")}
					</Button>
					<Button size="xs" color="red" variant="light" disabled={saving} onClick={discardAndLeave}>
						{t("unsavedDiscard")}
					</Button>
					<Button
						size="xs"
						loading={saving}
						disabled={!patchSupported}
						onClick={() => void saveAndLeave()}
					>
						{t("unsavedSave")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
