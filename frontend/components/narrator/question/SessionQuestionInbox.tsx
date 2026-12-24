import { useAttentionAuth } from "@frontend/hooks/useHumanAttention";
import {
	ActionIcon,
	Button,
	Group,
	Loader,
	Menu,
	Modal,
	Popover,
	Text,
	UnstyledButton,
} from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import {
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconChevronUp,
	IconDots,
	IconLayoutSidebarRight,
	IconMapPin,
} from "@tabler/icons-react";
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNotificationDrawerNavigation } from "../../notifications/useNotificationDrawerNavigation";
import { useEditorPanelVisible, useNarratorPanelVisible } from "../narrator-panel-visibility";
import { CanvasRequestButton } from "./CanvasRequestButton";
import { preventRepeatedActivation, useQuestionClickGuard } from "./compact-question-helpers";
import { SessionAttentionContext } from "./session-attention-context";
import {
	decisionKey,
	type SessionAttentionQueue,
	useSessionAttentionQueue,
} from "./session-attention-queue";
import { isSessionKitAttention, SessionKitAttention } from "./SessionKitAttention";
import { SessionQuestionAction } from "./SessionQuestionAction";
import { useSessionAttentionDock } from "./useSessionAttentionDock";
import classes from "./SessionQuestionInbox.module.css";

const FormOutcome = lazy(() =>
	import("../../gen-ui/GenUiRequestCard").then((m) => ({ default: m.GenUiRequestCard })),
);
const QuestionOutcome = lazy(() =>
	import("./AsyncQuestionDetail").then((m) => ({ default: m.QuestionOutcome })),
);
const DecisionCard = lazy(() =>
	import("./GlobalQuestionInbox").then((m) => ({ default: m.HumanAttentionDecisionCard })),
);

type Locate = (messageId: string, toolCallId: string) => void;
interface Props {
	narratorId: string;
	mobile: boolean;
	onLocate?: Locate;
}

/** The bar is a sibling of Git, not a composer form or a permission/send gate. */
export function SessionQuestionInbox(props: Props) {
	const auth = useAttentionAuth();
	if (!props.narratorId || !auth.userId) return null;
	return (
		<SessionBar key={JSON.stringify([props.narratorId, auth.userId, auth.generation])} {...props} />
	);
}

function SessionBar({ narratorId, mobile, onLocate }: Props) {
	const { t } = useTranslation("narrator");
	// Switching browser tab or app only pauses reads: the view, its focus and scroll stay.
	const visible = useNarratorPanelVisible();
	const dock = useSessionAttentionDock(narratorId);
	const queue = useSessionAttentionQueue(narratorId, useEditorPanelVisible());
	const [fullscreen, setFullscreen] = useState(false);
	const close = useCallback(() => setFullscreen(false), []);
	const { onKeyDown } = useNotificationDrawerNavigation(fullscreen, close);
	const open = !mobile && dock.open ? dock.open : () => setFullscreen(true);
	const detached = !mobile && !!dock.open && dock.visible;
	const root = useRef<HTMLDivElement>(null);
	const show =
		!!(
			queue.current ||
			queue.busy ||
			queue.notice ||
			queue.query.isError ||
			queue.query.hasNextPage ||
			queue.incomplete
		) && !queue.denied;
	useLayoutEffect(() => {
		const bar = root.current;
		const host = bar?.closest<HTMLElement>("[data-narrator-panel]");
		if (!bar || !host || typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry && entry.contentRect.height > 0)
				bar.style.setProperty(
					"--attention-height",
					`${Math.floor(entry.contentRect.height * 0.35)}px`,
				);
		});
		observer.observe(host);
		return () => observer.disconnect();
	}, [show, visible]);
	useEffect(() => {
		if (!show || !visible) close();
	}, [show, visible, close]);
	if (!visible || !show) return null;
	return (
		<div data-session-questions ref={root} className={classes.bar}>
			{!fullscreen && (
				<SessionAttentionView
					queue={queue}
					onLocate={onLocate}
					openPanel={open}
					detached={detached}
					fullscreen={!dock.open || mobile}
				/>
			)}
			{fullscreen && (
				<Modal
					opened
					onClose={close}
					fullScreen
					title={t("attentionBar.panelTitle")}
					closeButtonProps={{ "aria-label": t("common:close") }}
					closeOnEscape={false}
					onKeyDown={onKeyDown}
				>
					<SessionAttentionView
						panel
						queue={queue}
						onLocate={
							onLocate &&
							((messageId, toolCallId) => {
								close();
								onLocate(messageId, toolCallId);
							})
						}
					/>
				</Modal>
			)}
		</div>
	);
}

