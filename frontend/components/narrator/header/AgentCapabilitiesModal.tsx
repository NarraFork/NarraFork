import { api } from "@frontend/lib/api";
import { describeApiError } from "@frontend/lib/api-error";
import {
	Alert,
	Badge,
	Button,
	Checkbox,
	Group,
	Modal,
	SegmentedControl,
	Stack,
	Text,
} from "@mantine/core";
import {
	AGENT_CAPABILITY_KEYS,
	type AgentCapabilityMode,
	type AgentCapabilityPatch,
	type AgentCapabilityView,
} from "@shared/agent-capabilities";
import { IconRefresh } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

// Keep only explicit edits. A refresh can change an untouched field while this dialog is open.
function changedFields(view: AgentCapabilityView, edits: AgentCapabilityPatch) {
	const patch: AgentCapabilityPatch = {};
	for (const key of AGENT_CAPABILITY_KEYS) {
		const mode = edits.capabilities?.[key];
		if (mode !== undefined && mode !== view.capabilities[key]) {
			patch.capabilities ??= {};
			patch.capabilities[key] = mode;
		}
		const locked = edits.locks?.[key];
		if (locked !== undefined && locked !== view.locked.includes(key)) {
			patch.locks ??= {};
			patch.locks[key] = locked;
		}
	}
	return patch;
}

export default function AgentCapabilitiesModal({
	narratorId,
	canWrite,
	onClose,
}: {
	narratorId: string;
	canWrite: boolean;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrator");
	const client = useQueryClient();
	// custom_traits_changed invalidates this prefix when another user or the parent edits the agent.
	const queryKey = ["narrators", narratorId, "custom-traits", "agent-capabilities"];
	const query = useQuery({
		queryKey,
		queryFn: ({ signal }) => api.getAgentCapabilities(narratorId, signal),
		retry: false,
		gcTime: 0,
	});
	const [draft, setDraft] = useState<AgentCapabilityPatch>({});
	const save = useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: (patch: AgentCapabilityPatch) => api.updateAgentCapabilities(narratorId, patch),
		onSuccess: async (view) => {
			await client.cancelQueries({ queryKey });
			client.setQueryData(queryKey, view);
			setDraft({});
		},
	});
	const view = query.isError ? undefined : query.data;
	const patch = view && canWrite ? changedFields(view, draft) : {};
	const dirty = !!(patch.capabilities || patch.locks);
	const error = query.error ?? save.error;
	const edit = (next: AgentCapabilityPatch) => {
		if (!view || !canWrite || save.isPending) return;
		save.reset();
		setDraft(changedFields(view, next));
	};

	return (
		<Modal
			opened
			title={t("agentCapabilities.title")}
			onClose={onClose}
			closeButtonProps={{ "aria-label": t("common:close") }}
			centered
		>
			<Stack gap="md">
				{query.isPending && <Text size="sm">{t("common:loading")}</Text>}
				{view && (
					<>
						<Stack gap={4}>
							<Text size="sm">{t("agentCapabilities.hint")}</Text>
							<Text size="xs" c="dimmed">
								{t("agentCapabilities.readOnlyHint")}
							</Text>
							{!canWrite && <Text size="sm">{t("agentCapabilities.viewerHint")}</Text>}
						</Stack>
						{AGENT_CAPABILITY_KEYS.map((key) => {
							const name = t(`agentCapabilities.${key}`);
							const enabled = view.effective[key];
							const viewOnly = key === "browser" && enabled && view.readOnly;
							return (
								<Stack key={key} gap={6}>
									<Group gap="xs">
										<Text size="sm" fw={500}>
											{name}
										</Text>
										<Badge
											size="sm"
											variant="light"
											color={viewOnly ? "blue" : enabled ? "teal" : "gray"}
										>
											{viewOnly
												? t("agentCapabilities.viewOnly")
												: enabled
													? t("agentCapabilities.enabled")
													: t("agentCapabilities.disabled")}
										</Badge>
										<Checkbox
											ml="auto"
											size="xs"
											label={t("agentCapabilities.lock")}
											aria-label={t("agentCapabilities.lockLabel", { name })}
											checked={patch.locks?.[key] ?? view.locked.includes(key)}
											disabled={!canWrite || save.isPending}
											onChange={(event) =>
												edit({
													...patch,
													locks: { ...patch.locks, [key]: event.currentTarget.checked },
												})
											}
										/>
									</Group>
									<SegmentedControl<AgentCapabilityMode>
										fullWidth
										aria-label={name}
										value={patch.capabilities?.[key] ?? view.capabilities[key]}
										disabled={!canWrite || save.isPending}
										data={[
											{ value: "inherit", label: t("agentCapabilities.inherit") },
											{ value: "allow", label: t("agentCapabilities.allow") },
											{ value: "deny", label: t("agentCapabilities.deny") },
										]}
										onChange={(mode) =>
											edit({ ...patch, capabilities: { ...patch.capabilities, [key]: mode } })
										}
									/>
								</Stack>
							);
						})}
					</>
				)}
				{error && (
					<Alert
						color="red"
						title={
							query.error ? t("agentCapabilities.loadError") : t("agentCapabilities.saveError")
						}
					>
						{describeApiError(error, t).message}
					</Alert>
				)}
				<Group gap="xs">
					<Button
						variant="subtle"
						size="xs"
						leftSection={<IconRefresh size={14} />}
						loading={query.isFetching}
						disabled={save.isPending}
						onClick={() => {
							save.reset();
							void query.refetch();
						}}
					>
						{t("common:refresh")}
					</Button>
					{save.isSuccess && (
						<Text size="sm" role="status" c="teal">
							{t("agentCapabilities.saved")}
						</Text>
					)}
					<Button ml="auto" variant="default" size="xs" onClick={onClose}>
						{dirty && !save.isPending ? t("cancel") : t("common:close")}
					</Button>
					{canWrite && view && (
						<Button
							size="xs"
							disabled={!dirty || query.isFetching}
							loading={save.isPending}
							onClick={() => save.mutate(patch)}
						>
							{t("common:save")}
						</Button>
					)}
				</Group>
			</Stack>
		</Modal>
	);
}
