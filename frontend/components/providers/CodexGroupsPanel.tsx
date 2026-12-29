import {
	Anchor,
	Badge,
	Button,
	Group,
	Menu,
	Modal,
	Paper,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { CodexAccountGroups } from "@shared/codex-groups";
import { IconFolderSymlink, IconPlus } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { CodexGroupAccountsSelect } from "./CodexGroupAccountsSelect";

export function useCodexGroups(): CodexAccountGroups | undefined {
	return useQuery({ queryKey: ["codex", "groups"], queryFn: api.codexGroups }).data;
}

/** Which extra group an account is in; nothing for the built-in one. */
export function CodexGroupBadge({ credentialId }: { credentialId: string }) {
	const data = useCodexGroups();
	const groupId = data?.accounts.find((account) => account.id === credentialId)?.groupId;
	const group = groupId ? data?.groups.find((entry) => entry.id === groupId) : undefined;
	return group ? (
		<Badge size="xs" variant="light" tt="none" maw={120} style={{ flexShrink: 0 }}>
			{group.name}
		</Badge>
	) : null;
}

/** The extra account groups on the Codex page: list, create, and move the selected accounts. */
export function CodexGroupsPanel({
	selectedIds,
	onMoved,
	onChanged,
	onOpenGroup,
}: {
	selectedIds: ReadonlySet<string>;
	onMoved: () => void;
	onChanged: () => Promise<void>;
	onOpenGroup: (prefix: string) => void;
}) {
	const { t } = useTranslation("settings");
	const data = useCodexGroups();
	const [creating, setCreating] = useState(false);
	const [name, setName] = useState("");
	const [prefix, setPrefix] = useState("");
	const [accountIds, setAccountIds] = useState<string[]>([]);
	const onError = (error: Error) => notifications.show({ message: error.message, color: "red" });
	const createMut = useMutation({
		mutationFn: () =>
			api.codexGroupCreate({
				name: name.trim(),
				...(prefix.trim() ? { prefix: prefix.trim() } : {}),
				credentialIds: accountIds,
			}),
		onSuccess: async () => {
			setCreating(false);
			onMoved();
			await onChanged();
		},
		onError,
	});
	const moveMut = useMutation({
		mutationFn: (groupId: string | null) => api.codexGroupMove([...selectedIds], groupId),
		onSuccess: async () => {
			onMoved();
			await onChanged();
		},
		onError,
	});
	const openCreate = () => {
		setName("");
		setPrefix("");
		setAccountIds([...selectedIds]);
		setCreating(true);
	};
	const groups = data?.groups ?? [];

	return (
		<Stack gap="xs">
			<Group justify="space-between">
				<Text size="sm" fw={500}>
					{t("codexGroups")}
				</Text>
				<Group gap="xs">
					{selectedIds.size > 0 && groups.length > 0 && (
						<Menu position="bottom-end" withinPortal>
							<Menu.Target>
								<Button
									size="compact-xs"
									variant="light"
									leftSection={<IconFolderSymlink size={14} />}
									loading={moveMut.isPending}
								>
									{t("codexGroupMove")} ({selectedIds.size})
								</Button>
							</Menu.Target>
							<Menu.Dropdown>
								<Menu.Item onClick={() => moveMut.mutate(null)}>{t("codexGroupBuiltin")}</Menu.Item>
								{groups.map((group) => (
									<Menu.Item key={group.id} onClick={() => moveMut.mutate(group.id)}>
										{group.name}
									</Menu.Item>
								))}
							</Menu.Dropdown>
						</Menu>
					)}
					<Button
						size="compact-xs"
						variant="light"
						leftSection={<IconPlus size={14} />}
						onClick={openCreate}
						disabled={!data}
					>
						{t("codexGroupCreate")}
					</Button>
				</Group>
			</Group>
			<Text size="xs" c="dimmed">
				{t("codexGroupsDesc")}
			</Text>
			{groups.map((group) => {
				const total = data?.accounts.filter((account) => account.groupId === group.id).length ?? 0;
				return (
					<Paper key={group.id} withBorder p="xs">
						<Group justify="space-between">
							<Group gap="xs">
								<Anchor component="button" size="sm" onClick={() => onOpenGroup(group.prefix)}>
									{group.name}
								</Anchor>
								<Text size="xs" c="dimmed" ff="monospace">
									{group.prefix}
								</Text>
							</Group>
							<Badge size="sm" color={group.available > 0 ? "green" : "gray"}>
								{group.available} / {total}
							</Badge>
						</Group>
					</Paper>
				);
			})}

			<Modal opened={creating} onClose={() => setCreating(false)} title={t("codexGroupCreate")}>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (name.trim()) createMut.mutate();
					}}
				>
					<Stack>
						<TextInput
							label={t("codexGroupName")}
							value={name}
							onChange={(event) => setName(event.currentTarget.value)}
							maxLength={64}
							data-autofocus
							required
						/>
						<TextInput
							label={t("codexGroupPrefix")}
							description={t("codexGroupPrefixDesc")}
							placeholder="codex-2"
							value={prefix}
							onChange={(event) => setPrefix(event.currentTarget.value)}
							maxLength={64}
							error={
								prefix && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(prefix.trim())
									? t("codexGroupPrefixInvalid")
									: undefined
							}
						/>
						<CodexGroupAccountsSelect data={data} value={accountIds} onChange={setAccountIds} />
						<Group justify="flex-end">
							<Button type="submit" loading={createMut.isPending} disabled={!name.trim()}>
								{t("codexGroupCreate")}
							</Button>
						</Group>
					</Stack>
				</form>
			</Modal>
		</Stack>
	);
}
