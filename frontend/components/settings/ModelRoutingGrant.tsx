import { Button, Group, Loader, Modal, Stack, Switch, Text } from "@mantine/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiError, getAuthSnapshot, subscribeAuth } from "../../lib/api/client";
import { modelRoutingApi } from "../../lib/api/model-routing";

/** Only mounted on the settings page for a verified admin. This is a personal grant,
 * never part of either the shared routing rule or the pending instance settings. */
export function ModelRoutingGrant({ generation, userId }: { generation: number; userId: string }) {
	const { t } = useTranslation("settings");
	const qc = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const pending = useRef<AbortController | null>(null);
	const key = ["model-routing-grant", generation, userId];
	const current = () => {
		const auth = getAuthSnapshot();
		return auth.generation === generation && auth.userId === userId;
	};
	const read = useQuery({
		queryKey: key,
		queryFn: async ({ signal }) => {
			if (!current()) throw new DOMException("Session changed", "AbortError");
			const grant = await modelRoutingApi.getGrant(signal);
			if (!current()) throw new DOMException("Session changed", "AbortError");
			return grant;
		},
		gcTime: 0,
		retry: false,
	});
	useEffect(() => () => pending.current?.abort(), []);
	const write = useMutation({
		retry: false,
		networkMode: "always",
		mutationFn: async (enabled: boolean) => {
			if (!current()) throw new DOMException("Session changed", "AbortError");
			const controller = new AbortController();
			pending.current = controller;
			const off = subscribeAuth(() => {
				if (!current()) controller.abort();
			});
			try {
				const result = await modelRoutingApi.setGrant(
					{ enabled, expected: !enabled },
					controller.signal,
				);
				controller.signal.throwIfAborted();
				return result;
			} finally {
				off();
				pending.current = null;
			}
		},
	});
	const enabled = read.data?.enabled;
	const busy = read.isFetching || write.isPending;
	const apply = (next: boolean) => {
		setConfirming(false);
		if (busy || enabled === undefined || enabled === next || !current()) return;
		write.mutate(next, {
			onSuccess: (result) => {
				if (!current()) return;
				void qc.cancelQueries({ queryKey: key, exact: true });
				qc.setQueryData(key, result);
			},
			onError: () => {
				// A concurrent update or lost response must not be retried as a new approval.
				if (current()) void read.refetch();
			},
		});
	};
	if (read.error) {
		return (
			<Group gap={6}>
				<Text size="xs" c="red" role="alert">
					{t("routing.grant.loadError", { error: read.error.message })}
				</Text>
				<Button
					size="compact-xs"
					variant="subtle"
					loading={read.isFetching}
					onClick={() => void read.refetch()}
				>
					{t("common:retry")}
				</Button>
			</Group>
		);
	}
	if (enabled === undefined) return <Loader size="xs" aria-label={t("common:loading")} />;
	return (
		<Stack gap={3}>
			<Switch
				size="xs"
				label={t("routing.grant.label")}
				description={t("routing.grant.hint")}
				aria-label={t("routing.grant.label")}
				checked={enabled}
				disabled={busy}
				onChange={() => {
					if (enabled) apply(false);
					else setConfirming(true);
				}}
			/>
			{write.error && (
				<Text size="xs" c="red" role="alert">
					{write.error instanceof ApiError && write.error.status === 409
						? t("routing.grant.conflict")
						: t("routing.grant.saveError", { error: write.error.message })}
				</Text>
			)}
			{confirming && !enabled && (
				<Modal
					opened
					centered
					size="sm"
					title={t("routing.grant.title")}
					onClose={() => setConfirming(false)}
				>
					<Stack gap="xs">
						<Text size="sm">{t("routing.grant.scope")}</Text>
						<Text size="sm">{t("routing.grant.exclude")}</Text>
						<Text size="sm">{t("routing.grant.impact")}</Text>
						<Group gap="xs" justify="flex-end">
							<Button
								size="xs"
								variant="default"
								data-autofocus
								onClick={() => setConfirming(false)}
							>
								{t("common:cancel")}
							</Button>
							<Button size="xs" disabled={busy} onClick={() => apply(true)}>
								{t("routing.grant.enable")}
							</Button>
						</Group>
					</Stack>
				</Modal>
			)}
		</Stack>
	);
}
