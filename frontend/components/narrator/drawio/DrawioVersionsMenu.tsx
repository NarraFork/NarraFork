/**
 * 版本菜单：时间、作者与 `+a ~u -r` 规模，点「恢复」走 `POST restore` 再刷新画布。
 *
 * 恢复是**破坏性**的（新建 revision 覆盖当前内容），但不需要二次确认：历史只追加，
 * 用户随时能再恢复回来，加一层确认只是让回滚变慢。
 */

import {
	ActionIcon,
	Badge,
	Box,
	Center,
	Group,
	Loader,
	Menu,
	Stack,
	Text,
	Tooltip,
} from "@mantine/core";
import type { DrawioUpdatedBy, DrawioVersionSummary } from "@shared/drawio";
import { IconHistory, IconRestore } from "@tabler/icons-react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatShortMessageTime } from "../../../lib/intl-format";
import { DRAWIO_I18N } from "./drawio-embed";

/** `+3 ~1 -2`：一眼看出这次改动是加、改还是删。 */
function scaleLabel(version: DrawioVersionSummary): string {
	const parts: string[] = [];
	if (version.added > 0) parts.push(`+${version.added}`);
	if (version.updated > 0) parts.push(`~${version.updated}`);
	if (version.removed > 0) parts.push(`-${version.removed}`);
	return parts.join(" ");
}

export interface DrawioVersionsMenuProps {
	versions: readonly DrawioVersionSummary[];
	loading: boolean;
	error: Error | null;
	/** 正在恢复的版本 id；按钮据此转圈并禁用。 */
	restoringVersionId: string | null;
	onRestore: (versionId: string) => void;
	disabled?: boolean;
}

export function DrawioVersionsMenu({
	versions,
	loading,
	error,
	restoringVersionId,
	onRestore,
	disabled,
}: DrawioVersionsMenuProps) {
	const { t } = useTranslation("narrator");
	const [opened, setOpened] = useState(false);

	const authorLabel = useCallback(
		(author: DrawioUpdatedBy): string => {
			switch (author) {
				case "agent":
					return t(DRAWIO_I18N.versionsAuthorAgent);
				case "user":
					return t(DRAWIO_I18N.versionsAuthorUser);
				case "restore":
					return t(DRAWIO_I18N.versionsAuthorRestore);
				default:
					return author;
			}
		},
		[t],
	);

	const rows = useMemo(
		() => versions.map((version) => ({ version, scale: scaleLabel(version) })),
		[versions],
	);

	return (
		<Menu
			opened={opened}
			onChange={setOpened}
			position="bottom-end"
			withinPortal
			width={320}
			shadow="md"
		>
			<Menu.Target>
				<Tooltip label={t(DRAWIO_I18N.toolbarVersions)}>
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						aria-label={t(DRAWIO_I18N.toolbarVersions)}
						disabled={disabled}
					>
						<IconHistory size={16} />
					</ActionIcon>
				</Tooltip>
			</Menu.Target>
			<Menu.Dropdown>
				<Menu.Label>{t(DRAWIO_I18N.versionsTitle)}</Menu.Label>
				{loading ? (
					<Center py="sm">
						<Loader size="xs" />
					</Center>
				) : error ? (
					<Box px="sm" py="xs">
						<Text size="xs" c="red">
							{error.message}
						</Text>
					</Box>
				) : rows.length === 0 ? (
					<Box px="sm" py="xs">
						<Text size="xs" c="dimmed">
							{t(DRAWIO_I18N.versionsEmpty)}
						</Text>
					</Box>
				) : (
					rows.map(({ version, scale }) => (
						<Menu.Item key={version.id} closeMenuOnClick={false} p="xs">
							<Group gap="xs" wrap="nowrap" justify="space-between">
								<Stack gap={2} style={{ minWidth: 0 }}>
									<Group gap={6} wrap="nowrap">
										<Text size="xs" fw={600}>
											r{version.revision}
										</Text>
										<Badge size="xs" variant="light" color="gray">
											{authorLabel(version.author)}
										</Badge>
									</Group>
									<Text size="xs" c="dimmed" truncate>
										{version.label || formatShortMessageTime(version.at)}
									</Text>
									{version.label ? (
										<Text size="xs" c="dimmed" truncate>
											{formatShortMessageTime(version.at)}
										</Text>
									) : null}
									{scale ? (
										<Text size="xs" c="dimmed" ff="monospace">
											{scale}
										</Text>
									) : null}
								</Stack>
								<Tooltip label={t(DRAWIO_I18N.versionsRestore)}>
									<ActionIcon
										size="sm"
										variant="light"
										color="blue"
										aria-label={t(DRAWIO_I18N.versionsRestore)}
										loading={restoringVersionId === version.id}
										disabled={restoringVersionId !== null}
										onClick={(event) => {
											event.stopPropagation();
											onRestore(version.id);
										}}
									>
										<IconRestore size={14} />
									</ActionIcon>
								</Tooltip>
							</Group>
						</Menu.Item>
					))
				)}
			</Menu.Dropdown>
		</Menu>
	);
}
