import { Alert, Anchor, List, Stack, Text } from "@mantine/core";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { type AffectedProvider, type ModelRoleSettings, modelRolesUsing } from "./provider-impact";

/** What saving will break, shown inside the confirmation. Counting never blocks it. */
export function ProviderImpactNotice({
	affected,
	agent,
}: {
	affected: AffectedProvider[];
	agent: ModelRoleSettings | undefined;
}) {
	const { t } = useTranslation("settings");
	const prefixes = affected.map((provider) => provider.prefix);
	const usage = useQuery({
		queryKey: ["provider-usage", prefixes],
		queryFn: ({ signal }) => api.getProviderUsage(prefixes, signal),
		retry: false,
		gcTime: 0,
	});
	const sessions = (prefix: string) => {
		if (usage.isError) return t("providerImpactSessionsFailed");
		if (!usage.data) return t("providerImpactSessionsCounting");
		const count = usage.data.sessions[prefix] ?? 0;
		return count > 0 ? t("providerImpactSessions", { count }) : t("providerImpactNoSessions");
	};
	const prefixesOf = (change: AffectedProvider["change"]) =>
		affected.filter((provider) => provider.change === change).map((provider) => provider.prefix);
	const roleNames = (change: AffectedProvider["change"]) =>
		modelRolesUsing(agent, prefixesOf(change))
			.roles.map((key) => t(key))
			.join(" · ");
	const reset = roleNames("removed");
	const broken = roleNames("disabled");
	const { defaultModel } = modelRolesUsing(agent, prefixes);
	return (
		<Stack gap="sm">
			{affected.map(({ prefix, name, change }) => (
				<div key={prefix}>
					<Text size="sm" fw={500}>
						{change === "removed"
							? t("providerImpactRemoved", { name })
							: t("providerImpactDisabled", { name })}
					</Text>
					<Text size="sm" aria-live="polite">
						{sessions(prefix)}
					</Text>
				</div>
			))}
			{(reset || broken) && (
				<List size="sm">
					{reset && <List.Item>{t("providerImpactRolesReset", { roles: reset })}</List.Item>}
					{broken && <List.Item>{t("providerImpactRolesBroken", { roles: broken })}</List.Item>}
				</List>
			)}
			{defaultModel && (
				<Alert color="yellow" variant="light">
					<Text size="sm">{t("providerImpactDefaultModel", { model: defaultModel })}</Text>
					{/* A new tab keeps this page's unsaved changes. */}
					<Anchor size="sm" href="/settings/models" target="_blank" rel="noreferrer">
						{t("providerImpactChooseDefault")}
					</Anchor>
				</Alert>
			)}
		</Stack>
	);
}
