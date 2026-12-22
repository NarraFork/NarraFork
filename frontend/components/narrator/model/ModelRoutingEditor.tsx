import {
	ActionIcon,
	Button,
	Group,
	Loader,
	Radio,
	SegmentedControl,
	Stack,
	Text,
} from "@mantine/core";
import { autoModelValue, parseAutoModelValue } from "@shared/auto-model";
import { decideAutoRoute } from "@shared/auto-route-strategy";
import {
	DEFAULT_ROUTING_RULE,
	type RoutingQuery,
	type RoutingSave,
	type RoutingTarget,
	type RoutingUndo,
	type RoutingView,
} from "@shared/model-routing";
import { IconArrowLeft, IconArrowRight } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../../hooks/useCurrentUser";
import { useAllModels } from "../../../hooks/useModels";
import { runtimeSettingsQueryKey } from "../../../hooks/useRuntimeSettings";
import { ApiError, getAuthSnapshot } from "../../../lib/api/client";
import { modelRoutingApi } from "../../../lib/api/model-routing";
import { modelProviderPrefix } from "../../../lib/model-search";
import { draftRule, restoreDefaultRule, routingDraft } from "./model-routing-draft";
import { ModelRoutingOrder } from "./ModelRoutingOrder";
import classes from "./ModelRoutingEditor.module.css";

type Props = RoutingQuery & { onClose: () => void };
type Scope = RoutingTarget["scope"];

/** An inline subview of both the source menu and the settings dialog. */
export function ModelRoutingEditor(props: Props) {
	const { t } = useTranslation("settings");
	const user = useCurrentUser();
	const { generation, hasToken } = getAuthSnapshot();
	if (!hasToken || user.isPlaceholderData || user.data?.role !== "admin") {
		return (
			<Stack p="xs" gap={6}>
				{user.isLoading || user.isPlaceholderData ? (
					<Loader size="xs" />
				) : (
					<Text size="xs">{user.error?.message ?? t("routing.adminOnly")}</Text>
				)}
				<Button size="xs" variant="default" onClick={props.onClose}>
					{t("common:back")}
				</Button>
			</Stack>
		);
	}
	return (
		<EditorSession
			key={JSON.stringify([generation, props.modelId])}
			{...props}
			generation={generation}
		/>
	);
}

function EditorSession({
	modelId,
	stickyProvider,
	generation,
	onClose,
}: Props & { generation: number }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	// Only use the menu/settings cache for labels and the optional example. The routing
	// endpoint, not the visible picker rows, owns the list of sortable sources.
	const { autoModels, providerLabels } = useAllModels(false);
	const [query] = useState<RoutingQuery>(() => {
		if (modelId) return { modelId, stickyProvider };
		const sample = autoModels.find((model) => (model.autoSources?.length ?? 0) > 1);
		return { modelId: parseAutoModelValue(sample?.value) ?? undefined };
	});
	const example = query.modelId && autoModelValue(query.modelId);
	const model = autoModels.find((item) => item.value === example);
	const [scope, setScope] = useState<Scope>(modelId ? "model" : "global");
	// Do not let focus refetches or another open editor rebase a draft on a newer
	// revision. The server rejects concurrent saves; reloading is an explicit action.
	const queryKey = ["model-routing", generation, useId(), query];
	const read = useQuery({
		queryKey,
		queryFn: ({ signal }) => modelRoutingApi.get(query, signal),
		staleTime: Infinity,
		gcTime: 0,
		retry: false,
	});
	const write = useMutation({
		mutationFn: (input: RoutingSave | RoutingUndo) => {
			if (getAuthSnapshot().generation !== generation)
				throw new DOMException("Session changed", "AbortError");
			return "rule" in input ? modelRoutingApi.save(input) : modelRoutingApi.undo(input);
		},
		onSuccess: (result) => {
			if (getAuthSnapshot().generation !== generation) return;
			qc.setQueryData(queryKey, result);
			void qc.invalidateQueries({ queryKey: ["settings", "auto-models"] });
			void qc.invalidateQueries({ queryKey: ["routing-overrides", generation] });
			void qc.invalidateQueries({ queryKey: runtimeSettingsQueryKey(generation) });
			void qc.invalidateQueries({ queryKey: ["model-catalog", "runtime", generation] });
			void qc.invalidateQueries({ queryKey: ["model-catalog", "options", generation] });
			void qc.invalidateQueries({ queryKey: ["model-catalog", "source-preview", generation] });
		},
	});
	if (!read.data || read.error) {
		return (
			<Group gap="xs" p="xs">
				<Button size="xs" variant="default" onClick={onClose}>
					{t("common:back")}
				</Button>
				{read.error ? (
					<>
						<Text size="xs" c="red" role="alert">
							{read.error.message}
						</Text>
						<Button size="xs" loading={read.isFetching} onClick={() => void read.refetch()}>
							{t("common:retry")}
						</Button>
					</>
				) : (
					<Loader size="xs" />
				)}
			</Group>
		);
	}
	const switchScope = (next: Scope) => {
		write.reset();
		setScope(next);
	};
	return (
		<RoutingForm
			key={`${scope}:${read.data.revision}`}
			query={query}
			view={read.data}
			scope={scope}
			name={model?.label ?? query.modelId ?? ""}
			manualSources={model?.manualSources}
			label={(value) => {
				const prefix = modelProviderPrefix(value) ?? value;
				return Object.hasOwn(providerLabels, prefix) ? providerLabels[prefix] : prefix;
			}}
			busy={write.isPending || read.isFetching}
			error={write.error}
			notice={
				write.isSuccess
					? "rule" in write.variables
						? t("routing.saved")
						: t("routing.undone")
					: undefined
			}
			reload={() => {
				write.reset();
				void read.refetch();
			}}
			commit={write.mutate}
			editDefault={() => switchScope("global")}
			onClose={modelId && scope === "global" ? () => switchScope("model") : onClose}
		/>
	);
}

