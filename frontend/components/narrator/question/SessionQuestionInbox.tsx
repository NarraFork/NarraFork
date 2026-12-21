import { loadedHumanAttentionItems, useHumanAttention } from "@frontend/hooks/useHumanAttention";
import { ApiError, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { Alert, Button, Group, NativeSelect, Stack, Text } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { IconChevronRight, IconMessageQuestion } from "@tabler/icons-react";
import { lazy, useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { LazyOverlayShell } from "../../common/LazyOverlayBoundary";
import { formReceiptTarget } from "../../notifications/attention-round";
import { useNotificationDrawerNavigation } from "../../notifications/useNotificationDrawerNavigation";
import { useEditorPanelVisible } from "../narrator-panel-visibility";

const DecisionCard = lazy(() =>
	import("./GlobalQuestionInbox").then((m) => ({ default: m.HumanAttentionDecisionCard })),
);

interface Props {
	narratorId: string;
	mobile: boolean;
}

interface Selection {
	id: string;
	busy?: boolean;
	pendingForm?: HumanAttentionItem;
	answeredElsewhere?: boolean;
}

/** An incoming question never opens a dialog, focuses the composer or changes the send gate. */
export function SessionQuestionInbox(props: Props) {
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	if (!props.narratorId || !auth.userId) return null;
	return (
		<SessionQuestions
			key={JSON.stringify([props.narratorId, auth.userId, auth.generation])}
			{...props}
			userId={auth.userId}
			generation={auth.generation}
		/>
	);
}

function SessionQuestions({
	narratorId,
	mobile,
	userId,
	generation,
}: Props & {
	userId: string;
	generation: number;
}) {
	const { t } = useTranslation("narrator");
	const enabled = useEditorPanelVisible();
	const query = useHumanAttention({ narratorId, userId, generation, enabled });
	const [selection, setSelection] = useState<Selection | null>(null);
	const status = query.error instanceof ApiError ? query.error.status : undefined;
	const denied = status === 401 || status === 403 || status === 404;
	// A stale continuation may reference an item no longer visible. Refresh from page one.
	const rejected = denied || status === 400 || status === 409;
	const items = rejected
		? []
		: loadedHumanAttentionItems(query.data?.pages).filter(
				(item) => item.narratorId === narratorId && item.source === "question" && item.canAct,
			);
	const first = items[0];
	// Never replace a form under the user's fingers when a push reorders or removes rows.
	const current = items.find((item) => item.id === selection?.id);
	const card = current ?? selection?.pendingForm;
	const opened = !!card || !!selection?.answeredElsewhere;
	const close = () => setSelection(null);
	const { onKeyDown } = useNotificationDrawerNavigation(opened, close);
	useEffect(() => {
		if (selection && !opened) setSelection(null);
	}, [selection, opened]);

	const title = t("asyncQuestionState_open");
	const count = `${items.length}${query.hasNextPage ? "+" : ""}`;
	const label = (item: HumanAttentionItem) =>
		item.summary || t("humanAttentionKind.async_question");
	const load = !denied && (query.hasNextPage || query.isError) && (
		<Button
			size="compact-xs"
			variant="light"
			loading={query.isFetching}
			onClick={() => {
				if (rejected || (query.isError && !query.isFetchNextPageError)) void query.refetch();
				else void query.fetchNextPage({ cancelRefetch: false });
			}}
		>
			{query.isError ? t("humanAttentionRetry") : t("humanAttentionLoadMore")}
		</Button>
	);
	if (!first && !opened && !load) return null;
	return (
		<>
			{first ? (
				<Button
					data-session-questions
					aria-haspopup="dialog"
					aria-expanded={opened}
					fullWidth
					size="xs"
					variant="light"
					color={first.blocking ? "yellow" : "indigo"}
					leftSection={<IconMessageQuestion size={16} />}
					rightSection={<IconChevronRight size={14} />}
					styles={{ label: { flex: 1, minWidth: 0, gap: 8 } }}
					onClick={() => setSelection({ id: first.id })}
				>
					<span>
						{title} ({count})
					</span>
					<Text component="span" size="xs" truncate title={label(first)}>
						{label(first)}
					</Text>
				</Button>
			) : load && !opened ? (
				<Group gap="xs" px="xs" wrap="nowrap">
					<Text size="xs" truncate>
						{query.isError ? t("humanAttentionLoadError") : title}
					</Text>
					{load}
				</Group>
			) : null}
			<LazyOverlayShell
				type="drawer"
				opened={opened}
				onClose={close}
				position="right"
				size={mobile ? "100%" : 600}
				title={title}
				label={title}
				closeOnEscape={false}
				onKeyDown={onKeyDown}
			>
				{selection?.answeredElsewhere ? (
					<Alert color="yellow">{t("genUi.request.answeredElsewhere")}</Alert>
				) : (
					card && (
						<Stack gap="sm">
							{current && (items.length > 1 || load) && (
								<Group gap="xs" wrap="nowrap">
									<NativeSelect
										flex={1}
										miw={0}
										aria-label={title}
										value={current.id}
										disabled={selection?.busy}
										data={items.map((item, i) => ({
											value: item.id,
											label: `${i + 1}. ${label(item)}`,
										}))}
										onChange={(event) => setSelection({ id: event.currentTarget.value })}
									/>
									{load}
								</Group>
							)}
							{current?.blocking && (
								<Text size="xs" c="yellow">
									{t("asyncQuestionAwaitedNotice")}
								</Text>
							)}
							<DecisionCard
								key={card.id}
								inSession
								item={card}
								awaitingFormReceipt={!!selection?.pendingForm}
								onDecided={() => setSelection((old) => (old?.id === card.id ? null : old))}
								onAnsweredElsewhere={() => {
									setSelection({ id: card.id, answeredElsewhere: true });
									void query.refetch();
								}}
								onBusyChange={(busy) =>
									setSelection((old) =>
										old?.id !== card.id || old.answeredElsewhere
											? old
											: {
													id: card.id,
													busy,
													pendingForm: busy ? formReceiptTarget(card) : undefined,
												},
									)
								}
							/>
						</Stack>
					)
				)}
			</LazyOverlayShell>
		</>
	);
}