interface ViewProps {
	queue: SessionAttentionQueue;
	panel?: boolean;
	detached?: boolean;
	fullscreen?: boolean;
	onLocate?: Locate;
	openPanel?: () => void;
}

function useItemLabel() {
	const { t } = useTranslation("narrator");
	const { t: nav } = useTranslation("nav");
	return (item: HumanAttentionItem) => {
		if (item.canvasUnavailable) return nav("attention.canvasUnavailable");
		if (isSessionKitAttention(item)) return t("genUi.kit.title");
		return item.summary || t(`humanAttentionKind.${item.kind}`);
	};
}

function QueuePicker({ queue }: Pick<ViewProps, "queue">) {
	const { t } = useTranslation("narrator");
	const { items, index, choose, busy, query, current } = queue;
	const [opened, setOpened] = useState(false);
	const label = useItemLabel();
	const more = query.isError || query.hasNextPage || queue.incomplete;
	if (items.length < 2 && !more) return null;
	const waiting = !current?.blocking && items.some((item) => item.blocking);
	const step = (delta: number) => choose(items[(index + delta + items.length) % items.length]);
	return (
		<Group gap={0} wrap="nowrap" className={classes.picker}>
			<ActionIcon
				size="sm"
				variant="subtle"
				color="gray"
				disabled={busy || items.length < 2}
				aria-label={t("attentionBar.previous")}
				onClick={() => step(-1)}
			>
				<IconChevronLeft size={15} />
			</ActionIcon>
			<Popover
				opened={opened}
				onChange={setOpened}
				position="top-start"
				transitionProps={{ duration: 0 }}
				withArrow
				shadow="md"
				width="min(22rem, 90vw)"
				trapFocus
				returnFocus
			>
				<Popover.Target>
					<UnstyledButton
						className={classes.counter}
						disabled={busy}
						aria-label={t("attentionBar.items")}
						title={waiting ? t("attentionBar.waiting") : t("attentionBar.items")}
						onClick={() => setOpened(!opened)}
					>
						{waiting && (
							<span
								className={classes.indicator}
								role="status"
								aria-label={t("attentionBar.waiting")}
							/>
						)}
						{index + 1}/{items.length}
						{query.hasNextPage || queue.incomplete ? "+" : ""}
					</UnstyledButton>
				</Popover.Target>
				<Popover.Dropdown p="xs" className={classes.list}>
					{items.map((item) => (
						<UnstyledButton
							key={decisionKey(item)}
							data-attention-choice={item.id}
							className={classes.entry}
							aria-current={current === item || undefined}
							disabled={busy}
							onClick={() => {
								choose(item);
								setOpened(false);
							}}
						>
							{item.blocking && (
								<Text component="span" size="xs" c="orange">
									{t("humanAttentionBlocking")} ·{" "}
								</Text>
							)}
							{label(item)}
						</UnstyledButton>
					))}
					{more && (
						<Button
							variant="subtle"
							size="compact-sm"
							loading={query.isFetching}
							onClick={queue.retry}
						>
							{t(
								query.hasNextPage && !query.isError
									? "humanAttentionLoadMore"
									: "humanAttentionRetry",
							)}
						</Button>
					)}
				</Popover.Dropdown>
			</Popover>
			<ActionIcon
				size="sm"
				variant="subtle"
				color="gray"
				aria-label={t("attentionBar.next")}
				disabled={busy || (items.length < 2 && !more)}
				onClick={() => (items.length < 2 ? queue.retry() : step(1))}
			>
				<IconChevronRight size={15} />
			</ActionIcon>
		</Group>
	);
}

