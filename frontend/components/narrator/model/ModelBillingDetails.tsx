import { Alert, Badge, Button, Divider, Group, Loader, Stack, Text } from "@mantine/core";
import { timeOfUsePriceGroups } from "@shared/model-catalog/card";
import { modelProfile } from "@shared/model-catalog/profile";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { useActualResolvedModelCard } from "../../../hooks/useModelCatalog";
import { api } from "../../../lib/api";
import type { ModelOption } from "../../../lib/constants";
import { formatLocaleNumber } from "../../../lib/intl-format";
import { TimeOfUsePrices } from "../../settings/ModelOverrideEditor";

/** Format a per-1M-token RMB price, trimming trailing zeros (max 6 decimals). */
function fmtPrice(value: number | string | undefined, unit: string): string {
	if (value == null) return "—";
	const n = Number(value);
	if (!Number.isFinite(n)) return "—";
	// Fixed 6-decimal precision preserves tiny per-token prices; trimming the
	// trailing zeros avoids noise like "30.000000" for round prices.
	const fixed = n.toFixed(6).replace(/\.?0+$/, "");
	return `${fixed} ${unit}`;
}

function fmtTokenUnit(unit: number | undefined): string {
	const n = Number(unit ?? 1_000_000);
	if (n === 1_000_000) return "1M";
	return formatLocaleNumber(n);
}

function PriceRow({ label, value }: { label: string; value: string }) {
	return (
		<Group justify="space-between" gap="xs" wrap="nowrap">
			<Text size="sm" c="dimmed">
				{label}
			</Text>
			<Text size="sm" fw={500}>
				{value}
			</Text>
		</Group>
	);
}

/** Fetch the full card and trace only after the user asks for pricing and history. */
export function ModelBillingDetails({
	model,
	onClose,
}: {
	model: ModelOption;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const actual = useActualResolvedModelCard(model.value);
	// 每个模型一个 ModelTrace 舱（隐藏叙述者）；这个查询决定“历史”按钮可不可点。
	const navigate = useNavigate();
	const traceModelValue = model.value;
	const { data: traceTarget } = useQuery({
		queryKey: ["modeltrace-narrator", traceModelValue],
		queryFn: () => api.getModelTraceNarrator(traceModelValue),
		enabled: Boolean(traceModelValue),
		staleTime: 30_000,
	});
	const traceNarratorId = traceTarget?.narratorId ?? null;
	const reference = actual.data ? modelProfile(actual.data).referencePricing : undefined;
	const timeOfUsePrices = actual.data ? timeOfUsePriceGroups(actual.data.metadata) : [];
	const pricing = model?.pricing;
	const referencePrice = (value: string | null | undefined) =>
		value === undefined
			? ts("catalog.unreported")
			: value === null
				? ts("catalog.unknown")
				: value === "0"
					? ts("catalog.free")
					: value;
	// Only the fallback is translated — a unitName the gateway reported is the
	// billing currency and must be shown verbatim.
	const unit = pricing?.unitName ?? t("modelPrice.unitFallback");
	const tokenUnit = pricing?.tokenUnit;
	const isCredit = pricing?.billingMode === "credit";
	const usdRate = Number(model?.usdRate ?? 0);
	const mult = Number(model?.channelMultiplier ?? 1) || 1;

	// Actual discount = effective RMB input price / (official USD input × rate).
	// Circle multiplier = actual discount × rate (assuming 1 balance = 1 USD).
	let discount = "";
	let circleMultiplier = "";
	if (!isCredit) {
		const usd = Number(reference?.input);
		const rmb = Number(pricing?.input ?? 0);
		if (usd > 0 && usdRate > 0) {
			const d = (rmb * mult) / (usd * usdRate);
			if (d > 0) {
				discount = `${d.toFixed(2)}x`;
				circleMultiplier = `${(d * usdRate).toFixed(2)}x`;
			}
		}
	}

	return (
		<Stack gap="sm">
			<Text size="xs" ff="monospace" c="dimmed" style={{ overflowWrap: "anywhere" }}>
				{model.value}
			</Text>
			{traceNarratorId && (
				<Button
					size="xs"
					variant="subtle"
					onClick={() => {
						onClose();
						navigate({
							to: "/narrators/$narratorId",
							params: { narratorId: traceNarratorId },
						});
					}}
				>
					{t("modelTrace.openHistory")}
				</Button>
			)}
			{actual.isFetching && <Loader size="sm" />}
			{actual.error && <Alert color="red">{actual.error.message}</Alert>}
			{actual.data && (
				<>
					{(!timeOfUsePrices.length ||
						reference?.input !== undefined ||
						reference?.output !== undefined) && (
						<Text size="sm">
							{ts("catalog.reference")}: {referencePrice(reference?.input)} /{" "}
							{referencePrice(reference?.output)}
						</Text>
					)}
					<TimeOfUsePrices groups={timeOfUsePrices} />
				</>
			)}
			{pricing && (
				<>
					<Divider label={ts("catalog.actualPricing")} />
					<Stack gap="sm">
						<Group gap="xs">
							{model.channel && (
								<Badge variant="light" color="gray">
									{model.channel}
								</Badge>
							)}
							<Badge variant="light" color={isCredit ? "violet" : "blue"}>
								{isCredit ? t("modelPrice.billingCredit") : t("modelPrice.billingToken")}
							</Badge>
						</Group>
						{isCredit ? (
							<PriceRow
								label={t("modelPrice.creditUnitPrice")}
								value={fmtPrice(pricing.credit, unit)}
							/>
						) : (
							<Stack gap={4}>
								<Text size="xs" c="dimmed">
									{t("modelPrice.unitPriceHeading", {
										unit,
										tokenUnit: fmtTokenUnit(tokenUnit),
									})}
								</Text>
								<PriceRow label={t("modelPrice.input")} value={fmtPrice(pricing.input, unit)} />
								<PriceRow label={t("modelPrice.output")} value={fmtPrice(pricing.output, unit)} />
								{pricing.cacheCreationInput != null && (
									<PriceRow
										label={t("modelPrice.cacheWrite")}
										value={fmtPrice(pricing.cacheCreationInput, unit)}
									/>
								)}
								{pricing.cacheReadInput != null && (
									<PriceRow
										label={t("modelPrice.cacheRead")}
										value={fmtPrice(pricing.cacheReadInput, unit)}
									/>
								)}
								{usdRate > 0 && (
									<PriceRow
										label={t("modelPrice.referenceRate")}
										value={`1 USD = ${usdRate} ${unit}`}
									/>
								)}
								{discount && (
									<PriceRow label={t("modelPrice.effectiveDiscount")} value={discount} />
								)}
								{circleMultiplier && (
									<PriceRow label={t("modelPrice.circleMultiplier")} value={circleMultiplier} />
								)}
							</Stack>
						)}

						<Text size="xs" c="dimmed">
							{t("modelPrice.footnote", { unit })}
						</Text>
					</Stack>
				</>
			)}
		</Stack>
	);
}
