/**
 * "Move to folder…" from a session tab's menu: pick one of the folders, or make a new one
 * around the tab. The menu path to folders, beside dragging one tab onto another.
 */

import type { RecentTab } from "@frontend/hooks/recent-tabs-utils";
import { Group, Modal, Stack, Text, UnstyledButton } from "@mantine/core";
import { IconFolderPlus } from "@tabler/icons-react";
import { folderColorVar, folderIconComponent } from "./recent-tab-folder-icons";

export interface RecentTabMoveToFolderModalProps {
	/** The tab being moved; null closes the dialog. */
	tab: RecentTab | null;
	/** Every folder in the list, in list order. */
	folders: RecentTab[];
	onPick: (tab: RecentTab, folderId: string) => void;
	/** Wrap the tab in a new folder; only a loose tab can, so absent for a member. */
	onCreate?: (tab: RecentTab) => void;
	onClose: () => void;
	t: (key: string, opts?: Record<string, unknown>) => string;
}

export function RecentTabMoveToFolderModal({
	tab,
	folders,
	onPick,
	onCreate,
	onClose,
	t,
}: RecentTabMoveToFolderModalProps) {
	const choices = folders.filter((folder) => folder.id !== tab?.folderId);
	return (
		<Modal opened={!!tab} onClose={onClose} title={t("moveToFolderTitle")} centered size="sm">
			{tab && (
				<Stack gap={2}>
					{choices.map((folder) => {
						const Icon = folderIconComponent(folder.folderIcon);
						return (
							<UnstyledButton
								key={folder.id}
								data-move-to-folder={folder.id}
								px="xs"
								py={6}
								style={{ borderRadius: 4 }}
								onClick={() => onPick(tab, folder.id)}
							>
								<Group gap={8} wrap="nowrap">
									<Icon size={16} color={folderColorVar(folder.folderColor)} />
									<Text size="sm" truncate>
										{folder.title}
									</Text>
								</Group>
							</UnstyledButton>
						);
					})}
					{onCreate && (
						<UnstyledButton
							data-move-to-new-folder
							px="xs"
							py={6}
							style={{ borderRadius: 4 }}
							onClick={() => onCreate(tab)}
						>
							<Group gap={8} wrap="nowrap">
								<IconFolderPlus size={16} />
								<Text size="sm">{t("moveToNewFolder")}</Text>
							</Group>
						</UnstyledButton>
					)}
				</Stack>
			)}
		</Modal>
	);
}
