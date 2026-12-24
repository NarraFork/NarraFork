import { Alert, Button, Group, Loader, Modal, Stack, Text, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import type { ModelDescription } from "@shared/model-catalog/schema/api";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useCurrentUser } from "../../../hooks/useCurrentUser";
import {
	invalidateModelCatalog,
	useModelDescription,
	useSetModelOverride,
} from "../../../hooks/useModelCatalog";
import { ApiError } from "../../../lib/api/client";
import type { ModelOption } from "../../../lib/constants";
import { modelProviderPrefix } from "../../../lib/model-search";
import { Z } from "../../../lib/z-index";
import {
	asDraft,
	changeFor,
	choicesFor,
	inheritedFields,
	type ModelEditField,
	ModelOverrideBasics,
	type OverrideDraft,
	useOverrideErrorMessage,
	withAvailableDefault,
} from "../../settings/ModelOverrideBasics";

interface Props {
	/** Always a concrete source, including when it represents a model-wide edit. */
	model: ModelOption;
	modelId?: string;
	scope: "model" | "connection";
	field?: ModelEditField;
	onClose: () => void;
	onDetails: () => void;
}

export function ModelParametersModal(props: Props) {
	return <Parameters key={`${props.scope}:${props.model.value}`} {...props} />;
}

function Parameters({ model, modelId, scope, field = "contextWindow", onClose, onDetails }: Props) {
	const { t } = useTranslation("settings");
	const { t: tn } = useTranslation("narrator");
	const errorMessage = useOverrideErrorMessage();
	const user = useCurrentUser();
	const readOnly = user.isPlaceholderData || user.data?.role !== "admin";
	const client = useQueryClient();
	const concrete = !!modelProviderPrefix(model.value);
	const description = useModelDescription(model.value, concrete, true);
	const save = useSetModelOverride();
	const [edit, setEdit] = useState<{ base: ModelDescription; draft: OverrideDraft }>();
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const disabled = readOnly || busy;
	// Freeze the target, all untouched fields and their revision together on first edit.
	const info = edit?.base ?? description.data;
	const wide = scope === "model";
	const moved = modelId !== undefined && info && info.catalogModelId !== modelId;
	const key = wide ? (info?.modelWideEditable ? info.catalogModelId : undefined) : model.value;
	const saved = wide ? info?.modelOverride : info?.connectionOverride;
	const inherited = wide
		? (info?.modelAutomatic ?? {})
		: info
			? inheritedFields(info, asDraft(info.modelOverride))
			: {};
	const draft = edit?.draft ?? asDraft(saved);
	const baseline =
		inherited.contextWindow === undefined ? undefined : inherited.contextWindow / 1_000;
	const windowK = String(draft.contextWindow ?? baseline ?? "");
	const limit = !wide ? info?.limits?.contextWindow : undefined;
	const over = limit !== undefined && Number(windowK) > limit / 1_000;
	const change = changeFor(
		edit &&
			baseline !== undefined &&
			Number(windowK) === baseline &&
			saved?.contextWindow !== inherited.contextWindow
			? { ...edit.draft, contextWindow: undefined }
			: edit?.draft,
		saved,
	);
	const invalidWindow =
		((windowK !== "" || baseline !== undefined) && !/^\d+(\.\d{1,3})?$/.test(windowK)) ||
		change.error?.field === "contextWindow";
	const canSave = !disabled && !invalidWindow && change.fields !== undefined;
	const resettable =
		draft.contextWindow !== undefined ||
		draft.reasoningLevels !== undefined ||
		draft.canDisableReasoning !== undefined ||
		draft.defaultReasoningLevel !== undefined;
	function update(next: OverrideDraft) {
		if (disabled || !info) return;
		const levelsChanged =
			next.reasoningLevels !== draft.reasoningLevels ||
			next.canDisableReasoning !== draft.canDisableReasoning;
		setEdit({ base: info, draft: levelsChanged ? withAvailableDefault(next, inherited) : next });
		setError("");
	}
	async function submit() {
		if (!canSave || !info || !key || moved || change.fields === undefined) return;
		setBusy(true);
		setError("");
		try {
			await save.mutateAsync({
				scope,
				key,
				model: model.value,
				fields: change.fields,
				expectedRevision: info.overrideRevision,
			});
		} catch (cause) {
			if (cause instanceof ApiError && cause.status === 409) {
				await invalidateModelCatalog(client);
				setEdit(undefined);
				setError(t("modelParameters.changed"));
			} else {
				setError(errorMessage(cause));
			}
			return;
		} finally {
			setBusy(false);
		}
		notifications.show({ message: t("catalog.saved"), color: "green" });
		onClose();
	}

	return (
		<Modal
			opened
			centered
			size="sm"
			padding="md"
			zIndex={Z.modal + 1}
			overlayProps={{ backgroundOpacity: 0.32 }}
			title={
				<Text component="span" size="sm" fw={600} style={{ overflowWrap: "anywhere" }}>
					{model.label}
				</Text>
			}
			closeButtonProps={{ disabled: busy, "aria-label": t("common:close") }}
			onClose={() => {
				if (!busy) onClose();
			}}
		>
			{description.isLoading ? (
				<Loader size="sm" />
			) : description.error && !info ? (
				<Alert color="red">
					{description.error.message}
					<Button variant="subtle" size="compact-xs" onClick={() => void description.refetch()}>
						{t("common:retry")}
					</Button>
				</Alert>
			) : !concrete || !info || info.model !== model.value || moved || !key ? (
				<Alert color="orange">{t(moved ? "modelParameters.moved" : "catalog.invalid.key")}</Alert>
			) : (
				<form
					data-model-parameters={scope}
					onSubmit={(event) => {
						event.preventDefault();
						event.stopPropagation();
						void submit();
					}}
				>
					<Stack gap="md">
						<Group gap={6} justify="space-between" wrap="nowrap">
							<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
								{t(wide ? "modelParameters.model" : "modelParameters.connection", {
									source: model.value,
								})}
							</Text>
							{!readOnly && (
								<Button
									type="button"
									size="compact-xs"
									variant="subtle"
									style={{ flexShrink: 0 }}
									disabled={busy || !resettable}
									onClick={() =>
										update({
											...draft,
											contextWindow: undefined,
											reasoningLevels: undefined,
											canDisableReasoning: undefined,
											defaultReasoningLevel: undefined,
										})
									}
								>
									{t(wide ? "modelParameters.restore" : "modelParameters.inherit")}
								</Button>
							)}
						</Group>
						{readOnly && (
							<Text size="xs" c="dimmed">
								{t("catalog.readOnly")}
							</Text>
						)}
						<Stack gap={4} data-model-field="contextWindow">
							<TextInput
								{...(field === "contextWindow" && !readOnly
									? { autoFocus: true, "data-autofocus": true }
									: {})}
								label={t("catalog.field.contextWindow")}
								rightSection="K"
								inputMode="decimal"
								placeholder={t("catalog.notSet")}
								disabled={disabled}
								value={windowK}
								onChange={(event) => update({ ...draft, contextWindow: event.currentTarget.value })}
								error={invalidWindow ? t("modelParameters.invalidWindow") : undefined}
							/>
							<Text size="xs" c={over ? "orange" : "dimmed"}>
								{limit === undefined
									? t("modelParameters.budget")
									: t(over ? "modelParameters.overLimit" : "modelParameters.limit", {
											value: limit / 1_000,
										})}
							</Text>
						</Stack>
						<ModelOverrideBasics
							compact
							draft={draft}
							inherited={inherited}
							legacyModel={
								wide ||
								(!info.modelOverride?.reasoningLevels &&
									info.effective.reasoningLevels?.origin === "catalog")
									? info.catalogModelId
									: undefined
							}
							initialEditField={readOnly ? undefined : field}
							disabled={disabled}
							onChange={update}
						/>
						{!wide && resettable && (
							<Text size="xs" c="dimmed">
								{t("modelParameters.inherited", {
									window: baseline === undefined ? t("catalog.notSet") : `${baseline}K`,
									levels:
										inherited.reasoningLevels === undefined
											? t("catalog.notSet")
											: choicesFor({}, inherited)
													.map((level) => tn(`reasoning_${level}`))
													.join(" / ") || t("catalog.none"),
								})}
							</Text>
						)}
						{(error || (change.error && !invalidWindow)) && (
							<Alert color="red" p="xs">
								{error || errorMessage(change.error)}
							</Alert>
						)}
						<Group gap={8} justify="space-between">
							<Button
								type="button"
								size="compact-xs"
								variant="subtle"
								onClick={onDetails}
								disabled={busy}
							>
								{t(
									change.fields !== undefined || change.error || invalidWindow
										? "modelParameters.discardDetails"
										: "modelParameters.details",
								)}
							</Button>
							<Group gap={8}>
								<Button type="button" size="xs" variant="default" disabled={busy} onClick={onClose}>
									{t(readOnly ? "common:close" : "catalog.cancel")}
								</Button>
								{!readOnly && (
									<Button type="submit" size="xs" loading={busy} disabled={!canSave}>
										{t("catalog.save")}
									</Button>
								)}
							</Group>
						</Group>
					</Stack>
				</form>
			)}
		</Modal>
	);
}
