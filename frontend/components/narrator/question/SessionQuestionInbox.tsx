import {
	loadedHumanAttentionItems,
	useAttentionAuth,
	useHumanAttention,
} from "@frontend/hooks/useHumanAttention";
import { ApiError } from "@frontend/lib/api/client";
import {
	Alert,
	Badge,
	Button,
	Group,
	NativeSelect,
	ScrollArea,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import { lazy, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { LazyOverlayShell } from "../../common/LazyOverlayBoundary";
import { formReceiptTarget } from "../../notifications/attention-round";
import { useNotificationDrawerNavigation } from "../../notifications/useNotificationDrawerNavigation";
import { useEditorPanelVisible } from "../narrator-panel-visibility";
import { CanvasRequestButton } from "./CanvasRequestButton";
import classes from "./SessionQuestionInbox.module.css";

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
	const auth = useAttentionAuth();
	if (!props.narratorId || !auth.userId) return null;
	return (
		<SessionQuestions
			key={JSON.stringify([props.narratorId, auth.userId, auth.generation])}
			{...props}
		/>
	);
}

function SessionQuestions({ narratorId, mobile }: Props) {
	const { t } = useTranslation("narrator");
	const { t: nav } = useTranslation("nav");
	const [hidden, setHidden] = useState<Set<string> | null>(null);
	const enabled = useEditorPanelVisible();
	const query = useHumanAttention({ narratorId, enabled });
	const [selection, setSelection] = useState<Selection | null>(null);
	const status = query.error instanceof ApiError ? query.error.status : undefined;
	const denied = status === 401 || status === 403 || status === 404;
	// A stale continuation may reference an item no longer visible. Refresh from page one.
	const rejected = denied || status === 400 || status === 409;
	const items = rejected
		? []
		: loadedHumanAttentionItems(query.data?.pages).filter(
				(item) =>
					item.narratorId === narratorId &&
					item.source === "question" &&
					(item.canAct || item.canvasUnavailable),
			);
	const first = items[0];
	// A new question should be visible even if the previous batch was collapsed.
	const expanded = !hidden || items.some((item) => !hidden.has(item.id));
	// Never replace a form under the user's fingers when a push reorders or removes rows.
	const forms = items.filter((item) => !item.canvas && !item.canvasUnavailable);
	const current = forms.find((item) => item.id === selection?.id);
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
		item.canvasUnavailable
			? nav("attention.canvasUnavailable")
			: item.summary || t("humanAttentionKind.async_question");
	const load = !denied && (query.hasNextPage || query.isError) && (
		<Button
			size="compact-xs"
			variant="default"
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
	const action = (item: HumanAttentionItem) =>
		item.canvasUnavailable ? (
			<Button
				key={item.id}
				size="xs"
				variant="default"
				loading={query.isFetching}
				onClick={() => void query.refetch()}
			>
				{nav("notificationRetry")}
			</Button>
		) : item.canvas ? (
			<CanvasRequestButton
				key={item.id}
				canvas={item.canvas}
				conversationId={item.narratorId}
				requestId={item.requestId}
				assignmentVersion={item.assignmentVersion}
				label={label(item)}
				primary={first === item}
			/>
		) : (
			<Button
				key={item.id}
				size="xs"
				variant={first === item ? undefined : "default"}
				aria-haspopup="dialog"
				aria-label={`${nav("attention.answer")} · ${label(item)}`}
				onClick={() => setSelection({ id: item.id })}
			>
				{nav("attention.answer")}
			</Button>
		);
	return (
		<>
			{first ? (
				<Stack
					gap="xs"
					px="xs"
					data-session-questions
					onKeyDown={(event) => {
						if (event.key === "Enter") event.stopPropagation();
					}}
				>
					<Group gap="xs" wrap="nowrap" data-session-question={first.id}>
						<UnstyledButton
							className={classes.toggle}
							aria-expanded={expanded}
							aria-label={`${nav(expanded ? "attention.collapseQuestions" : "attention.expandQuestions")}: ${label(first)}${items.length > 1 ? ` · ${count}` : ""}`}
							onClick={() => setHidden(expanded ? new Set(items.map((item) => item.id)) : null)}
						>
							<Group gap="xs" wrap="nowrap">
								{expanded ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
								<Text component="span" size="sm" fw="inherit" truncate title={label(first)}>
									{label(first)}
								</Text>
								{items.length > 1 && (
									<Badge className={classes.count} size="sm" variant="default">
										{count}
									</Badge>
								)}
							</Group>
						</UnstyledButton>
						{expanded && action(first)}
					</Group>
					{expanded && (items.length > 1 || (load && !opened)) && (
						<ScrollArea.Autosize
							mah="min(18dvh, 9rem)"
							type="auto"
							scrollbars="y"
							offsetScrollbars="present"
						>
							<Stack className={classes.more} gap="xs">
								{items.slice(1).map((item) => (
									<Group key={item.id} gap="xs" wrap="nowrap" data-session-question={item.id}>
										<Text size="sm" className={classes.summary} truncate title={label(item)}>
											{label(item)}
										</Text>
										{action(item)}
									</Group>
								))}
								{load && !opened && <Group justify="flex-end">{load}</Group>}
							</Stack>
						</ScrollArea.Autosize>
					)}
				</Stack>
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
				title={
					<Text component="span" fw="var(--mantine-font-weight-bold)">
						{title}
					</Text>
				}
				label={title}
				closeButtonProps={{ "aria-label": t("common:close") }}
				closeOnEscape={false}
				onKeyDown={onKeyDown}
			>
				{selection?.answeredElsewhere ? (
					<Alert color="yellow">{t("genUi.request.answeredElsewhere")}</Alert>
				) : (
					card && (
						<Stack gap="sm">
							{current && (forms.length > 1 || load) && (
								<Group gap="xs" wrap="nowrap">
									<NativeSelect
										flex={1}
										miw={0}
										aria-label={title}
										value={current.id}
										disabled={selection?.busy}
										data={forms.map((item, i) => ({
											value: item.id,
											label: `${i + 1}. ${label(item)}`,
										}))}
										onChange={(event) => setSelection({ id: event.currentTarget.value })}
									/>
									{load}
								</Group>
							)}
							{current?.blocking && <Text size="xs">{t("asyncQuestionAwaitedNotice")}</Text>}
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