/** The full panel and bar use the same protected form. Heavy reviews are opened explicitly. */
function Decision({
	queue,
	panel,
	detached,
	openPanel,
	item,
}: ViewProps & { item: HumanAttentionItem }) {
	const { t } = useTranslation("narrator");
	const { t: nav } = useTranslation("nav");
	const label = useItemLabel()(item);
	const events = { onBusyChange: queue.onBusyChange, onDecided: queue.onDecided };
	if (detached)
		return (
			<SessionQuestionAction label={label} action={t("attentionBar.focus")} onClick={openPanel} />
		);
	if (item.canvasUnavailable)
		return (
			<SessionQuestionAction
				label={label}
				action={nav("notificationRetry")}
				loading={queue.query.isFetching}
				onClick={() => void queue.query.refetch()}
			/>
		);
	if (item.canvas)
		return (
			<CanvasRequestButton
				inSession
				primary
				canvas={item.canvas}
				conversationId={item.narratorId}
				requestId={item.requestId}
				assignmentVersion={item.assignmentVersion}
				label={label}
			/>
		);
	if (isSessionKitAttention(item)) return <SessionKitAttention item={item} {...events} />;
	const question = item.source === "question" || item.kind === "blocking_question";
	if (!panel && !question)
		return (
			<SessionQuestionAction
				label={label}
				action={t(item.kind === "plan_approval" ? "attentionBar.plan" : "attentionBar.review")}
				disabled={queue.busy}
				primary
				onClick={openPanel}
			/>
		);
	return (
		<Suspense fallback={<Text size="sm">{label}</Text>}>
			<DecisionCard
				item={item}
				inSession={question}
				{...events}
				awaitingFormReceipt={queue.awaitingFormReceipt}
				onAnsweredElsewhere={queue.onAnsweredElsewhere}
			/>
		</Suspense>
	);
}

