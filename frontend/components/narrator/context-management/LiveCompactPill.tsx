/**
 * Live Compact status pill for the composer status bar.
 *
 * Sits beside the context ring: a small icon + label showing whether 边做边压 is on for
 * this session and how many groups it has folded. Its menu holds the per-session switch
 * (on / off / follow the global switch), the counters and the last Penro decision. The
 * pill is only shown while the feature is relevant (global switch on, or a per-session
 * override turned it on).
 */
import { formatCompactNumber } from "@frontend/lib/compact-number";
import {
	getLiveCompactStats,
	setLiveCompactOverride,
	type LiveCompactStats,
} from "@frontend/lib/api/live-compact";
import { Box, Group, Menu, Switch, Text, UnstyledButton } from "@mantine/core";
import { IconFold } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

function savedLabel(tokens: number): string {
	return tokens >= 1000 ? formatCompactNumber(tokens).compact : String(tokens);
}

export function LiveCompactPill({ narratorId }: { narratorId: string }) {
	const { t } = useTranslation("narrator");
	const qc = useQueryClient();
	const [opened, setOpened] = useState(false);
	const queryKey = ["liveCompact", narratorId];
	const query = useQuery({
		queryKey,
		queryFn: ({ signal }) => getLiveCompactStats(narratorId, signal),
		enabled: !!narratorId,
		staleTime: 4000,
		refetchInterval: opened ? 4000 : 20_000,
		retry: false,
	});
	const stats = query.data;
	const mutation = useMutation({
		mutationFn: (overrideEnabled: boolean | null) =>
			setLiveCompactOverride(narratorId, overrideEnabled),
		onSuccess: (next: LiveCompactStats) => {
			qc.setQueryData(queryKey, next);
		},
	});

	if (!stats || (!stats.globalEnabled && stats.overrideEnabled !== true)) return null;

	const pendingOffer = (stats.lastDecision?.authorizedCount ?? 0) > 0;
	const dotColor = !stats.enabled
		? "var(--mantine-color-gray-5)"
		: pendingOffer || stats.lastDecision?.urgent
			? "var(--mantine-color-orange-6)"
			: "var(--mantine-color-teal-6)";

	return (
		<Menu
			position="top-start"
			width={280}
			opened={opened}
			onChange={setOpened}
			middlewares={{ size: { padding: 8 } }}
		>
			<Menu.Target>
				<UnstyledButton
					type="button"
					aria-label={t("liveCompactPillAria", {
						state: stats.enabled ? t("liveCompactOn") : t("liveCompactOff"),
						folds: stats.folds,
					})}
					style={{
						display: "inline-flex",
						alignItems: "center",
						flexShrink: 0,
						whiteSpace: "nowrap",
					}}
				>
					<Group gap={4} wrap="nowrap" align="center">
						<IconFold size={14} style={{ color: dotColor }} aria-hidden />
						<Text component="span" size="xs" c="dimmed">
							{t("liveCompactPill")}
						</Text>
						{stats.folds > 0 && (
							<Text component="span" size="xs" c="dimmed" style={{ fontVariantNumeric: "tabular-nums" }}>
								· {stats.folds}
							</Text>
						)}
						<Box
							w={6}
							h={6}
							aria-hidden
							style={{ borderRadius: "50%", backgroundColor: dotColor, flexShrink: 0 }}
						/>
					</Group>
				</UnstyledButton>
			</Menu.Target>
			<Menu.Dropdown data-testid="live-compact-menu">
				<Menu.Label>{t("liveCompactPill")}</Menu.Label>
				<Box px="sm" py={6} onClick={(event) => event.stopPropagation()}>
					<Group justify="space-between" align="center" wrap="nowrap" gap="sm">
						<Text size="xs" fw={600}>
							{t("liveCompactThisSession")}
						</Text>
						<Switch
							size="xs"
							checked={stats.enabled}
							disabled={mutation.isPending}
							aria-label={t("liveCompactThisSession")}
							onChange={(event) => {
								const checked = event.currentTarget.checked;
								// Same default as the global switch → drop the override again.
								mutation.mutate(checked === stats.globalEnabled ? null : checked);
							}}
						/>
					</Group>
					<Text size="xs" c="dimmed" mt={4}>
						{stats.overrideEnabled === null
							? t("liveCompactInherit", { global: stats.globalEnabled ? t("liveCompactOn") : t("liveCompactOff") })
							: stats.globalEnabled
								? t("liveCompactGlobalOn")
								: t("liveCompactGlobalOff")}
					</Text>
					{stats.overrideEnabled !== null && (
						<Menu.Item
							mt={4}
							px={0}
							disabled={mutation.isPending}
							onClick={() => mutation.mutate(null)}
						>
							<Text size="xs" c="dimmed">
								{t("liveCompactFollowGlobal")}
							</Text>
						</Menu.Item>
					)}
				</Box>
				<Menu.Divider />
				<Menu.Label>
					{t("liveCompactPreset")}: {stats.preset}
				</Menu.Label>
				<Menu.Label>
					{t("liveCompactCounters", {
						l1: stats.counters.l1Folds,
						l2: stats.counters.l2Folds,
						l3: stats.counters.l3Folds,
					})}
				</Menu.Label>
				<Menu.Label>
					{t("liveCompactSaved", { tokens: savedLabel(stats.counters.savedTokens) })} ·{" "}
					{t("liveCompactReads", { count: stats.counters.reads })}
				</Menu.Label>
				{stats.tau != null && (
					<Menu.Label>
						{t("liveCompactTau")}: {stats.tau.toFixed(1)}
					</Menu.Label>
				)}
				{stats.lastDecision && (
					<Menu.Label>
						{t("liveCompactLastDecision")}: {stats.lastDecision.mode}
						{stats.lastDecision.urgent ? " · urgent" : ""}
					</Menu.Label>
				)}
			</Menu.Dropdown>
		</Menu>
	);
}
