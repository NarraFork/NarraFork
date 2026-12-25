import { Alert, Badge, Group, Text } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { integrationsApi } from "../../lib/api/integrations";

/** What needs a look among plugins and third-party apps, on the page where it can be fixed. */
export function IntegrationAttention({
	kind,
}: {
	kind: "plugin_attention" | "orphaned_resources";
}) {
	const { t } = useTranslation("settings");
	const { data } = useQuery({
		queryKey: ["integrations", "summary"],
		queryFn: ({ signal }) => integrationsApi.getIntegrationSummary(signal),
		staleTime: 15_000,
	});
	const item = data?.attention.find((candidate) => candidate.id === kind);
	if (!item) return null;
	const color = item.severity === "critical" ? "red" : "orange";
	return (
		<Alert color={color} icon={<IconAlertTriangle size={18} />}>
			<Group justify="space-between" wrap="nowrap">
				<Text size="sm">{t(`integrationsAttention_${item.id}`)}</Text>
				<Badge color={color}>{item.count}</Badge>
			</Group>
		</Alert>
	);
}
