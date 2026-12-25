import {
	ActionIcon,
	Badge,
	Button,
	Group,
	Loader,
	Modal,
	Paper,
	Stack,
	Switch,
	Table,
	Text,
	TextInput,
	Title,
	Tooltip,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
	IconLock,
	IconLogout,
	IconPencil,
	IconPlus,
	IconSelector,
	IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useConfirmDialog } from "../../components/common/confirm-dialog-context";
import { UserAclModal } from "../../components/knowledge/UserAclModal";
import { CreateUserModal } from "../../components/settings/CreateUserModal";
import { RegistrationCodesSection } from "../../components/settings/RegistrationCodesSection";
import { useCurrentUser, useLogout } from "../../hooks/useAuth";
import { api } from "../../lib/api";
import { formatLocaleDate } from "../../lib/intl-format";

export const Route = createFileRoute("/settings/users")({
	component: SettingsUsersPage,
});

const SETTINGS_USERS_QUERY_GC_TIME_MS = 60_000;

function SettingsUsersPage() {
	const { data: user } = useCurrentUser();
	const { t } = useTranslation("common");
	const { t: tk } = useTranslation("knowledge");
	const confirm = useConfirmDialog();
	const qc = useQueryClient();
	const { logout } = useLogout();

	const [editingUser, setEditingUser] = useState<{ id: string; username: string } | null>(null);
	const [editUsername, setEditUsername] = useState("");
	const [editPassword, setEditPassword] = useState("");
	const [aclUser, setAclUser] = useState<{ id: string; username: string } | null>(null);
	const [createOpen, setCreateOpen] = useState(false);

	const { data: users, isLoading: usersLoading } = useQuery({
		queryKey: ["admin", "users"],
		queryFn: api.listUsers,
		enabled: user?.role === "admin",
		gcTime: SETTINGS_USERS_QUERY_GC_TIME_MS,
	});

	const { data: settings } = useQuery({
		queryKey: ["admin", "settings"],
		queryFn: api.getSettings,
		enabled: user?.role === "admin",
		gcTime: SETTINGS_USERS_QUERY_GC_TIME_MS,
	});

	const deleteUser = useMutation({
		mutationFn: api.deleteUser,
		onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "users"] }),
	});

	const revokeSessions = useMutation({
		mutationFn: (target: { id: string; username: string }) => api.revokeUserSessions(target.id),
		onSuccess: (_result, target) => {
			// This browser's own session ended too: go to the login page now, not at the next click.
			if (target.id === user?.id) return logout();
			notifications.show({
				color: "green",
				message: t("userSessionsRevoked", { username: target.username }),
			});
		},
	});

	const updateAdminSettings = useMutation({
		mutationFn: api.updateAdminSettings,
		onSuccess: () => qc.invalidateQueries({ queryKey: ["admin", "settings"] }),
	});

	const updateUser = useMutation({
		mutationFn: ({
			id,
			data,
		}: {
			id: string;
			data: { username?: string; password?: string; role?: "admin" | "user" };
		}) => api.updateUser(id, data),
		onSuccess: () => {
			qc.invalidateQueries({ queryKey: ["admin", "users"] });
			setEditingUser(null);
		},
	});

	const openEditModal = (u: { id: string; username: string }) => {
		setEditingUser(u);
		setEditUsername(u.username);
		setEditPassword("");
	};

	const handleEditSubmit = () => {
		if (!editingUser) return;
		const data: { username?: string; password?: string } = {};
		if (editUsername && editUsername !== editingUser.username) data.username = editUsername;
		if (editPassword) data.password = editPassword;
		if (!data.username && !data.password) {
			setEditingUser(null);
			return;
		}
		updateUser.mutate({ id: editingUser.id, data });
	};

	if (usersLoading) return <Loader />;

	return (
		<Stack>
			<Title order={3}>{t("adminUsersDesc")}</Title>

			<Paper withBorder p="md">
				<Stack>
					<Title order={4}>{t("registrationSettings")}</Title>
					<Switch
						label={t("registrationOpen")}
						description={t("registrationOpenDescription")}
						checked={settings?.auth?.registrationOpen ?? true}
						onChange={(e) =>
							updateAdminSettings.mutate({
								registrationOpen: e.currentTarget.checked,
							})
						}
					/>
				</Stack>
			</Paper>

			<RegistrationCodesSection />

			<Paper withBorder p="md">
				<Stack>
					<Group justify="space-between">
						<Title order={4}>{t("userManagement")}</Title>
						<Button
							size="compact-sm"
							leftSection={<IconPlus size={14} />}
							onClick={() => setCreateOpen(true)}
						>
							{t("createUser")}
						</Button>
					</Group>
					{!users?.length ? (
						<Text c="dimmed">{t("noUsers")}</Text>
					) : (
						<Table>
							<Table.Thead>
								<Table.Tr>
									<Table.Th>{t("username")}</Table.Th>
									<Table.Th>{t("role")}</Table.Th>
									<Table.Th>{t("createdAt")}</Table.Th>
									<Table.Th>{t("actions")}</Table.Th>
								</Table.Tr>
							</Table.Thead>
							<Table.Tbody>
								{/* dynamic JSON structure */}
								{users.map((u: any) => (
									<Table.Tr key={u.id}>
										<Table.Td>{u.username}</Table.Td>
										<Table.Td>
											{u.id === user?.id ? (
												<Tooltip label={t("ownRoleHint")}>
													<Badge color="indigo">{u.role}</Badge>
												</Tooltip>
											) : (
												<Tooltip
													label={u.role === "admin" ? t("demoteAdminHint") : t("promoteAdminHint")}
												>
													<Badge
														color={u.role === "admin" ? "indigo" : "gray"}
														rightSection={<IconSelector size={12} />}
														style={{ cursor: "pointer" }}
														onClick={async () => {
															const newRole = u.role === "admin" ? "user" : "admin";
															const msg =
																newRole === "admin"
																	? t("confirmPromoteAdmin", { username: u.username })
																	: t("confirmDemoteAdmin", { username: u.username });
															if (await confirm({ message: msg })) {
																updateUser.mutate({ id: u.id, data: { role: newRole } });
															}
														}}
													>
														{u.role}
													</Badge>
												</Tooltip>
											)}
										</Table.Td>
										<Table.Td>
											<Text size="sm">{formatLocaleDate(u.createdAt)}</Text>
										</Table.Td>
										<Table.Td>
											<Group gap="xs">
												<ActionIcon
													color="grape"
													variant="subtle"
													title={tk("userAclTitle")}
													onClick={() => setAclUser(u)}
												>
													<IconLock size={16} />
												</ActionIcon>
												<ActionIcon color="blue" variant="subtle" onClick={() => openEditModal(u)}>
													<IconPencil size={16} />
												</ActionIcon>
												<ActionIcon
													color="orange"
													variant="subtle"
													title={t("revokeUserSessions")}
													aria-label={t("revokeUserSessions")}
													loading={revokeSessions.isPending && revokeSessions.variables.id === u.id}
													onClick={async () => {
														if (
															await confirm({
																title: t("revokeUserSessions"),
																message:
																	u.id === user?.id
																		? t("confirmRevokeOwnSessions")
																		: t("confirmRevokeUserSessions", { username: u.username }),
																confirmLabel: t("revokeUserSessions"),
																confirmColor: "red",
															})
														) {
															revokeSessions.mutate({ id: u.id, username: u.username });
														}
													}}
												>
													<IconLogout size={16} />
												</ActionIcon>
												{u.id !== user?.id && (
													<ActionIcon
														color="red"
														variant="subtle"
														onClick={async () => {
															if (
																await confirm({
																	message: t("confirmDeleteUser", { username: u.username }),
																})
															) {
																deleteUser.mutate(u.id);
															}
														}}
														loading={deleteUser.isPending}
													>
														<IconTrash size={16} />
													</ActionIcon>
												)}
											</Group>
										</Table.Td>
									</Table.Tr>
								))}
							</Table.Tbody>
						</Table>
					)}
				</Stack>
			</Paper>

			<CreateUserModal opened={createOpen} onClose={() => setCreateOpen(false)} />

			<Modal opened={!!editingUser} onClose={() => setEditingUser(null)} title={t("editUser")}>
				<Stack>
					<TextInput
						label={t("newUsername")}
						value={editUsername}
						onChange={(e) => setEditUsername(e.currentTarget.value)}
					/>
					<TextInput
						label={t("newPassword")}
						type="password"
						placeholder={t("newPasswordPlaceholder")}
						description={
							editPassword
								? t(
										editingUser?.id === user?.id
											? "newPasswordEndsOwnSessions"
											: "newPasswordEndsSessions",
									)
								: undefined
						}
						inputWrapperOrder={["label", "input", "description", "error"]}
						value={editPassword}
						onChange={(e) => setEditPassword(e.currentTarget.value)}
					/>
					{updateUser.isError && (
						<Text c="red" size="sm">
							{(updateUser.error as Error).message}
						</Text>
					)}
					<Group justify="flex-end">
						<Button variant="default" onClick={() => setEditingUser(null)}>
							{t("cancel")}
						</Button>
						<Button onClick={handleEditSubmit} loading={updateUser.isPending}>
							{t("save")}
						</Button>
					</Group>
				</Stack>
			</Modal>

			<Modal
				opened={!!aclUser}
				onClose={() => setAclUser(null)}
				title={tk("userAclTitle")}
				size="lg"
			>
				<UserAclModal
					userId={aclUser?.id ?? null}
					username={aclUser?.username ?? ""}
					opened={!!aclUser}
					onClose={() => setAclUser(null)}
				/>
			</Modal>
		</Stack>
	);
}
