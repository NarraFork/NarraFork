import { api } from "@frontend/lib/api";
import {
	Alert,
	Badge,
	Button,
	Checkbox,
	Divider,
	Group,
	Loader,
	Modal,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import type {
	WorktreeRemovalConfirmation,
	WorktreeRemovalPlan,
	WorktreeRemovalReconcileResult,
	WorktreeRemovalResult,
} from "@shared/narrator-worktrees";
import { IconAlertTriangle, IconTrash } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { worktreeDirectoryLabel } from "./worktree-list-view";
import {
	failureOf,
	requiredConfirmations,
	WorktreeRemovalFlow,
	type WorktreeRemovalFlowState,
} from "./worktree-removal-flow";

const confirmationLabels: Record<WorktreeRemovalConfirmation, string> = {
	force: "worktree.removeForce",
	ignored: "worktree.removeIgnoredConfirm",
	acknowledgeUnregistered: "worktree.removeUnregisteredConfirm",
};
const reconciliationLabels: Record<WorktreeRemovalReconcileResult["outcome"], string> = {
	restored: "worktree.removeRestored",
	finalized: "worktree.removeFinalized",
	unchanged: "worktree.removeUnchanged",
};

function useRemovalTranslation() {
	const { t } = useTranslation("narrator");
	const translated = (code?: string, params?: Record<string, string | number>) => {
		if (!code) return undefined;
		const key = `worktree.removeBlocker_${code}`;
		const text = t(key, { replace: params });
		if (text !== key) return text;
		const missing = "\u0000missing";
		const catalogued = t(code, { ns: "errors", defaultValue: missing });
		return catalogued === missing ? undefined : catalogued;
	};
	return { t, translated };
}

interface RemovalProps {
	opened: boolean;
	narratorId: string;
	worktreePath: string | null;
	workspaceKey: string;
	onClose: () => void;
	onRemoved: (result: WorktreeRemovalResult, plan: WorktreeRemovalPlan) => void;
	onChanged?: () => void;
}

/** Reopening or switching targets cannot inherit ticks, errors or late responses. */
export function WorktreeRemovalDialog(props: RemovalProps) {
	const { opened, worktreePath, narratorId, workspaceKey } = props;
	if (!opened || !worktreePath) return null;
	return (
		<RemovalSession
			key={JSON.stringify([narratorId, workspaceKey, worktreePath])}
			{...props}
			worktreePath={worktreePath}
		/>
	);
}

function RemovalSession({
	narratorId,
	worktreePath,
	workspaceKey,
	onClose,
	onRemoved,
	onChanged,
}: RemovalProps & { worktreePath: string }) {
	const { t, translated } = useRemovalTranslation();
	const [state, setState] = useState<WorktreeRemovalFlowState>({
		step: "idle",
		busy: false,
		confirmed: [],
	});
	const [flow] = useState(
		() =>
			new WorktreeRemovalFlow(
				{
					plan: (input) => api.planNarratorWorktreeRemoval(narratorId, input),
					remove: (input) => api.removeNarratorWorktree(narratorId, input),
					reconcile: (input) => api.reconcileNarratorWorktreeRemoval(narratorId, input),
					archive: async (id) => {
						await api.archiveNarrator(id);
					},
				},
				setState,
				{ workspaceKey, path: worktreePath },
			),
	);
	const alive = useRef(false);
	useEffect(() => {
		alive.current = true;
		void flow.load();
		return () => {
			alive.current = false;
		};
	}, [flow]);
	const { busy, plan, effects, refreshError, reconciled, step } = state;
	const matching = plan?.blockers.find((blocker) => blocker.code === state.errorCode);
	const failure = translated(state.errorCode, matching?.params) ?? state.error;
	const actions = Object.entries(effects ?? {})
		.filter(([, count]) => count > 0)
		.map(([key, count]) => t(`worktree.removeApplied_${key}`, { count }))
		.join(" · ");
	const reload = (
		<Button variant="default" disabled={busy} onClick={() => void flow.load()}>
			{t("worktree.removeReload")}
		</Button>
	);
	return (
		<Modal
			opened
			onClose={() => !busy && onClose()}
			title={t("worktree.removeTitle")}
			closeOnClickOutside={!busy}
			closeOnEscape={!busy}
			size="lg"
		>
			<Stack gap="sm">
				<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
					{plan?.worktree.path ?? worktreePath}
				</Text>
				{busy && (
					<Group gap="xs" role="status">
						<Loader size="xs" />
						<Text size="sm">
							{t(
								step === "remove"
									? "worktree.removeRunning"
									: step === "reconcile"
										? "worktree.removeReconciling"
										: step === "archive"
											? "worktree.removeArchiving"
											: "worktree.removeChecking",
							)}
						</Text>
					</Group>
				)}
				{state.error && !matching && <Alert color="red">{failure}</Alert>}
				{actions && <Alert color="orange">{t("worktree.removeActualEffects", { actions })}</Alert>}
				{refreshError && (
					<Alert color="red">
						{t("worktree.removeRefreshFailed", {
							reason: translated(refreshError.errorCode) ?? refreshError.error,
						})}
					</Alert>
				)}
				{reconciled && (
					<Alert color={reconciled === "unchanged" ? "blue" : "green"}>
						{t(reconciliationLabels[reconciled])}
					</Alert>
				)}
				{!plan && !busy && step !== "done" && reload}
				{plan && (
					<>
						<Stack gap={2}>
							<Text size="sm" fw={500} truncate title={plan.worktree.branch ?? plan.worktree.path}>
								{plan.worktree.branch ?? worktreeDirectoryLabel(plan.worktree.path)}
							</Text>
							<Group gap={4} mt={4}>
								<Badge size="xs" color={plan.worktree.present ? "gray" : "red"}>
									{t(plan.worktree.present ? "worktree.removePresent" : "worktree.removeMissing")}
								</Badge>
								<Badge size="xs" color={plan.worktree.registered ? "indigo" : "yellow"}>
									{t(
										plan.worktree.registered
											? "worktree.removeRegistered"
											: "worktree.removeUnregistered",
									)}
								</Badge>
								{plan.worktree.dirty && (
									<Badge size="xs" color="orange">
										{t(
											plan.worktree.dirtyExact === false
												? "worktree.removeDirtyAtLeast"
												: "worktree.removeDirty",
											{ count: plan.worktree.dirtyFileCount },
										)}
									</Badge>
								)}
								{plan.worktree.unreachableCommits > 0 && (
									<Badge size="xs" color="red">
										{t("worktree.removeUnreachable", { count: plan.worktree.unreachableCommits })}
									</Badge>
								)}
								{plan.worktree.locked && (
									<Badge size="xs" color="yellow">
										{t("worktree.locked")}
									</Badge>
								)}
							</Group>
						</Stack>
						<Text size="xs" c="dimmed">
							{t(
								plan.worktree.mode === "prune"
									? "worktree.removePruneOnly"
									: plan.worktree.mode === "rows"
										? "worktree.removeRowsOnly"
										: "worktree.removeIgnoredNote",
							)}
						</Text>
						{plan.worktree.mode === "remove" &&
							((plan.worktree.ignoredCount ?? 0) > 0 || (plan.worktree.hiddenCount ?? 0) > 0) && (
								<Alert color="orange" icon={<IconAlertTriangle size={16} />}>
									{(plan.worktree.ignoredCount ?? 0) > 0 && (
										<Text size="sm">
											{t("worktree.removeIgnored", { count: plan.worktree.ignoredCount })}
										</Text>
									)}
									{(plan.worktree.hiddenCount ?? 0) > 0 && (
										<Text size="sm">
											{t("worktree.removeHidden", { count: plan.worktree.hiddenCount })}
										</Text>
									)}
									{plan.worktree.ignoredSamples?.length ? (
										<Text
											size="xs"
											ff="monospace"
											style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
										>
											{t("worktree.removeSamples")}{" "}
											{plan.worktree.ignoredSamples.map((path) => JSON.stringify(path)).join("\n")}
										</Text>
									) : null}
								</Alert>
							)}
						<Divider />
						<Text size="sm" fw={500}>
							{t("worktree.removeDependents")}
						</Text>
						{plan.dependents.length === 0 ? (
							<Text size="xs" c="dimmed">
								{t("worktree.removeNoDependents")}
							</Text>
						) : (
							<Stack gap={4}>
								{plan.relocateTo && (
									<Text size="xs" style={{ overflowWrap: "anywhere" }}>
										{t("worktree.removeRelocateTo", { path: plan.relocateTo })}
									</Text>
								)}
								{plan.dependents.map((dependent) => (
									<Group key={dependent.id} gap="xs" wrap="nowrap">
										<Text
											size="xs"
											truncate
											style={{ flex: 1 }}
											title={dependent.title ?? undefined}
										>
											{dependent.title?.trim() || t("worktree.removeUntitled")}
										</Text>
										{dependent.kind === "self" && (
											<Badge size="xs">{t("worktree.removeDependentSelf")}</Badge>
										)}
										{dependent.kind === "subagent" && (
											<Badge size="xs" color="grape">
												{t("worktree.removeDependentSubagent")}
											</Badge>
										)}
										{dependent.running && (
											<Badge size="xs" color="orange">
												{t("worktree.removeDependentRunning")}
											</Badge>
										)}
										{dependent.status === "archived" && (
											<Badge size="xs" color="gray">
												{t("worktree.removeDependentArchived")}
											</Badge>
										)}
										{dependent.kind === "primary" && dependent.status !== "archived" && (
											<Button
												size="compact-xs"
												variant="light"
												disabled={busy || dependent.running}
												onClick={() => void flow.archiveDependent(dependent.id)}
											>
												{t("worktree.removeArchive")}
											</Button>
										)}
									</Group>
								))}
							</Stack>
						)}
						<Text size="xs" c="dimmed">
							{t("worktree.removeEffects", {
								tasks: plan.inventory.backgroundTasks,
								browsers: plan.inventory.browserSessions,
								terminals: plan.inventory.terminals,
								trees: plan.inventory.treeSnapshots,
							})}
						</Text>
						{plan.blockers.length > 0 && (
							<Alert color="red" icon={<IconAlertTriangle size={16} />}>
								<Stack gap={4}>
									{plan.blockers.map((blocker) => (
										<Text key={blocker.code} size="xs">
											{translated(blocker.code, blocker.params) ?? blocker.code}
										</Text>
									))}
								</Stack>
							</Alert>
						)}
						{plan.status === "ready" && !plan.digest && (
							<Alert color="red">{t("worktree.removeOldPlan")}</Alert>
						)}
						{plan.status === "ready" &&
							plan.digest &&
							!plan.recovery &&
							requiredConfirmations(plan).map((confirmation) => (
								<Checkbox
									key={confirmation}
									size="xs"
									disabled={busy}
									checked={state.confirmed.includes(confirmation)}
									onChange={(event) => flow.toggle(confirmation, event.currentTarget.checked)}
									label={t(confirmationLabels[confirmation])}
								/>
							))}
						{plan.blockers.some(
							(blocker) => blocker.code === "WORKTREE_REMOVAL_DEPENDENT_NOT_ARCHIVED",
						) && (
							<Text size="xs" c="dimmed">
								{t("worktree.removeArchiveHint")}
							</Text>
						)}
						<Group justify="space-between">
							{reload}
							{plan.recovery ? (
								<Button
									disabled={busy}
									loading={step === "reconcile"}
									onClick={async () => {
										const result = await flow.reconcile();
										if (result && alive.current) onChanged?.();
									}}
								>
									{t("worktree.removeReconcile")}
								</Button>
							) : (
								<Button
									color="red"
									leftSection={<IconTrash size={16} />}
									loading={step === "remove"}
									disabled={!flow.canSubmit}
									onClick={async () => {
										const result = await flow.submit();
										if (!alive.current) return;
										if (result) onRemoved(result, plan);
										else if (flow.state.effects) onChanged?.();
									}}
								>
									{t("worktree.removeConfirm")}
								</Button>
							)}
						</Group>
					</>
				)}
			</Stack>
		</Modal>
	);
}

/** A finalized checkout may already be absent from the Git list. No delete action here. */
export function WorktreeRegistrationCheck({
	narratorId,
	workspaceKey,
	expectedRevision,
	onChanged,
}: {
	narratorId: string;
	workspaceKey: string;
	expectedRevision: number;
	onChanged: () => void;
}) {
	const { t, translated } = useRemovalTranslation();
	const [path, setPath] = useState("");
	const [busy, setBusy] = useState(false);
	const [outcome, setOutcome] = useState<WorktreeRemovalReconcileResult["outcome"]>();
	const [error, setError] = useState<string>();
	const check = async () => {
		if (busy || !path.trim()) return;
		setBusy(true);
		setOutcome(undefined);
		setError(undefined);
		try {
			const result = await api.reconcileNarratorWorktreeRemoval(narratorId, {
				workspaceKey,
				expectedRevision,
				path,
			});
			setOutcome(result.outcome);
			onChanged();
		} catch (cause) {
			const failure = failureOf(cause);
			setError(translated(failure.errorCode) ?? failure.error);
		} finally {
			setBusy(false);
		}
	};
	return (
		<details>
			<summary style={{ cursor: "pointer", fontSize: "var(--mantine-font-size-sm)" }}>
				{t("worktree.removeReconcileByPath")}
			</summary>
			<Stack mt="xs" gap="xs">
				<Text size="xs" c="dimmed">
					{t("worktree.removeReconcileHint")}
				</Text>
				<TextInput
					label={t("worktree.removeReconcilePath")}
					value={path}
					disabled={busy}
					onChange={(event) => {
						setPath(event.currentTarget.value);
						setOutcome(undefined);
						setError(undefined);
					}}
				/>
				<Button variant="light" disabled={busy || !path.trim()} loading={busy} onClick={check}>
					{t("worktree.removeReconcile")}
				</Button>
				{outcome && (
					<Alert color={outcome === "unchanged" ? "blue" : "green"}>
						{t(reconciliationLabels[outcome])}
					</Alert>
				)}
				{error && <Alert color="red">{error}</Alert>}
			</Stack>
		</details>
	);
}
