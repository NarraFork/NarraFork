import {
	Alert,
	Badge,
	Button,
	Group,
	Loader,
	PasswordInput,
	Select,
	Stack,
	Switch,
	Text,
	TextInput,
} from "@mantine/core";
import type { AntigravityProbeState, AntigravityThoughtLevel } from "@shared/antigravity";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { modelCatalogKeys } from "../../hooks/useModelCatalog";
import {
	quotaSnapshotsKey,
	selectQuotaEntries,
	useQuotaSnapshots,
} from "../../hooks/useQuotaSnapshots";
import { RUNTIME_SETTINGS_QUERY_KEY } from "../../hooks/useRuntimeSettings";
import { request } from "../../lib/api/client";
import type { ProxyOverride } from "../../lib/proxy";
import { useConfirmDialog } from "../common/confirm-dialog-context";
import { ProxyOverrideField } from "../common/ProxyOverrideField";
import { AntigravityQuotaRefreshButton } from "../narrator/model/AntigravityQuotaRefreshButton";
import { QuotaSnapshotIndicator } from "../narrator/model/QuotaSnapshotIndicator";

interface Config {
	executablePath?: string;
	defaultModel?: string;
	defaultThoughtLevel?: AntigravityThoughtLevel | null;
	autoSwitchAccount?: boolean;
	disableAutoUpdate?: boolean;
	proxy?: ProxyOverride | null;
}

interface Status {
	installed: boolean;
	resolvedExecutable?: string;
	installUrl?: string;
	keyringSupported: boolean;
	config: Config;
	probe: {
		state: AntigravityProbeState;
		version?: string;
		error?: string;
		catalog?: { models: Array<{ id: string; name: string }>; thoughtLevels: string[] };
	};
	accounts: Array<{ id: string; email?: string; note?: string; disabled?: boolean }>;
	activeId?: string;
	switchIncomplete?: string;
}

interface Login {
	id: string;
	state: "starting" | "waiting" | "submitted" | "success" | "failed" | "cancelled";
	authUrl?: string;
	error?: string;
	diagnostics?: string[];
}

const PATH = "/settings/antigravity";
const queryKey = ["admin", "antigravity"] as const;
const pending = (state: Login["state"] | undefined) =>
	!state || state === "starting" || state === "waiting" || state === "submitted";

interface AntigravitySectionProps {
	/** The switch belongs to the page draft, like every other platform provider. */
	enabled: boolean;
	savedEnabled: boolean;
	onToggleEnabled: (enabled: boolean) => void;
	hiddenModels: ReadonlySet<string>;
	onToggleHidden: (value: string) => void;
}

export function AntigravitySection({
	enabled,
	savedEnabled,
	onToggleEnabled,
	hiddenModels,
	onToggleHidden,
}: AntigravitySectionProps) {
	const { t } = useTranslation("settings");
	return (
		<Stack gap="sm">
			<Switch
				label={t("antigravity.enabled")}
				description={t("antigravity.enabledHint")}
				checked={enabled}
				onChange={(event) => onToggleEnabled(event.currentTarget.checked)}
			/>
			{savedEnabled && (
				<AntigravityDetails hiddenModels={hiddenModels} onToggleHidden={onToggleHidden} />
			)}
		</Stack>
	);
}

