import { Badge, Button, Code, Group, Stack, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { CodexGroupOption } from "@shared/codex-groups";
import { IconTrash } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { useConfirmDialog } from "../common/confirm-dialog-context";
import { CodexGroupAccountsSelect } from "./CodexGroupAccountsSelect";
import { useCodexGroups } from "./CodexGroupsPanel";
import { ModelList, type ModelListProps } from "./ModelList";

interface CodexGroupSectionProps extends Omit<ModelListProps, "models" | "prefix"> {
	group: CodexGroupOption;
	modelIds: string[];
	onChanged: () => Promise<void>;
	onDeleted: () => void;
}

/** One extra Codex account group: its name, its accounts and its models. */
export function CodexGroupSection({
	group,
	modelIds,
	onChanged,
	onDeleted,
	...modelList
}: CodexGroupSectionProps) {
	const { t } = useTranslation("settings");
	const confirm = useConfirmDialog();
	const data = useCodexGroups();
	const [name, setName] = useState(group.name);
	const members = (data?.accounts ?? []).filter((account) => account.groupId === group.id);
	const memberIds = members.map((account) => account.id);
	const available = data?.groups.find((entry) => entry.id === group.id)?.available ?? 0;
	const onError = (error: Error) => notifications.show({ message: error.message, color: "red" });
	const renameMut = useMutation({
		mutationFn: () => api.codexGroupRename(group.id, name.trim()),
		onSuccess: onChanged,
		onError,
	});
	const accountsMut = useMutation({
		mutationFn: async (next: string[]) => {
			const added = next.filter((id) => !memberIds.includes(id));
			const removed = memberIds.filter((id) => !next.includes(id));
			if (added.length) await api.codexGroupMove(added, group.id);
			if (removed.length) await api.codexGroupMove(removed, null);
		},
		onSettled: onChanged,
		onError,
	});
	const deleteMut = useMutation({
		mutationFn: () => api.codexGroupDelete(group.id),
		onSuccess: async () => {
			onDeleted();
			await onChanged();
		},
		onError,
	});
	const remove = async () => {
		if (await confirm({ message: t("codexGroupDeleteConfirm", { name: group.name }) }))
			deleteMut.mutate();
	};

	return (
		<Stack gap="md">
			<Group justify="space-between">
				<Text size="sm" c="dimmed">
					{t("codexGroupDesc")}
				</Text>
				<Badge size="sm" color={available > 0 ? "green" : "gray"}>
					{available} / {members.length}
				</Badge>
			</Group>
			<Group align="flex-end">
				<TextInput
					label={t("codexGroupName")}
					value={name}
					onChange={(event) => setName(event.currentTarget.value)}
					maxLength={64}
					style={{ flex: 1, maxWidth: 360 }}
				/>
				<Button
					variant="light"
					onClick={() => renameMut.mutate()}
					loading={renameMut.isPending}
					disabled={!name.trim() || name.trim() === group.name}
				>
					{t("codexSave")}
				</Button>
			</Group>
			<Text size="sm">
				{t("codexGroupPrefixFixed")} <Code>{group.prefix}</Code>
			</Text>
			<CodexGroupAccountsSelect
				data={data}
				groupId={group.id}
				value={memberIds}
				onChange={(next) => accountsMut.mutate(next)}
				disabled={!data || accountsMut.isPending}
			/>
			<Stack gap="xs">
				<Text size="sm" fw={500}>
					{t("codexModels")}
				</Text>
				<ModelList
					{...modelList}
					prefix={group.prefix}
					models={modelIds.map((id) => ({
						value: `${group.prefix}:${id}`,
						label: id,
						provider: group.prefix,
						bareModel: id,
					}))}
				/>
			</Stack>
			<Group>
				<Button
					color="red"
					variant="light"
					leftSection={<IconTrash size={14} />}
					onClick={remove}
					loading={deleteMut.isPending}
				>
					{t("codexGroupDelete")}
				</Button>
			</Group>
		</Stack>
	);
}
