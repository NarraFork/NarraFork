import { Badge, Loader, Tooltip } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { useModelDescription } from "../../hooks/useModelCatalog";
import { formatLocaleNumber } from "../../lib/intl-format";

export function formatWindow(value: number): string {
	if (value >= 1_000_000 && value % 1_000 === 0)
		return `${Number((value / 1_000_000).toFixed(3))}M`;
	if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}k`;
	return String(value);
}

const ORIGIN_COLOR: Record<string, string> = {
	connection: "blue",
	model: "indigo",
	upstream: "cyan",
	provider: "grape",
	catalog: "gray",
	default: "yellow",
};

/** Read-only: edits, including window overrides, live in model details. */
export function ContextWindowField({ modelValue }: { modelValue: string }) {
	const { t } = useTranslation("settings");
	const { data, isLoading } = useModelDescription(modelValue);
	const window = data?.effective.contextWindow;
	if (isLoading) return <Loader size={12} />;
	return (
		<Tooltip
			label={
				window
					? `${t("catalog.field.contextWindow")}: ${formatLocaleNumber(window.value)} · ${t(`catalog.origin.${window.origin}`)}`
					: t("catalog.field.contextWindow")
			}
		>
			<Badge size="sm" variant="light" color={window ? ORIGIN_COLOR[window.origin] : "gray"}>
				{window ? formatWindow(window.value) : "—"}
			</Badge>
		</Tooltip>
	);
}