interface RoutingFormProps {
	query: RoutingQuery;
	view: RoutingView;
	scope: Scope;
	name: string;
	manualSources?: string[];
	label: (value: string) => string;
	busy: boolean;
	error: Error | null;
	notice?: string;
	reload: () => void;
	commit: (input: RoutingSave | RoutingUndo) => void;
	editDefault: () => void;
	onClose: () => void;
}

function RoutingPreview({
	query,
	view,
	scope,
	name,
	label,
	rule,
}: Pick<RoutingFormProps, "query" | "view" | "scope" | "name" | "label"> &
	Pick<RoutingSave, "rule">) {
	const { t } = useTranslation("settings");
	if (!query.modelId)
		return (
			<Text size="xs" c="dimmed">
				{t("routing.noExample")}
			</Text>
		);
	const global = scope === "global";
	const title = global ? t("routing.previewFor", { model: name }) : t("routing.preview");
	if (global && view.override)
		return (
			<>
				<Text size="xs">{title}</Text>
				<Text size="xs" c="dimmed">
					{t("routing.unchanged")}
				</Text>
			</>
		);
	const preview = decideAutoRoute(view.sources, rule ?? view.defaultRule, query.stickyProvider);
	// The backend may retain a previous binding while offline. It is not a usable source.
	const before = view.decision?.reason === "unavailable" ? null : view.decision?.value;
	const after = preview.reason === "unavailable" ? null : preview.value;
	return (
		<>
			<Group gap={5}>
				<Text size="xs" flex={1} miw={0}>
					{title}
				</Text>
				{before && before !== after && (
					<>
						<Text size="xs" c="dimmed">
							{label(before)}
						</Text>
						<IconArrowRight size={14} />
					</>
				)}
				<Text size="xs" fw={600} c={after ? "indigo" : "orange"}>
					{after ? label(after) : t("routing.noSource")}
				</Text>
			</Group>
			{after && (
				<Text size="xs" c="dimmed">
					{t(`routing.reason.${preview.reason}`)}
				</Text>
			)}
		</>
	);
}

