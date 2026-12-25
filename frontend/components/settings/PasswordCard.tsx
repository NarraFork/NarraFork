import {
	Alert,
	Box,
	Button,
	Card,
	Group,
	Modal,
	PasswordInput,
	Stack,
	Text,
	TextInput,
	VisuallyHidden,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { isDirectoryIdentityProvider } from "@shared/identity-providers";
import { IconPassword } from "@tabler/icons-react";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser, useIdentities } from "../../hooks/useAuth";
import { api } from "../../lib/api";

/**
 * Change one's own password. `managed` accounts were created by an SSO or LDAP login and have
 * no password here, so they get a sentence instead of a form.
 */
export function PasswordCard({ managed }: { managed: boolean }) {
	const { t } = useTranslation("settings");
	const [opened, setOpened] = useState(false);
	const { data } = useIdentities();
	const hasDirectory = !!data?.identities.some((i) => isDirectoryIdentityProvider(i.provider));

	return (
		<Card withBorder padding="lg" data-password-card>
			<Group justify="space-between" wrap="nowrap" align="flex-start">
				<Group wrap="nowrap" align="flex-start">
					<IconPassword size={28} />
					<Box>
						<Text fw={600}>{t("passwordTitle")}</Text>
						<Text size="sm" c="dimmed" mt={4} maw={520}>
							{t(managed ? "passwordManaged" : "passwordDescription")}
						</Text>
						{!managed && hasDirectory && (
							<Text size="sm" c="dimmed" mt={4} maw={520}>
								{t("passwordDirectoryNote")}
							</Text>
						)}
					</Box>
				</Group>
				{!managed && <Button onClick={() => setOpened(true)}>{t("passwordChange")}</Button>}
			</Group>
			{opened && <ChangePasswordModal onClose={() => setOpened(false)} />}
		</Card>
	);
}

/** Mounted only while open, so nothing typed here outlives the dialog. */
function ChangePasswordModal({ onClose }: { onClose: () => void }) {
	const { t } = useTranslation("settings");
	const { data: user } = useCurrentUser();
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [repeat, setRepeat] = useState("");
	const change = useMutation({
		mutationFn: api.changePassword,
		meta: { suppressErrorToast: true },
		// The passwords are the mutation's variables: drop them as soon as it settles.
		gcTime: 0,
		onSuccess: () => {
			notifications.show({ color: "green", message: t("passwordChanged") });
			onClose();
		},
	});
	const tooLong = new TextEncoder().encode(next).byteLength > 72;
	const mismatch = repeat !== "" && repeat !== next;
	const ready = current !== "" && next.length >= 8 && !tooLong && repeat === next;

	return (
		<Modal opened onClose={onClose} title={t("passwordChange")}>
			<form
				onSubmit={(event) => {
					event.preventDefault();
					if (ready && !change.isPending)
						change.mutate({ currentPassword: current, newPassword: next });
				}}
			>
				<Stack>
					<Text size="sm" c="dimmed">
						{t("passwordChangeEffect")}
					</Text>
					{/* Tells password managers which saved login to update. */}
					<VisuallyHidden>
						<TextInput
							name="username"
							autoComplete="username"
							value={user?.username ?? ""}
							readOnly
							tabIndex={-1}
							aria-hidden
						/>
					</VisuallyHidden>
					<PasswordInput
						label={t("passwordCurrent")}
						name="current-password"
						autoComplete="current-password"
						value={current}
						onChange={(e) => setCurrent(e.currentTarget.value)}
						data-autofocus
					/>
					<PasswordInput
						label={t("passwordNew")}
						description={t("passwordNewHint")}
						name="new-password"
						autoComplete="new-password"
						value={next}
						onChange={(e) => setNext(e.currentTarget.value)}
						error={tooLong ? t("passwordTooLong", { ns: "common" }) : undefined}
					/>
					<PasswordInput
						label={t("passwordRepeat")}
						name="repeat-password"
						autoComplete="new-password"
						value={repeat}
						onChange={(e) => setRepeat(e.currentTarget.value)}
						error={mismatch ? t("passwordMismatch") : undefined}
					/>
					{change.error && <Alert color="red">{change.error.message}</Alert>}
					<Group justify="flex-end">
						<Button variant="default" onClick={onClose}>
							{t("cancel")}
						</Button>
						<Button type="submit" disabled={!ready} loading={change.isPending}>
							{t("passwordChange")}
						</Button>
					</Group>
				</Stack>
			</form>
		</Modal>
	);
}
