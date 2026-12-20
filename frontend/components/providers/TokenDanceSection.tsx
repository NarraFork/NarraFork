import { Alert, Button, Group, Select, Stack, Switch, Text } from "@mantine/core";
import {
	parseTokenDanceRecoveryAction,
	type TokenDanceLoginChoice,
	type TokenDancePublicConnection,
	type TokenDanceRecoveryAction,
} from "@shared/tokendance";
import type { ToolResultImagesMode } from "@shared/tool-result-images";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../hooks/useAuth";
import {
	invalidateQuotaSnapshots,
	useQuotaSnapshot,
	useRefreshQuotaSnapshots,
} from "../../hooks/useQuotaSnapshots";
import { ApiError, api } from "../../lib/api";
import { useConfirmDialog } from "../common/confirm-dialog-context";
import { QuotaSnapshotIndicator } from "../narrator/model/QuotaSnapshotIndicator";
import { TokenDanceRechargeDialog } from "../settings/TokenDanceRechargeDialog";
import { ModelList, type ModelListProps } from "./ModelList";
import { ProviderKeysPanel } from "./ProviderKeysPanel";
export function TokenDanceSection({
	connection,
	/** 启用开关的草稿值（保存条统一提交，避免一拨就落库）。 */
	enabled,
	onToggleEnabled,
	toolResultImages,
	onToolResultImagesChange,
	onLogin,
	onChanged,
	onDeleted,
	...modelListProps
}: Omit<ModelListProps, "models"> & {
	connection: TokenDancePublicConnection;
	enabled: boolean;
	toolResultImages?: ToolResultImagesMode;
	onToolResultImagesChange: (value: ToolResultImagesMode) => void;
	onToggleEnabled: () => void;
	onLogin: (choice?: TokenDanceLoginChoice) => Promise<void>;
	onChanged: () => Promise<void>;
	onDeleted: () => void;
}) {
	const { t } = useTranslation("settings");
	const confirm = useConfirmDialog();
	const { data: user } = useCurrentUser();
	const isAdmin = user?.role === "admin";
	const balance = useQuotaSnapshot(
		"tokendance",
		undefined,
		connection.connected && !connection.disabled,
	);
	const identity = `${connection.generation}:${user?.id ?? ""}`;
	const previousIdentity = useRef(identity);
	const identityChanged = previousIdentity.current !== identity;
	const qc = useQueryClient();
	useEffect(() => {
		if (previousIdentity.current === identity) return;
		previousIdentity.current = identity;
		void invalidateQuotaSnapshots(qc);
	}, [identity, qc]);
	const snapshot = identityChanged ? null : balance.data;
	const refresh = useRefreshQuotaSnapshots(identity);
	const [rechargeOpened, setRechargeOpened] = useState(false);
	const [balanceRefreshFailed, setBalanceRefreshFailed] = useState(false);
	// biome-ignore lint/correctness/useExhaustiveDependencies: Credential and actor changes close confirmation UI.
	useEffect(() => {
		setRechargeOpened(false);
		setBalanceRefreshFailed(false);
		setLoginSelection(null);
	}, [connection.generation, connection.disabled, user?.id, user?.role]);
	const [recovery, setRecovery] = useState<{
		generation: number;
		action: TokenDanceRecoveryAction;
	}>();
	const recoveryAction =
		recovery?.generation === connection.generation ? recovery.action : connection.recoveryAction;
	const busyRef = useRef(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(false);
	const [loginSelection, setLoginSelection] = useState<string | null>(null);
	const unboundKeys = connection.unboundKeys ?? [];
	const needsLoginChoice = unboundKeys.length > 0;
	const loginChoice: TokenDanceLoginChoice | undefined =
		loginSelection === "add"
			? { mode: "add" }
			: unboundKeys.some((key) => `replace:${key.id}` === loginSelection)
				? { mode: "replace", credentialId: loginSelection?.slice(8) ?? "" }
				: undefined;
	const run = async (action: () => Promise<unknown>) => {
		if (busyRef.current || !isAdmin) return;
		busyRef.current = true;
		setBusy(true);
		setError(false);
		try {
			await action();
			await onChanged();
			setRecovery(undefined);
		} catch (cause) {
			const action = parseTokenDanceRecoveryAction(
				cause instanceof ApiError ? cause.data?.recoveryAction : undefined,
			);
			if (action) setRecovery({ generation: connection.generation, action });
			setError(true);
		} finally {
			busyRef.current = false;
			setBusy(false);
		}
	};
	return (
		<Stack>
			<Text>{connection.name || "TokenDance"}</Text>
			<QuotaSnapshotIndicator snapshot={snapshot} title={t("tokendance.balance")} />
			{(balance.isError || snapshot?.hasError || snapshot?.error) && (
				<Alert color="red">{t("tokendance.operationFailed")}</Alert>
			)}
			{balanceRefreshFailed && <Alert color="red">{t("tokendance.balanceRefreshFailed")}</Alert>}
			{!!snapshot?.balances.length &&
				(balance.isError || snapshot.hasError || snapshot.error || balanceRefreshFailed) && (
					<Text c="yellow" size="sm">
						{t("tokendance.balanceStale")}
					</Text>
				)}
			{snapshot?.balances.some(
				(entry) => !entry.unlimited && entry.remaining != null && entry.remaining <= 0,
			) && <Alert color="yellow">{t("tokendance.balanceInsufficient")}</Alert>}
			{isAdmin && (
				<Group>
					<Button
						disabled={busy || connection.disabled}
						onClick={() =>
							void run(async () => {
								setBalanceRefreshFailed(false);
								try {
									const result = await refresh.mutateAsync({ groupId: "tokendance" });
									if (
										result.entries.some(
											(entry) =>
												entry.groupId === "tokendance" &&
												!entry.refreshing &&
												(entry.snapshot?.hasError || entry.snapshot?.error),
										)
									)
										throw new Error("Balance refresh failed");
								} catch {
									setBalanceRefreshFailed(true);
									throw new Error("Balance refresh failed");
								}
							})
						}
					>
						{t("tokendance.refreshBalance")}
					</Button>
					<Button disabled={connection.disabled} onClick={() => setRechargeOpened(true)}>
						{t("tokendance.recharge")}
					</Button>
				</Group>
			)}
			<TokenDanceRechargeDialog
				opened={rechargeOpened}
				generation={connection.generation}
				disabled={connection.disabled}
				onClose={() => setRechargeOpened(false)}
			/>
			<Select
				label={t("toolResultImages")}
				description={t("toolResultImagesDesc")}
				data={[
					{ value: "off", label: t("toolResultImagesOff") },
					{ value: "inline", label: t("toolResultImagesInline") },
					{ value: "separate", label: t("toolResultImagesSeparate") },
				]}
				value={toolResultImages ?? "off"}
				disabled={busy || !isAdmin}
				onChange={(value) => onToolResultImagesChange((value ?? "off") as ToolResultImagesMode)}
			/>
			{error && <Alert color="red">{t("tokendance.operationFailed")}</Alert>}
			{recoveryAction && <Alert color="yellow">{t(`tokendance.${recoveryAction}`)}</Alert>}
			<Switch
				label={t("tokendance.enabled")}
				checked={enabled}
				disabled={busy || !isAdmin}
				onChange={onToggleEnabled}
			/>
			{isAdmin && needsLoginChoice && (
				<Select
					label={t("tokendance.loginChoice")}
					description={t("tokendance.loginChoiceDescription")}
					placeholder={t("tokendance.loginChoicePlaceholder")}
					value={loginSelection}
					onChange={setLoginSelection}
					disabled={busy}
					data={[
						{ value: "add", label: t("tokendance.loginKeepKeys") },
						...unboundKeys.map((key) => ({
							value: `replace:${key.id}`,
							label: t("tokendance.loginReplaceKey", { key: key.label }),
						})),
					]}
				/>
			)}
			<Group wrap="wrap">
				<Button
					loading={busy}
					disabled={busy || !isAdmin}
					onClick={() => void run(() => api.tokenDanceRefreshModels())}
				>
					{t("tokendance.refresh")}
				</Button>
				<Button
					disabled={busy || !isAdmin || (needsLoginChoice && !loginChoice)}
					onClick={() => void run(() => onLogin(needsLoginChoice ? loginChoice : undefined))}
				>
					{t("tokendance.reauthorize")}
				</Button>
				{recoveryAction && !isAdmin && <Text>{t("tokendance.contactAdmin")}</Text>}
				<Button
					color="red"
					disabled={busy || !isAdmin}
					onClick={() =>
						void run(async () => {
							const accepted = await confirm({
								title: t("tokendance.delete"),
								message: t("tokendance.deleteDescription"),
								confirmLabel: t("tokendance.delete"),
								confirmColor: "red",
							});
							if (!accepted) return;
							await api.tokenDanceDeleteConnection();
							onDeleted();
						})
					}
				>
					{t("tokendance.delete")}
				</Button>
			</Group>
			{isAdmin && <ProviderKeysPanel key="tokendance" providerId="tokendance" showSingleKey />}
			<ModelList
				{...modelListProps}
				models={connection.models.map((model) => ({
					value: `tokendance:${model.id}`,
					label: model.name || model.id,
					provider: "tokendance",
					bareModel: model.id,
					contextWindow: model.context_length,
				}))}
			/>
		</Stack>
	);
}
