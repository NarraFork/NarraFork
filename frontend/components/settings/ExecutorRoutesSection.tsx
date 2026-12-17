import { api } from "@frontend/lib/api";
import { Badge, Card, Group, NativeSelect, Stack, Switch, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
	EXECUTOR_ROUTE_CHOICES,
	type ExecutorRouteCapability,
	type ExecutorRouteChoice,
	type ExecutorRouteSettings,
	type ExecutorRouteStatus,
} from "@shared/executor-routes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

const ROUTES_KEY = ["settings", "executor-routes"] as const;

/**
 * Where each kind of local work runs: the local executor or this process
 * (`workspace.localExecutor`, `workspace.executorRoutes`). Admins only. A change takes
 * effect on the next call, with no restart.
 */
export function ExecutorRoutesSection() {
	const { t } = useTranslation("settings");
	const client = useQueryClient();
	const routes = useQuery({
		queryKey: ROUTES_KEY,
		queryFn: ({ signal }) => api.getExecutorRoutes({ signal }),
	});
	const save = useMutation({
		scope: { id: "executor-routes-settings" },
		mutationFn: (workspace: { localExecutor?: boolean; executorRoutes?: ExecutorRouteSettings }) =>
			api.updateSettings({ workspace }),
		onSuccess: (data) => {
			client.setQueryData(["settings"], data);
			return client.invalidateQueries({ queryKey: ROUTES_KEY });
		},
		onError: (error: Error) => notifications.show({ color: "red", message: error.message }),
	});
	const data = routes.data;
	if (!data) return null;

	// The setting is replaced as a whole object, so send every choice that is not auto.
	const choose = (capability: ExecutorRouteCapability, choice: ExecutorRouteChoice) => {
		const next: ExecutorRouteSettings = {};
		for (const route of data.routes) {
			const value = route.capability === capability ? choice : route.choice;
			if (value !== "auto") next[route.capability] = value;
		}
		save.mutate({ executorRoutes: next });
	};

	return (
		<Card withBorder mt="lg" padding="md" data-executor-routes>
			<Stack gap="sm">
				<div>
					<Text fw={500} size="sm">
						{t("executorRoutesTitle")}
					</Text>
					<Text size="xs" c="dimmed">
						{t("executorRoutesDescription")}
					</Text>
				</div>
				<Switch
					label={t("executorRoutesMasterLabel")}
					description={t("executorRoutesMasterHelp")}
					checked={data.localExecutor}
					disabled={save.isPending}
					onChange={(event) => save.mutate({ localExecutor: event.currentTarget.checked })}
					data-executor-routes-master
				/>
				{data.routes.map((route) => (
					<RouteRow
						key={route.capability}
						route={route}
						disabled={save.isPending || !data.localExecutor}
						onChoose={(choice) => choose(route.capability, choice)}
					/>
				))}
			</Stack>
		</Card>
	);
}

function RouteRow({
	route,
	disabled,
	onChoose,
}: {
	route: ExecutorRouteStatus;
	disabled: boolean;
	onChoose: (choice: ExecutorRouteChoice) => void;
}) {
	const { t } = useTranslation("settings");
	// S0 has no executor path yet, and S4 no in-process one: nothing to choose.
	const fixed = route.stage === "S0" || route.stage === "S4";
	const fallbacks = Object.entries(route.fallbacks).filter(([, count]) => count > 0);
	return (
		<Group
			justify="space-between"
			align="flex-start"
			wrap="nowrap"
			data-executor-route={route.capability}
		>
			<div>
				<Group gap={6}>
					<Text size="sm">{t(`executorRouteCapability_${route.capability}`)}</Text>
					<Badge size="xs" variant="light" color="gray">
						{t(`executorRouteStage_${route.stage}`)}
					</Badge>
				</Group>
				{fixed && (
					<Text size="xs" c="dimmed" data-executor-route-fixed>
						{t(`executorRouteFixed_${route.stage}`)}
					</Text>
				)}
				{fallbacks.length > 0 && (
					<Text size="xs" c="orange" data-executor-route-fallbacks>
						{t("executorRouteFallbacks", {
							list: fallbacks
								.map(([reason, count]) =>
									t("executorRouteFallback", {
										reason: t(`executorRouteFallbackReason_${reason}`),
										count,
									}),
								)
								.join(t("executorRouteFallbackSeparator")),
						})}
					</Text>
				)}
			</div>
			<NativeSelect
				aria-label={t(`executorRouteCapability_${route.capability}`)}
				size="xs"
				w={150}
				value={route.choice}
				disabled={disabled || fixed}
				data={EXECUTOR_ROUTE_CHOICES.map((choice) => ({
					value: choice,
					label: t(`executorRouteChoice_${choice}`),
				}))}
				onChange={(event) => onChoose(event.currentTarget.value as ExecutorRouteChoice)}
			/>
		</Group>
	);
}