function RoutingForm({
	query,
	view,
	scope,
	name,
	manualSources,
	label,
	busy,
	error,
	notice,
	reload,
	commit,
	editDefault,
	onClose,
}: RoutingFormProps) {
	const { t } = useTranslation("settings");
	const global = scope === "global";
	const title = global ? t("routing.defaults") : t("routing.modelTitle", { model: name });
	const [initial] = useState(() => routingDraft(view, scope));
	const [draft, setDraft] = useState(initial);
	const [confirm, setConfirm] = useState<"discard" | "undo">();
	const rule = draftRule(draft);
	const dirty = JSON.stringify(rule) !== JSON.stringify(draftRule(initial));
	const originalOrder = global && JSON.stringify(rule) === JSON.stringify(DEFAULT_ROUTING_RULE);
	const locked = busy || !!confirm;
	const canUndo =
		view.canUndo &&
		view.undoTarget?.scope === scope &&
		(global || view.undoTarget.modelId === query.modelId);
	const conflict = error instanceof ApiError && error.status === 409;
	const leave = () => {
		if (busy) return;
		if (confirm) setConfirm(undefined);
		else if (dirty) setConfirm("discard");
		else onClose();
	};
	const missingSources = !global && !!rule && !view.sources.length;
	const saveLabel = global
		? t("routing.saveGlobal")
		: draft.custom
			? t("routing.saveModel")
			: t("routing.saveReset");
	return (
		<div
			className={classes.editor}
			onKeyDown={(event) => {
				if (event.key !== "Tab") event.stopPropagation();
				if (event.key === "Escape") {
					event.preventDefault();
					leave();
				}
			}}
		>
			<Group gap={6} wrap="nowrap" className={classes.header}>
				<ActionIcon
					variant="subtle"
					color="gray"
					size="sm"
					autoFocus
					aria-label={t("common:back")}
					onClick={leave}
					disabled={busy}
				>
					<IconArrowLeft size={16} />
				</ActionIcon>
				<Text size="sm" fw={600} flex={1} miw={0}>
					{title}
				</Text>
				{dirty ? (
					<Text size="xs" c="dimmed">
						{t("routing.dirty")}
					</Text>
				) : (
					notice && (
						<Text size="xs" role="status" c="teal">
							{notice}
						</Text>
					)
				)}
			</Group>
			<Stack gap={8} className={classes.body}>
				<Text size="xs" c="dimmed">
					{global ? t("routing.globalHint") : t("routing.modelHint")}
				</Text>
				{global ? (
					<Group justify="space-between" gap={4}>
						<Text size="xs" fw={600}>
							{t("routing.smart")}
						</Text>
						<Button
							variant="subtle"
							size="compact-xs"
							disabled={locked || originalOrder}
							onClick={() => setDraft(restoreDefaultRule(view))}
						>
							{t("routing.reset")}
						</Button>
					</Group>
				) : (
					<>
						<Radio.Group
							aria-label={title}
							value={draft.custom ? "custom" : "default"}
							onChange={(next) => setDraft({ ...draft, custom: next === "custom" })}
						>
							<Stack gap={6}>
								<Group gap={4} justify="space-between">
									<Radio
										size="xs"
										disabled={locked}
										value="default"
										label={t("routing.useDefault")}
									/>
									<Button
										size="compact-xs"
										variant="subtle"
										disabled={locked || dirty}
										onClick={editDefault}
									>
										{t("routing.editDefault")}
									</Button>
								</Group>
								<Radio size="xs" disabled={locked} value="custom" label={t("routing.custom")} />
							</Stack>
						</Radio.Group>
						{draft.custom ? (
							<SegmentedControl
								size="xs"
								fullWidth
								disabled={locked}
								value={draft.mode}
								data={[
									{ value: "smart", label: t("routing.smart") },
									{ value: "ordered", label: t("routing.ordered") },
								]}
								onChange={(next) =>
									setDraft({ ...draft, mode: next === "ordered" ? "ordered" : "smart" })
								}
							/>
						) : (
							<Text size="xs" c="dimmed">
								{view.defaultRule.factors
									.map((factor) => t(`routing.factor.${factor}`))
									.join(" → ") || t("routing.reason.fallback")}
							</Text>
						)}
					</>
				)}
				{draft.custom && (
					<ModelRoutingOrder
						draft={draft}
						onChange={setDraft}
						disabled={locked}
						sources={view.sources}
						manualSources={manualSources}
						label={label}
					/>
				)}
				<Stack className={classes.preview} gap={4} role="status">
					{global && view.overrides.length > 0 && (
						<Text size="xs" c="dimmed">
							{t("routing.exceptions", { count: view.overrides.length })}
						</Text>
					)}
					<RoutingPreview
						query={query}
						view={view}
						name={name}
						scope={scope}
						label={label}
						rule={rule}
					/>
				</Stack>
			</Stack>
			<Stack gap={5} className={classes.footer}>
				{error && (
					<Text role="alert" size="xs" c="red">
						{conflict ? t("routing.conflict") : error.message}
					</Text>
				)}
				{confirm ? (
					<>
						<Text size="xs" role="alert">
							{confirm === "discard"
								? global
									? t("routing.discardGlobal")
									: t("routing.discardModel", { model: name })
								: global
									? t("routing.undoGlobal")
									: t("routing.undoModel", { model: name })}
						</Text>
						<Group gap={6} justify="flex-end">
							<Button size="xs" variant="default" onClick={() => setConfirm(undefined)}>
								{t("common:cancel")}
							</Button>
							<Button
								size="xs"
								color="red"
								variant="light"
								onClick={() => {
									if (confirm === "discard") onClose();
									else if (canUndo && !dirty) {
										setConfirm(undefined);
										commit({ ...query, revision: view.revision });
									}
								}}
							>
								{confirm === "discard" ? t("unsavedDiscard") : t("routing.undo")}
							</Button>
						</Group>
					</>
				) : (
					<Group justify="flex-end" gap={6}>
						{!dirty && !conflict && canUndo && (
							<Button
								size="compact-xs"
								variant="subtle"
								disabled={busy}
								mr="auto"
								onClick={() => setConfirm("undo")}
							>
								{t("routing.undo")}
							</Button>
						)}
						<Button size="xs" variant="default" disabled={busy} onClick={leave}>
							{dirty ? t("common:cancel") : t("common:close")}
						</Button>
						{conflict ? (
							<Button size="xs" variant="light" onClick={reload}>
								{t("routing.reload")}
							</Button>
						) : (
							(dirty || (draft.custom && !canUndo)) && (
								<Button
									size="xs"
									disabled={!dirty || missingSources}
									loading={busy}
									onClick={() =>
										commit({
											...query,
											scope,
											revision: view.revision,
											rule: originalOrder ? null : rule,
										})
									}
								>
									{saveLabel}
								</Button>
							)
						)}
					</Group>
				)}
			</Stack>
		</div>
	);
}