/** Mounted only while the provider is on: reading its state looks up `agy` and the keyring. */
function AntigravityDetails({
	hiddenModels,
	onToggleHidden,
}: Pick<AntigravitySectionProps, "hiddenModels" | "onToggleHidden">) {
	const { t } = useTranslation("settings");
	const confirm = useConfirmDialog();
	const qc = useQueryClient();
	const [draft, setDraft] = useState<Config>({});
	const [flowId, setFlowId] = useState<string>();
	const [code, setCode] = useState("");
	const [busy, setBusy] = useState(false);
	const [probing, setProbing] = useState(false);
	const [editingNote, setEditingNote] = useState<string>();
	const [noteDraft, setNoteDraft] = useState("");
	const [error, setError] = useState<string>();
	const working = useRef(false);
	const probed = useRef(false);
	const completed = useRef<string | undefined>(undefined);

	const status = useQuery({
		queryKey,
		queryFn: ({ signal }) => request<Status>(PATH, { signal }),
		staleTime: 2000,
	});
	const loginKey = [...queryKey, "login", flowId] as const;
	const login = useQuery({
		queryKey: loginKey,
		queryFn: ({ signal }) => request<Login>(`${PATH}/login/${flowId}`, { signal }),
		enabled: Boolean(flowId),
		refetchInterval: (query) =>
			query.state.error ? false : pending(query.state.data?.state) ? 1000 : false,
		gcTime: 0,
	});

	const data = status.data;
	const quotaSnapshots = useQuotaSnapshots(Boolean(data?.installed));
	const quotaEntries = quotaSnapshots.data?.entries;

	const quotasByAccount = useMemo(() => {
		const grouped = new Map<string, ReturnType<typeof selectQuotaEntries>>();
		const activeId = data?.activeId ?? "default";
		for (const entry of selectQuotaEntries(quotaEntries ?? [])) {
			if (entry.prefix !== "antigravity") continue;
			const accountId = entry.credentialId ?? entry.groupId.split(":")[1] ?? activeId;
			if (!accountId) continue;
			const list = grouped.get(accountId) ?? [];
			list.push(entry);
			grouped.set(accountId, list);
		}
		return grouped;
	}, [quotaEntries, data?.activeId]);

	const groupLabel = (name: string | undefined): string => {
		if (!name) return "";
		if (/^GEMINI/i.test(name)) return t("antigravity.quotaGroupGemini");
		if (/CLAUDE/i.test(name)) return t("antigravity.quotaGroupClaude");
		return name;
	};

	const activeLogin = Boolean(flowId) && !login.isError && pending(login.data?.state);

	const invalidateAll = async () => {
		await Promise.all([
			qc.invalidateQueries({ queryKey }),
			qc.invalidateQueries({ queryKey: ["settings"] }),
			qc.invalidateQueries({ queryKey: ["admin", "settings"] }),
			qc.invalidateQueries({ queryKey: RUNTIME_SETTINGS_QUERY_KEY }),
			qc.invalidateQueries({ queryKey: modelCatalogKeys.all }),
			qc.invalidateQueries({ queryKey: quotaSnapshotsKey }),
		]);
	};

	const refresh = async () => {
		setProbing(true);
		try {
			await request(`${PATH}/models/refresh`, { method: "POST" });
		} finally {
			setProbing(false);
		}
		await invalidateAll();
	};

	useEffect(() => {
		if (probed.current || !status.data?.installed || status.data.probe.state !== "not_checked")
			return;
		probed.current = true;
		setProbing(true);
		void request(`${PATH}/models/refresh`, { method: "POST" })
			.then(() => {
				void qc.invalidateQueries({ queryKey });
				void qc.invalidateQueries({ queryKey: ["settings"] });
				void qc.invalidateQueries({ queryKey: ["admin", "settings"] });
				void qc.invalidateQueries({ queryKey: RUNTIME_SETTINGS_QUERY_KEY });
				void qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
				void qc.invalidateQueries({ queryKey: quotaSnapshotsKey });
			})
			.catch(() => undefined)
			.finally(() => setProbing(false));
	}, [qc, status.data]);

	useEffect(() => {
		if (login.data?.state !== "success" || completed.current === login.data.id) return;
		completed.current = login.data.id;
		void request(`${PATH}/models/refresh`, { method: "POST" })
			.catch(() => undefined)
			.finally(() => {
				void qc.invalidateQueries({ queryKey });
				void qc.invalidateQueries({ queryKey: ["settings"] });
				void qc.invalidateQueries({ queryKey: ["admin", "settings"] });
				void qc.invalidateQueries({ queryKey: RUNTIME_SETTINGS_QUERY_KEY });
				void qc.invalidateQueries({ queryKey: modelCatalogKeys.all });
				void qc.invalidateQueries({ queryKey: quotaSnapshotsKey });
			});
	}, [login.data, qc]);

	const run = async (action: () => Promise<unknown>) => {
		if (working.current) return;
		working.current = true;
		setBusy(true);
		setError(undefined);
		try {
			await action();
		} catch (err) {
			setError(err instanceof Error ? err.message : t("antigravity.failed"));
		} finally {
			working.current = false;
			setBusy(false);
		}
	};

	const saveNote = async (id: string) => {
		const note = noteDraft.trim();
		setEditingNote(undefined);
		await run(async () => {
			await request(`${PATH}/accounts/${id}/note`, {
				method: "PATCH",
				body: JSON.stringify({ note }),
			});
			await qc.invalidateQueries({ queryKey });
		});
	};

	if (!data) {
		return (
			<Group gap="xs">
				{!status.isError && <Loader size="xs" />}
				<Text c="dimmed">{t(status.isError ? "antigravity.failed" : "antigravity.loading")}</Text>
			</Group>
		);
	}

	const config = { ...data.config, ...draft };
	const models = data.probe.catalog?.models ?? [];
	const levels = data.probe.catalog?.thoughtLevels?.length
		? data.probe.catalog.thoughtLevels
		: ["low", "medium", "high", "xhigh"];
	const activeAccountQuotas = quotasByAccount.get(data.activeId ?? "default") ?? [];

	return (
		<Stack gap="sm">
			{(error ?? login.data?.error) && <Alert color="red">{error ?? login.data?.error}</Alert>}
			{login.data?.state === "failed" && login.data.diagnostics?.length ? (
				<Alert color="gray" title={t("antigravity.diagnostics")}>
					{login.data.diagnostics.join("\n")}
				</Alert>
			) : null}
			{data.switchIncomplete && <Alert color="yellow">{t("antigravity.incomplete")}</Alert>}
			<Group>
				<Badge color={data.probe.state === "ready" ? "green" : "gray"}>
					{t(data.installed ? `antigravity.${data.probe.state}` : "antigravity.notInstalled")}
				</Badge>
				{probing && <Loader size="xs" />}
				{data.probe.version && <Text size="sm">{data.probe.version}</Text>}
				<Button
					size="xs"
					variant="light"
					loading={busy}
					disabled={!data.installed || busy || activeLogin}
					onClick={() => void run(refresh)}
				>
					{t("antigravity.refresh")}
				</Button>
				{data.installed && data.probe.state === "ready" && (
					<AntigravityQuotaRefreshButton onDone={() => void quotaSnapshots.refetch()} />
				)}
			</Group>

			<Group align="flex-end" gap="xs" wrap="nowrap">
				<TextInput
					style={{ flex: 1 }}
					label={t("antigravity.executable")}
					placeholder="agy"
					value={config.executablePath || data.resolvedExecutable || ""}
					onChange={(event) => setDraft({ ...draft, executablePath: event.currentTarget.value })}
				/>
				<Button
					size="sm"
					variant="light"
					disabled={data.installed}
					component="a"
					href={data.installUrl}
					target="_blank"
					rel="noopener noreferrer"
				>
					{t("antigravity.install")}
				</Button>
			</Group>

			{!data.installed && (
				<Text size="xs" c="dimmed">
					{t(
						data.config.executablePath
							? "antigravity.configuredPathHint"
							: "antigravity.installHint",
					)}
				</Text>
			)}
			{data.installed && data.probe.error && (
				<Alert color="yellow" title={t("antigravity.probeError")}>
					{data.probe.error}
				</Alert>
			)}

			<Select
				label={t("antigravity.model")}
				placeholder={t("antigravity.default")}
				clearable
				data={models.map(({ id, name }) => ({ value: id, label: name }))}
				value={config.defaultModel || null}
				onChange={(value) => setDraft({ ...draft, defaultModel: value ?? "" })}
			/>

			<Select
				label={t("antigravity.effort")}
				placeholder={t("antigravity.default")}
				clearable
				data={levels}
				value={config.defaultThoughtLevel ?? null}
				onChange={(value) =>
					setDraft({ ...draft, defaultThoughtLevel: value as AntigravityThoughtLevel | null })
				}
			/>

			<Switch
				label={t("antigravity.autoSwitch")}
				disabled={!data.keyringSupported}
				checked={config.autoSwitchAccount ?? false}
				onChange={(event) => setDraft({ ...draft, autoSwitchAccount: event.currentTarget.checked })}
			/>

			<Switch
				label={t("antigravity.disableAutoUpdate")}
				checked={config.disableAutoUpdate ?? true}
				onChange={(event) => setDraft({ ...draft, disableAutoUpdate: event.currentTarget.checked })}
			/>

			<ProxyOverrideField
				value={config.proxy ?? undefined}
				onChange={(next) => setDraft({ ...draft, proxy: next ?? null })}
				disabled={busy || activeLogin}
			/>

			<Group>
				<Button
					disabled={!Object.keys(draft).length || activeLogin}
					loading={busy}
					onClick={() =>
						void run(async () => {
							const saved = await request<{ config: Config }>(PATH, {
								method: "PATCH",
								body: JSON.stringify(draft),
							});
							const current = status.data;
							if (current) qc.setQueryData(queryKey, { ...current, config: saved.config });
							setDraft({});
							await invalidateAll();
						})
					}
				>
					{t("antigravity.save")}
				</Button>
			</Group>

			{models.length > 0 && (
				<Stack gap="xs">
					<Text fw={600}>{t("antigravity.visibleModels")}</Text>
					{models.map(({ id, name }) => (
						<Switch
							key={id}
							label={name}
							checked={!hiddenModels.has(`antigravity:${id}`)}
							onChange={() => onToggleHidden(`antigravity:${id}`)}
						/>
					))}
				</Stack>
			)}

			<Stack gap="xs">
				<Text fw={600}>{t("antigravity.accounts")}</Text>
				{!data.keyringSupported && (
					<Text size="xs" c="dimmed">
						{t("antigravity.singleAccountHint")}
					</Text>
				)}
				<Group>
					<Button
						variant="light"
						disabled={!data.installed || busy || activeLogin}
						onClick={() =>
							void run(async () => {
								const result = await request<Login>(`${PATH}/login`, { method: "POST" });
								setCode("");
								setFlowId(result.id);
							})
						}
					>
						{t("antigravity.login")}
					</Button>
				</Group>

				{activeLogin && (
					<Stack gap="xs">
						<Text size="sm">
							{t(
								login.data?.state === "submitted"
									? "antigravity.submitted"
									: "antigravity.loginHint",
							)}
						</Text>
						{login.data?.state === "waiting" && login.data.authUrl && (
							<Button
								variant="subtle"
								component="a"
								href={login.data.authUrl}
								target="_blank"
								rel="noopener noreferrer"
							>
								{t("antigravity.openGoogle")}
							</Button>
						)}
						{login.data?.state !== "submitted" && (
							<>
								<PasswordInput
									label={t("antigravity.code")}
									value={code}
									maxLength={4096}
									autoComplete="off"
									onChange={(event) => setCode(event.currentTarget.value)}
								/>
								<Button
									disabled={busy || !code.trim()}
									onClick={() =>
										void run(async () => {
											const payload = JSON.stringify({ code });
											setCode("");
											qc.setQueryData(
												loginKey,
												await request<Login>(`${PATH}/login/${flowId}/submit`, {
													method: "POST",
													body: payload,
												}),
											);
										})
									}
								>
									{t("antigravity.submit")}
								</Button>
							</>
						)}
						<Button
							variant="subtle"
							disabled={busy}
							onClick={() =>
								void run(async () => {
									setCode("");
									await request(`${PATH}/login/${flowId}`, { method: "DELETE" });
									await login.refetch();
								})
							}
						>
							{t("antigravity.cancel")}
						</Button>
					</Stack>
				)}

				{login.data?.state === "success" && (
					<Alert color="green">{t("antigravity.loggedIn")}</Alert>
				)}

				{!data.keyringSupported && activeAccountQuotas.length > 0 && (
					<Group gap="xs">
						{activeAccountQuotas.map((entry) => (
							<QuotaSnapshotIndicator
								key={entry.groupId}
								snapshot={entry.snapshot}
								title={groupLabel(entry.snapshot?.plan)}
								detailsFooter={
									<AntigravityQuotaRefreshButton onDone={() => void quotaSnapshots.refetch()} />
								}
							/>
						))}
					</Group>
				)}

				{data.accounts.map((account) => (
					<Group key={account.id} justify="space-between" wrap="nowrap">
						<Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
							<Text size="sm" truncate>
								{account.email ?? `${t("antigravity.account")} ${account.id.slice(0, 8)}`}
							</Text>
							{editingNote === account.id ? (
								<Group gap={4} wrap="nowrap">
									<TextInput
										size="xs"
										autoFocus
										placeholder={t("antigravity.notePlaceholder")}
										value={noteDraft}
										maxLength={120}
										onChange={(event) => setNoteDraft(event.currentTarget.value)}
										onKeyDown={(event) => {
											if (event.key === "Enter") void saveNote(account.id);
											if (event.key === "Escape") setEditingNote(undefined);
										}}
									/>
									<Button size="xs" variant="subtle" onClick={() => void saveNote(account.id)}>
										{t("antigravity.save")}
									</Button>
								</Group>
							) : (
								<Button
									size="xs"
									variant="subtle"
									disabled={busy}
									onClick={() => {
										setNoteDraft(account.note ?? "");
										setEditingNote(account.id);
									}}
								>
									{account.note ?? t("antigravity.addNote")}
								</Button>
							)}
						</Group>
						<Group gap="xs">
							{(quotasByAccount.get(account.id) ?? []).map((entry) => (
								<QuotaSnapshotIndicator
									key={entry.groupId}
									snapshot={entry.snapshot}
									title={groupLabel(entry.snapshot?.plan)}
									detailsFooter={
										account.id === data.activeId ? (
											<AntigravityQuotaRefreshButton onDone={() => void quotaSnapshots.refetch()} />
										) : undefined
									}
								/>
							))}
							{account.id === data.activeId && (
								<Badge color="green">{t("antigravity.active")}</Badge>
							)}
							<Switch
								size="xs"
								checked={!account.disabled}
								disabled={busy || activeLogin}
								aria-label={t("antigravity.enabledToggle", {
									name: account.note ?? account.email ?? "",
								})}
								onChange={(event) => {
									const enabled = event.currentTarget.checked;
									void run(async () => {
										await request(`${PATH}/accounts/${account.id}/enabled`, {
											method: "PATCH",
											body: JSON.stringify({ enabled }),
										});
										await qc.invalidateQueries({ queryKey });
									});
								}}
							/>
							{account.id !== data.activeId && data.keyringSupported && (
								<Button
									variant="subtle"
									size="xs"
									disabled={busy || activeLogin}
									onClick={() =>
										void run(async () => {
											await request(`${PATH}/accounts/${account.id}/switch`, { method: "POST" });
											await refresh();
										})
									}
								>
									{t("antigravity.switch")}
								</Button>
							)}
							<Button
								variant="subtle"
								color="red"
								size="xs"
								disabled={busy || activeLogin}
								onClick={async () => {
									if (!(await confirm({ message: t("antigravity.removeConfirm") }))) return;
									await run(async () => {
										await request(`${PATH}/accounts/${account.id}`, { method: "DELETE" });
										await invalidateAll();
									});
								}}
							>
								{t("antigravity.remove")}
							</Button>
						</Group>
					</Group>
				))}
			</Stack>
		</Stack>
	);
}