function DecisionRow({
	guardClick,
	...props
}: ViewProps & { item: HumanAttentionItem; guardClick: ReturnType<typeof useQuestionClickGuard> }) {
	const { item, queue, panel, detached, openPanel, onLocate, fullscreen } = props;
	const { t } = useTranslation("narrator");
	const [expanded, setExpanded] = useState(false);
	const [collapsed, setCollapsed] = useState(false);
	const [tall, setTall] = useState(false);
	const body = useRef<HTMLDivElement>(null);
	const label = useItemLabel()(item);
	const { busy, pin, hover, markEditing, onUncertain } = queue;
	const open = useCallback(() => {
		pin();
		openPanel?.();
	}, [pin, openPanel]);
	useLayoutEffect(() => {
		if (panel || collapsed || detached || !body.current || typeof ResizeObserver === "undefined")
			return;
		const observer = new ResizeObserver(([entry]) => {
			if (entry) setTall(entry.contentRect.height > 44);
		});
		observer.observe(body.current);
		return () => observer.disconnect();
	}, [panel, collapsed, detached]);
	const showToggle = !panel && !detached && (tall || collapsed || expanded);
	const { messageId, toolCallId } = item;
	const locate =
		onLocate && messageId && toolCallId && !item.outline?.sessionHidden && !item.canvasUnavailable
			? () => onLocate(messageId, toolCallId)
			: undefined;
	const openLabel = t(fullscreen ? "attentionBar.fullScreen" : "attentionBar.panel");
	const menuItems = (locate || queue.items.length > 1) && (
		<>
			{locate && (
				<Menu.Item leftSection={<IconMapPin size={14} />} onClick={locate}>
					{t("attentionBar.original")}
				</Menu.Item>
			)}
			{queue.items.length > 1 && (
				<Menu.Item
					disabled={busy}
					data-attention-later
					onClick={() => queue.choose(queue.items[(queue.index + 1) % queue.items.length])}
				>
					{t("attentionBar.later")}
				</Menu.Item>
			)}
		</>
	);
	const editorMenu = !panel && !detached && !collapsed && item.toolName === "AskUserQuestion";
	const presentation = {
		surface: panel ? ("panel" as const) : ("bar" as const),
		expanded: !!panel || expanded,
		setExpanded,
		markEditing,
		onUncertain,
		menuItems: editorMenu ? menuItems : null,
	};
	return (
		<SessionAttentionContext.Provider value={presentation}>
			<div
				className={classes.row}
				data-session-question={item.id}
				onPointerEnter={() => hover(true)}
				onPointerLeave={() => hover(false)}
				onFocusCapture={pin}
				onPointerDownCapture={pin}
				onInputCapture={markEditing}
				onKeyDown={(event) => {
					if (["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) event.stopPropagation();
				}}
				onKeyDownCapture={preventRepeatedActivation}
			>
				<div className={classes.controls}>
					<QueuePicker queue={queue} />
					{item.blocking && (
						<Text size="xs" c="orange" className={classes.waiting}>
							{t("humanAttentionBlocking")}
						</Text>
					)}
				</div>
				<div ref={body} className={classes.body} onClickCapture={guardClick}>
					{collapsed && !detached && (
						<UnstyledButton className={classes.restore} onClick={() => setCollapsed(false)}>
							{label}
						</UnstyledButton>
					)}
					{/* Keep the active question's receipt observer alive while the user reads another surface. */}
					<div hidden={collapsed && !detached}>
						<Decision {...props} openPanel={open} />
					</div>
				</div>
				<Group className={classes.tools} gap={0} wrap="nowrap">
					{showToggle && (
						<ActionIcon
							size="sm"
							color="gray"
							variant="subtle"
							disabled={busy}
							aria-label={t(collapsed ? "attentionBar.expand" : "attentionBar.collapse")}
							aria-expanded={!collapsed}
							onClick={() => setCollapsed(!collapsed)}
						>
							{collapsed ? <IconChevronUp size={16} /> : <IconChevronDown size={16} />}
						</ActionIcon>
					)}
					{!panel && !detached && !item.canvas && !item.canvasUnavailable && (
						<ActionIcon
							variant="subtle"
							color="gray"
							disabled={busy}
							size="sm"
							title={openLabel}
							aria-label={openLabel}
							onClick={open}
						>
							<IconLayoutSidebarRight size={16} />
						</ActionIcon>
					)}
					{!editorMenu && menuItems && (
						<Menu position="top-end" shadow="md" withinPortal transitionProps={{ duration: 0 }}>
							<Menu.Target>
								<ActionIcon
									variant="subtle"
									color="gray"
									size="sm"
									aria-label={t("attentionBar.more")}
								>
									<IconDots size={16} />
								</ActionIcon>
							</Menu.Target>
							<Menu.Dropdown>{menuItems}</Menu.Dropdown>
						</Menu>
					)}
				</Group>
			</div>
		</SessionAttentionContext.Provider>
	);
}

export function SessionAttentionView(props: ViewProps) {
	const { t } = useTranslation("narrator");
	const { queue, panel } = props;
	const { query, current, notice, busy, denied, target } = queue;
	const guardClick = useQuestionClickGuard(queue.key);
	if (denied) return panel ? <Text size="sm">{t("humanAttentionGone")}</Text> : null;
	if (notice)
		return (
			<Group gap="xs" role="status">
				{target ? (
					<Suspense fallback={<Loader size="xs" />}>
						{target.type === "form" ? (
							<FormOutcome
								outcomeOnly
								onDecided={queue.onDecided}
								narratorId={target.item.narratorId}
								requestId={target.item.requestId}
								toolCallId={target.item.toolCallId}
								toolUseId={target.item.toolUseId}
								assignmentVersion={target.item.assignmentVersion}
							/>
						) : (
							<QuestionOutcome item={target.item} />
						)}
					</Suspense>
				) : (
					<Text size="sm">{t("attentionBar.changed")}</Text>
				)}
				<Button variant="default" size="compact-sm" onClick={() => queue.choose()}>
					{t("attentionBar.continue")}
				</Button>
			</Group>
		);
	if (!current) {
		if (busy || query.isPending)
			return (
				<Group gap="xs">
					<Loader size="xs" />
					<Text size="sm">{t(busy ? "attentionBar.submitting" : "humanAttentionLoading")}</Text>
				</Group>
			);
		if (query.isError || query.hasNextPage || queue.incomplete)
			return (
				<Group gap="xs">
					{(query.isError || queue.incomplete) && (
						<Text size="sm" role={query.isError ? "alert" : "status"}>
							{t(query.isError ? "humanAttentionLoadError" : "humanAttentionIncomplete")}
						</Text>
					)}
					<Button
						variant="default"
						size="compact-sm"
						loading={query.isFetching}
						onClick={queue.retry}
					>
						{t(
							query.hasNextPage && !query.isError
								? "humanAttentionLoadMore"
								: "humanAttentionRetry",
						)}
					</Button>
				</Group>
			);
		return panel ? (
			<Text size="sm" role="status">
				{t("attentionBar.complete")}
			</Text>
		) : null;
	}
	return <DecisionRow key={queue.rowKey} {...props} item={current} guardClick={guardClick} />;
}
