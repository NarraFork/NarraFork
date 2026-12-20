/** One human-decision center. List queries carry summaries; expanded rows own their forms. */

import type { ExecutionTargetIdentity } from "@frontend/lib/api/types";
import {
	localizeDangerDetailText,
	localizeDangerText,
	localizeDangerTexts,
} from "@frontend/lib/localize-danger-copy";
import type { AsyncQuestion, PendingPermission } from "@frontend/types/narrator";
import {
	Alert,
	Badge,
	Box,
	Button,
	Divider,
	Drawer,
	Group,
	Paper,
	Stack,
	Text,
} from "@mantine/core";
import type { GenUiRequestReceipt } from "@shared/gen-ui-request";
import type { HumanAttentionItem } from "@shared/human-attention";
import { isOutlinePlanInput, outlinePlanSubmissionOf } from "@shared/outline-plan-submission";
import { parsePlanTree } from "@shared/outline-plan-tree";
import {
	getReflectionSuggestion,
	type ReflectionKind,
	type ReflectionStatus,
	reflectionTitleKeyPrefix,
	reflectionTitleKeySuffix,
} from "@shared/pretext-layout/reflection";
import { worktreeRemovalLabel } from "@shared/pretext-layout/workspace-tool-display";
import { IconClockPause, IconInbox } from "@tabler/icons-react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	createContext,
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { globalQuestionsQueryKey } from "../../../hooks/useAsyncQuestions";
import {
	groupHumanAttentionByScope,
	humanAttentionListKey,
	invalidateHumanAttentionDecision,
	isAttentionGone,
	loadedHumanAttentionItems,
	useHumanAttention,
	useHumanAttentionDetail,
} from "../../../hooks/useHumanAttention";
import { useMobileDrawerHistory } from "../../../hooks/useMobileDrawerHistory";
import { ApiError, api } from "../../../lib/api";
import {
	outlineRouterLink,
	useOutlineRouterHrefNavigate,
	useOutlineRouterNavigate,
} from "../../../lib/outline-router";
import { readSession, removeSession, writeSession } from "../../../lib/session-store";
import { OutlineAttentionDetail } from "../../outline/OutlineQuestions";
import { OutlineNavProvider } from "../../outline/outline-nav";
import { OutlinePlanTree } from "../../outline/plan/OutlinePlanTree";
import { FileReferenceScopeProvider } from "../composer/FileReferenceScope";
import { InlinePermission } from "../permission/InlinePermission";
import { PermEnterHintCtx } from "../tool-call/tool-call-contexts";
import { AskUserQuestionBanner, coerceQuestions } from "./AskUserQuestionBanner";
import { AsyncQuestionSummary } from "./AsyncQuestionDetail";
import { toBannerQuestions } from "./async-question-questions";

/**
 * The markdown renderer the owning session uses, loaded on demand.
 *
 * Lazy because this inbox mounts on the dashboard and in every session header,
 * while a markdown body only appears once a row is expanded. Importing it eagerly
 * would pull react-markdown (plus its remark/rehype chain) into the app shell for
 * users who never open a decision.
 */
const ReviewMarkdownBody = lazy(() =>
	import("../markdown/MarkdownContent").then((m) => ({ default: m.MarkdownContent })),
);
const GenUiRequestCard = lazy(() =>
	import("../../gen-ui/GenUiRequestCard").then((m) => ({ default: m.GenUiRequestCard })),
);

/**
 * File references in a reviewed body render as inert text here.
 *
 * `context: null` (not `undefined`) is what disables path inference: the inbox has
 * no workspace, so a `[path](path)` link has nothing to open. Left unscoped, the
 * relative destination would be treated as an application route and a click would
 * navigate the SPA to a path that does not exist.
 */
const INERT_FILE_REFERENCES = { context: null } as const;

/** A global-inbox row: the question plus enough context to say which session it is. */
export interface GlobalQuestion extends AsyncQuestion {
	narratorTitle: string | null;
}

export { globalQuestionsQueryKey } from "../../../hooks/useAsyncQuestions";

export function useGlobalAsyncQuestions(enabled = true) {
	return useQuery({
		queryKey: globalQuestionsQueryKey,
		queryFn: () => api.getAllAsyncQuestions(),
		enabled,
	});
}

/**
 * Split the inbox into "this session" and "elsewhere".
 *
 * Exported for testing: the grouping is what replaced a whole component, so it is worth
 * pinning that a question is never dropped or double-counted by it.
 */
export function groupQuestionsByScope(
	items: readonly GlobalQuestion[],
	currentNarratorId?: string,
): { current: GlobalQuestion[]; others: GlobalQuestion[] } {
	return groupHumanAttentionByScope(items, currentNarratorId);
}

interface InboxButtonProps {
	currentNarratorId?: string;
	variant?: "row" | "compact";
}

export function HumanAttentionInboxButton({
	currentNarratorId,
	variant = "row",
}: InboxButtonProps) {
	const { t } = useTranslation("narrator");
	const [opened, setOpened] = useState(false);
	const query = useHumanAttention();
	const items = loadedHumanAttentionItems(query.data?.pages);
	const { current, others } = groupHumanAttentionByScope(items, currentNarratorId);
	const blocking = items.filter((item) => item.blocking).length;
	const count = `${items.length}${query.hasNextPage ? "+" : ""}`;
	const scopeLabels = [
		current.length > 0 ? t("inboxBadgeCurrentSession", { count: current.length }) : null,
		others.length > 0 ? t("inboxBadgeOtherSessions", { count: others.length }) : null,
	].filter((label): label is string => label !== null);

	// The archive is navigation, not a notification: pending/history remain reachable
	// after the last open item is answered. Only live attention adds urgent styling.
	const hasAttention = items.length > 0 || query.hasNextPage;
	return (
		<>
			<Button
				size={variant === "compact" ? "compact-xs" : "compact-sm"}
				fullWidth={variant === "row"}
				justify={variant === "row" ? "flex-start" : undefined}
				variant={blocking > 0 ? "light" : "subtle"}
				color={blocking > 0 ? "yellow" : "gray"}
				leftSection={blocking > 0 ? <IconClockPause size={14} /> : <IconInbox size={14} />}
				onClick={() => setOpened(true)}
				aria-label={hasAttention ? t("humanAttentionOpen", { count }) : t("humanAttentionTitle")}
			>
				<Group gap={6} wrap="wrap">
					<Text size="xs">
						{query.isError && !items.length
							? t("humanAttentionLoadError")
							: hasAttention
								? t("humanAttentionBadge", { count })
								: t("humanAttentionTitle")}
					</Text>
					{currentNarratorId && scopeLabels.length > 0 && (
						<Text size="xs">
							{scopeLabels.map((label, index) => (
								<span key={label}>
									{index > 0 ? " · " : null}
									{label}
								</span>
							))}
						</Text>
					)}
					{blocking > 0 && (
						<Text size="xs" fw={600}>
							{t("inboxBadgeAwaitedSuffix", { count: blocking })}
						</Text>
					)}
				</Group>
			</Button>
			<HumanAttentionInboxDrawer
				opened={opened}
				onClose={() => setOpened(false)}
				currentNarratorId={currentNarratorId}
			/>
		</>
	);
}

const noop = () => {};
export const CloseAttentionContext = createContext<() => void>(noop);
const isolatedPermissionKeys = {
	focusIndex: null,
	setFocusIndex: noop,
	setButtonCount: noop,
	setHasFeedback: noop,
	registerActions: noop,
	activePermissionId: null,
};

export function HumanAttentionInboxDrawer({
	opened,
	onClose,
	currentNarratorId,
}: {
	opened: boolean;
	onClose: () => void;
	currentNarratorId?: string;
}) {
	const { t } = useTranslation("narrator");
	const query = useHumanAttention(opened);
	const items = loadedHumanAttentionItems(query.data?.pages);
	useMobileDrawerHistory(opened, onClose);
	return (
		<Drawer
			opened={opened}
			onClose={onClose}
			position="right"
			size="lg"
			onKeyDown={(event) => {
				if (["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) event.stopPropagation();
			}}
			title={
				<Group gap="xs">
					<IconInbox size={18} />
					<Text fw={500}>{t("humanAttentionTitle")}</Text>
					{(items.length > 0 || query.hasNextPage) && (
						<Badge size="sm" variant="light">
							{items.length}
							{query.hasNextPage ? "+" : ""}
						</Badge>
					)}
				</Group>
			}
		>
			{opened && (
				<HumanAttentionInboxContent onClose={onClose} currentNarratorId={currentNarratorId} />
			)}
		</Drawer>
	);
}

export function QuestionLifecycleGroup({
	filter,
	compact = false,
}: {
	filter: "pending" | "history";
	compact?: boolean;
}) {
	const { t } = useTranslation("narrator");
	const [expanded, setExpanded] = useState(!compact && filter === "pending");
	const query = useInfiniteQuery({
		queryKey: [...globalQuestionsQueryKey, filter],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => api.getGlobalQuestionPage(filter, pageParam),
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		enabled: expanded,
	});
	return (
		<Stack gap="sm" data-question-group={filter}>
			<Button
				variant="subtle"
				color={compact ? "gray" : undefined}
				size={compact ? "xs" : undefined}
				justify={compact ? "start" : undefined}
				aria-expanded={expanded}
				onClick={() => setExpanded((value) => !value)}
			>
				{t(filter === "pending" ? "asyncQuestionPendingGroup" : "asyncQuestionHistoryGroup")}
			</Button>
			{expanded && (
				<>
					{query.isLoading && <Text size="xs">{t("humanAttentionLoading")}</Text>}
					{query.isError && (
						<RetryNotice
							message={t("humanAttentionLoadError")}
							retry={() => void query.refetch()}
						/>
					)}
					{query.data?.pages
						.flatMap((page) => page.items ?? [])
						.map((question) => (
							<Paper key={question.id} withBorder p="sm">
								<Text size="xs" c="dimmed">
									{question.narratorTitle || question.narratorId}
								</Text>
								<AsyncQuestionSummary question={question} readOnly={question.canAct === false} />
							</Paper>
						))}
					{query.hasNextPage && (
						<Button loading={query.isFetchingNextPage} onClick={() => void query.fetchNextPage()}>
							{t("humanAttentionLoadMore")}
						</Button>
					)}
				</>
			)}
		</Stack>
	);
}

/** Shared decision surface. Both drawers use the same authority and private forms. */
export function HumanAttentionInboxContent({
	onClose,
	currentNarratorId,
}: {
	onClose: () => void;
	currentNarratorId?: string;
}) {
	const { t } = useTranslation("narrator");
	const client = useQueryClient();
	const query = useHumanAttention();
	const items = loadedHumanAttentionItems(query.data?.pages);
	const { current, others } = groupHumanAttentionByScope(items, currentNarratorId);
	useEffect(() => {
		void client.invalidateQueries({ queryKey: humanAttentionListKey }, { cancelRefetch: false });
	}, [client]);
	return (
		<CloseAttentionContext.Provider value={onClose}>
			<PermEnterHintCtx.Provider value={isolatedPermissionKeys}>
				{/* Stop portal events before they reach the session's composer shortcuts. */}
				<Stack
					gap="lg"
					onKeyDown={(event) => {
						if (["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) event.stopPropagation();
					}}
				>
					<Text size="xs" c="dimmed">
						{t("humanAttentionDesc")}
					</Text>
					<Text size="sm" fw={600} data-question-group="open">
						{t("asyncQuestionOpenGroup")}
					</Text>
					{query.isLoading && <Text size="sm">{t("humanAttentionLoading")}</Text>}
					{query.isError && (
						<RetryNotice
							message={t("humanAttentionLoadError")}
							retry={() => void query.refetch()}
							busy={query.isFetching}
						/>
					)}
					{!query.isLoading && !query.isError && !query.hasNextPage && !items.length && (
						<Text size="sm" c="dimmed">
							{t("humanAttentionEmpty")}
						</Text>
					)}
					{current.length > 0 && (
						<Stack gap="sm" data-attention-scope="current">
							<Text size="xs" fw={600} c="dimmed">
								{t("inboxGroupCurrentSession")}
							</Text>
							{current.map((item) => (
								<HumanAttentionRow key={item.id} item={item} />
							))}
						</Stack>
					)}
					{current.length > 0 && others.length > 0 && <Divider />}
					{others.length > 0 && (
						<Stack gap="sm" data-attention-scope="others">
							{currentNarratorId && (
								<Text size="xs" fw={600} c="dimmed">
									{t("inboxGroupOtherSessions")}
								</Text>
							)}
							{others.map((item) => (
								<HumanAttentionRow key={item.id} item={item} />
							))}
						</Stack>
					)}
					{query.hasNextPage && (
						<Button
							variant="light"
							loading={query.isFetchingNextPage}
							onClick={() => void query.fetchNextPage()}
						>
							{t("humanAttentionLoadMore")}
						</Button>
					)}
					<Divider />
					<QuestionLifecycleGroup filter="pending" />
					<QuestionLifecycleGroup filter="history" />
				</Stack>
			</PermEnterHintCtx.Provider>
		</CloseAttentionContext.Provider>
	);
}

function RetryNotice({
	message,
	retry,
	busy,
}: {
	message: string;
	retry: () => void;
	busy?: boolean;
}) {
	const { t } = useTranslation("narrator");
	return (
		<Alert color="red">
			<Text size="sm">{message}</Text>
			<Button mt="xs" size="xs" variant="light" onClick={retry} loading={busy}>
				{t("humanAttentionRetry")}
			</Button>
		</Alert>
	);
}

export function OwnerLink({ item }: { item: HumanAttentionItem }) {
	const { t } = useTranslation("narrator");
	const navigate = useNavigate();
	const onClose = useContext(CloseAttentionContext);
	if (!item.narratorId || item.outline?.sessionHidden) return null;
	return (
		<Button
			onClick={() => {
				void navigate({ to: "/narrators/$narratorId", params: { narratorId: item.narratorId } });
				onClose();
			}}
			size="compact-xs"
			variant="subtle"
		>
			{t("humanAttentionOpenSession")}
		</Button>
	);
}

/** What an outline row says (its group's title, the change's summary, the digest's count). */
export function outlineRowText(
	t: (key: string, options?: Record<string, unknown>) => string,
	item: HumanAttentionItem,
) {
	const ref = item.outline;
	if (!ref) return item.summary;
	if (ref.what === "digest") {
		// Unread reports (P2 PR 11) and confirmations made on the person's behalf share the row.
		const parts = [
			...(ref.reports
				? [t("outlineAttention.reports", { count: ref.reports, items: ref.reportItems ?? 0 })]
				: []),
			...(ref.count > 0 || !ref.reports
				? [t("outlineAttention.digest", { count: ref.count })]
				: []),
		];
		return parts.join(" · ");
	}
	if (ref.what === "pending")
		return t("outlineAttention.pending", { summary: item.summary, count: ref.count });
	return t("outlineAttention.questions", { title: item.summary, count: ref.count });
}

export type HumanAttentionDecision =
	| "allow"
	| "deny"
	| "answer"
	| "defer"
	| "dismiss"
	| "ignore"
	| GenUiRequestReceipt["status"];

interface DecisionCardProps {
	item: HumanAttentionItem;
	awaitingFormReceipt?: boolean;
	onDecided: (result?: HumanAttentionDecision) => void;
	onBusyChange: (busy: boolean) => void;
}

/** Optional for the same forms used outside the single-card flow. */
export interface AttentionDecisionEvents {
	awaitingFormReceipt?: boolean;
	onDecided: DecisionCardProps["onDecided"];
	onBusyChange: DecisionCardProps["onBusyChange"];
	/** For independent outline endpoints that do not invalidate the inbox themselves. */
	refresh: () => void;
	/** Only the outline plan feedback and pending reason lack their own draft store. */
	readDraft: () => string;
	writeDraft: (value: string) => void;
}

export function HumanAttentionDecisionCard({
	item,
	onDecided,
	onBusyChange,
	awaitingFormReceipt,
}: DecisionCardProps) {
	const client = useQueryClient();
	const draftKey = `attention:${item.id}`;
	const attention: AttentionDecisionEvents = {
		awaitingFormReceipt,
		onBusyChange,
		refresh: () => void invalidateHumanAttentionDecision(client, item),
		onDecided: (result) => {
			removeSession("permission-draft", draftKey);
			onDecided(result);
		},
		readDraft: () => readSession("permission-draft", draftKey) ?? "",
		writeDraft: (value) => {
			if (value) writeSession("permission-draft", draftKey, value);
			else removeSession("permission-draft", draftKey);
		},
	};
	return (
		<PermEnterHintCtx.Provider value={isolatedPermissionKeys}>
			<HumanAttentionReview key={item.id} item={item} attention={attention} />
		</PermEnterHintCtx.Provider>
	);
}

function HumanAttentionRow({ item }: { item: HumanAttentionItem }) {
	const [expanded, setExpanded] = useState(false);
	return (
		<Paper withBorder p="sm" data-attention-id={item.id} data-attention-kind={item.kind}>
			<HumanAttentionReview
				item={item}
				expanded={expanded}
				onToggle={() => setExpanded((value) => !value)}
			/>
		</Paper>
	);
}

function HumanAttentionReview({
	item,
	expanded = true,
	onToggle,
	attention,
}: {
	item: HumanAttentionItem;
	expanded?: boolean;
	onToggle?: () => void;
	attention?: AttentionDecisionEvents;
}) {
	const { t } = useTranslation("narrator");
	const onClose = useContext(CloseAttentionContext);
	const navigateOutline = useOutlineRouterNavigate();
	const navigateHref = useOutlineRouterHrefNavigate();
	const outline = item.source === "outline";
	const narrator = item.narratorTitle || item.narratorId;
	// The expanded question already contains the full heading and every option. Do not
	// echo the tool name, synthetic request id and a truncated copy above the same text.
	const questionCard =
		!!attention && (item.source === "question" || item.kind === "blocking_question");
	const pendingOnly = attention?.awaitingFormReceipt && !item.canAct;
	const source = !outline
		? t("humanAttentionSource", { tool: item.toolName, narrator })
		: item.outline?.sessionHidden
			? t("outlineAttention.fromHidden")
			: item.narratorId && t("outlineAttention.from", { narrator });
	return (
		<Stack
			gap="xs"
			style={{ minWidth: 0, overflowWrap: "anywhere" }}
			onKeyDown={(event) => {
				if (["Enter", "ArrowLeft", "ArrowRight"].includes(event.key)) event.stopPropagation();
			}}
		>
			<Group gap="xs" wrap="wrap">
				{!questionCard && (
					<Badge size="xs" variant="light" color={outline ? "teal" : undefined}>
						{t(`humanAttentionKind.${item.kind}`)}
					</Badge>
				)}
				{!outline && (!attention || item.blocking) && (
					<Badge size="xs" color={item.blocking ? "yellow" : "gray"}>
						{t(item.blocking ? "humanAttentionBlocking" : "humanAttentionLater")}
					</Badge>
				)}
				{!pendingOnly && !item.canAct && (
					<Badge size="xs" color="gray" variant="outline">
						{t("humanAttentionReadOnly")}
					</Badge>
				)}
				{questionCard && !pendingOnly && (
					<Text size="sm" fw={600} truncate style={{ flex: 1, minWidth: 80 }} title={narrator}>
						{narrator}
					</Text>
				)}
				{attention && !pendingOnly && <OwnerLink item={item} />}
			</Group>
			{!questionCard && (
				<>
					<Text size="sm">
						{outline
							? outlineRowText(t, item)
							: item.summary ||
								t(
									item.source === "question"
										? item.blocking
											? "asyncQuestionAwaitedNotice"
											: "asyncQuestionInboxTitle"
										: `humanAttentionKind.${item.kind}`,
								)}
					</Text>
					{source && (
						<Text size="xs" c="dimmed">
							{source}
						</Text>
					)}
				</>
			)}
			{onToggle && (
				<Group justify="space-between">
					<Button
						size="compact-xs"
						variant="light"
						aria-expanded={expanded}
						onClick={onToggle}
						data-testid={outline ? "outline-attention-review" : undefined}
					>
						{t(expanded ? "humanAttentionCollapse" : "humanAttentionReview")}
					</Button>
					<OwnerLink item={item} />
				</Group>
			)}
			{expanded &&
				(outline ? (
					<OutlineNavProvider
						onNavigate={navigateOutline}
						renderLink={outlineRouterLink}
						onNavigateHref={navigateHref}
					>
						<OutlineAttentionDetail item={item} onOpen={onClose} attention={attention} />
					</OutlineNavProvider>
				) : (
					<HumanAttentionForm item={item} attention={attention} />
				))}
		</Stack>
	);
}

/**
 * Decision context for a permission row.
 *
 * Everything here is rendered as LABELLED TEXT, never as a JSON dump. A serialized
 * object is unreadable at exactly the moment a human is being asked to judge it, and
 * it also duplicated content the row already renders properly: an AskUserQuestion's
 * `questions` array appeared verbatim above the real answer form built from it.
 *
 * Consequence of that rule: input keys with no reader here (nested objects/arrays of
 * an unknown tool) are omitted rather than stringified. Scalars are still listed, so
 * the omission is limited to structures the inbox cannot present faithfully; the
 * owning session remains one click away for the complete input.
 */
function PermissionReviewContext({
	permission,
	previewPlan,
	showExecutionTarget,
}: {
	permission: PendingPermission;
	previewPlan: string | null;
	/**
	 * False when the decision form mounted below already draws the frozen target.
	 * `InlinePermission` renders its own target block, and two identical blocks in
	 * one row read as two different routings.
	 */
	showExecutionTarget: boolean;
}) {
	const { t } = useTranslation("narrator");
	const input: unknown = permission.inputJson;
	const record =
		input && typeof input === "object" && !Array.isArray(input)
			? (input as Record<string, unknown>)
			: null;
	const plan =
		permission.toolName === "ExitPlanMode" && typeof record?.plan === "string" ? record.plan : null;
	// An outline session's plan (its submission, or its declared mode) is a task tree.
	const planTree = useMemo(
		() =>
			plan !== null &&
			(outlinePlanSubmissionOf(record ?? undefined) !== null || isOutlinePlanInput(record))
				? parsePlanTree(previewPlan ?? plan)
				: null,
		[plan, previewPlan, record],
	);
	// The question banner below IS this tool's input; listing it again is pure noise.
	const inputOwnedByForm = permission.toolName === "AskUserQuestion";
	// Commands and file content need literal line breaks, not JSON's escaped strings.
	const labels: Record<string, string> = {
		command: "humanAttentionCommand",
		file_path: "humanAttentionPath",
		content: "humanAttentionContent",
		old_string: "humanAttentionOld",
		new_string: "humanAttentionNew",
	};
	// A worktree path is the directory the reviewer would remove, not the execution cwd.
	const removal = permission.toolName === "RemoveWorktree" && typeof record?.path === "string";
	if (removal) labels.path = worktreeRemovalLabel(record);
	const fields = inputOwnedByForm
		? []
		: Object.entries(labels).filter(([key]) => typeof record?.[key] === "string");
	const scalars =
		record && !inputOwnedByForm
			? Object.entries(record).filter(
					([key, value]) =>
						!(key === "plan" && plan !== null) &&
						!(removal && key === "preview" && typeof value === "boolean") &&
						!(key in labels) &&
						(typeof value === "string" || typeof value === "number" || typeof value === "boolean"),
				)
			: [];
	const reflection = reviewReflection(permission.suggestions);
	const targets = showExecutionTarget ? reviewTargets(permission) : [];
	return (
		<Stack gap="xs">
			{plan !== null &&
				(planTree ? (
					// An outline plan reads as its outline (plan readability): the root and two
					// levels, deeper ones folded, as on its card in the session.
					<ReviewBlock label={t("humanAttentionPlan")}>
						<OutlinePlanTree tree={planTree} />
					</ReviewBlock>
				) : (
					<ReviewMarkdown label={t("humanAttentionPlan")} value={previewPlan ?? plan} />
				))}
			{fields.map(([key, label]) => (
				<ReviewText key={key} label={t(label)} value={String(record?.[key])} />
			))}
			{scalars.map(([key, value]) => (
				<ReviewText key={key} label={key} value={String(value)} />
			))}
			{permission.decisionReason && (
				<ReviewText label={t("humanAttentionReason")} value={permission.decisionReason} />
			)}
			{reflection && (
				<ReflectionReviewCard reflection={reflection} decisionReason={permission.decisionReason} />
			)}
			{targets.map((target, index) => (
				<ExecutionTargetCard
					// biome-ignore lint/suspicious/noArrayIndexKey: targets are a stable ordered list
					key={index}
					target={target}
				/>
			))}
		</Stack>
	);
}

/** Reflection gate context, flattened to the fields a human decision actually needs. */
interface ReviewReflection {
	kind: ReflectionKind;
	status: ReflectionStatus;
	reason?: string;
	nextSteps?: string;
	severity?: string;
	summary?: string;
	consequences: string[];
	alternatives: string[];
	details: string[];
	mutations: ReviewTaskMutation[];
}

interface ReviewTaskMutation {
	kind?: string;
	text?: string;
	fromStatus?: string;
	toStatus?: string;
	details?: string;
	createdBy?: string;
}

const asStrings = (value: unknown): string[] =>
	Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
const asString = (value: unknown): string | undefined =>
	typeof value === "string" && value ? value : undefined;

/**
 * Parse the reflection entry plus the two payloads only the raw suggestion carries:
 * `danger` (consequences / safer alternatives) and `mutations` (proposed protected
 * task changes). Both are the substance of the gate, so they get real rows.
 */
function reviewReflection(suggestions: unknown[] | undefined): ReviewReflection | null {
	const parsed = getReflectionSuggestion(suggestions);
	if (!parsed) return null;
	const raw = (suggestions ?? []).find(
		(entry): entry is Record<string, unknown> =>
			!!entry &&
			typeof entry === "object" &&
			(entry as Record<string, unknown>).type === parsed.kind,
	);
	const danger =
		parsed.danger && typeof parsed.danger === "object"
			? (parsed.danger as Record<string, unknown>)
			: null;
	const mutations = Array.isArray(raw?.mutations)
		? raw.mutations.filter(
				(entry): entry is ReviewTaskMutation => !!entry && typeof entry === "object",
			)
		: [];
	return {
		kind: parsed.kind,
		status: parsed.status,
		...(parsed.reason ? { reason: parsed.reason } : {}),
		...(parsed.nextSteps ? { nextSteps: parsed.nextSteps } : {}),
		...(asString(danger?.severity) ? { severity: asString(danger?.severity) } : {}),
		...(asString(danger?.summary) ? { summary: asString(danger?.summary) } : {}),
		consequences: asStrings(danger?.consequences),
		alternatives: asStrings(danger?.saferAlternatives),
		details: asStrings(danger?.details),
		mutations,
	};
}

function ReflectionReviewCard({
	reflection,
	decisionReason,
}: {
	reflection: ReviewReflection;
	decisionReason?: string;
}) {
	const { t } = useTranslation("narrator");
	const title = t(
		`${reflectionTitleKeyPrefix(reflection.kind)}Reflection${reflectionTitleKeySuffix(reflection.status)}`,
	);
	// The server already promotes the reflection reason to `decisionReason`; showing
	// the identical sentence twice reads as two separate findings.
	const rawReason = reflection.reason === decisionReason ? undefined : reflection.reason;
	const summary = reflection.summary ? localizeDangerText(reflection.summary, t) : undefined;
	const reason = rawReason ? localizeDangerText(rawReason, t) : undefined;
	const consequences = localizeDangerTexts(reflection.consequences, t);
	const alternatives = localizeDangerTexts(reflection.alternatives, t);
	const details = reflection.details.map((detail) => localizeDangerDetailText(detail, t));
	return (
		<Paper withBorder p="xs" radius="sm">
			<Stack gap={4}>
				<Group gap="xs" wrap="wrap">
					<Text size="xs" fw={600}>
						{title}
					</Text>
					{reflection.severity && (
						<Badge size="xs" variant="light" color="orange">
							{t(`humanAttentionSeverity_${reflection.severity}`, {
								defaultValue: reflection.severity,
							})}
						</Badge>
					)}
				</Group>
				{summary && <ReviewLine value={summary} />}
				{reason && <ReviewLine value={reason} />}
				{reflection.nextSteps && (
					<ReviewLine value={t("reflectionNextSteps", { nextSteps: reflection.nextSteps })} />
				)}
				<ReviewBullets label={t("humanAttentionDangerConsequences")} items={consequences} />
				<ReviewBullets label={t("humanAttentionDangerAlternatives")} items={alternatives} />
				<ReviewBullets label={t("humanAttentionDangerDetails")} items={details} />
				{reflection.mutations.length > 0 && (
					<Stack gap={2}>
						<Text size="xs" fw={600}>
							{t("humanAttentionTaskChanges")}
						</Text>
						{reflection.mutations.map((mutation, index) => (
							<TaskMutationRow
								// biome-ignore lint/suspicious/noArrayIndexKey: mutations are a stable ordered list
								key={index}
								mutation={mutation}
							/>
						))}
					</Stack>
				)}
			</Stack>
		</Paper>
	);
}

function TaskMutationRow({ mutation }: { mutation: ReviewTaskMutation }) {
	const { t } = useTranslation("narrator");
	const kind = asString(mutation.kind);
	const from = asString(mutation.fromStatus);
	const to = asString(mutation.toStatus);
	const statusLabel = (status: string) =>
		t(`spec.status.${status}`, { defaultValue: t(`humanAttentionTaskStatus_${status}`, status) });
	return (
		<Box>
			<Group gap={6} wrap="wrap">
				{kind && (
					<Badge size="xs" variant="light">
						{t(`humanAttentionTaskMutation_${kind}`, { defaultValue: kind })}
					</Badge>
				)}
				{from && to && (
					<Text size="xs" c="dimmed">
						{t("humanAttentionTaskStatusChange", {
							from: statusLabel(from),
							to: statusLabel(to),
						})}
					</Text>
				)}
				{mutation.createdBy && (
					<Text size="xs" c="dimmed">
						{t("humanAttentionTaskCreatedBy", {
							by: t(`humanAttentionCreatedBy_${mutation.createdBy}`, {
								defaultValue: mutation.createdBy,
							}),
						})}
					</Text>
				)}
			</Group>
			{mutation.text && <ReviewLine value={mutation.text} />}
			{mutation.details && <ReviewLine value={mutation.details} />}
		</Box>
	);
}

/**
 * Frozen execution target(s), rendered like the session's own permission form.
 *
 * Nothing is drawn when no device was captured. The old code stringified the
 * fallback object instead, so a permission with no routing produced a block of
 * four `null`s — noise that read like a malfunction.
 */
function reviewTargets(permission: PendingPermission): ExecutionTargetIdentity[] {
	if (permission.executionTargets?.length) return permission.executionTargets;
	if (permission.executionTarget) return [permission.executionTarget];
	if (!permission.executionDeviceId) return [];
	return [
		{
			deviceId: permission.executionDeviceId,
			cwd: permission.executionCwd ?? "",
			...(permission.resolvedFilePath ? { lexicalPath: permission.resolvedFilePath } : {}),
			...(permission.deviceSelectionSource
				? { selectionSource: permission.deviceSelectionSource }
				: {}),
		},
	];
}

function ExecutionTargetCard({ target }: { target: ExecutionTargetIdentity }) {
	const { t } = useTranslation("narrator");
	return (
		<Paper withBorder p="xs" radius="sm">
			<Group gap="xs" wrap="wrap" mb={target.cwd || target.lexicalPath ? 4 : 0}>
				<Text size="xs" fw={600}>
					{t("executionTarget")}
				</Text>
				<Badge size="xs" variant="light" color={target.deviceId === "local" ? "gray" : "indigo"}>
					{target.deviceId === "local" ? t("executionTargetLocal") : target.deviceId}
				</Badge>
				{target.selectionSource && (
					<Badge size="xs" variant="outline" color="gray">
						{t(`toolCallInspector.executionTarget.${target.selectionSource}`)}
					</Badge>
				)}
				{target.pathFlavor && (
					<Badge size="xs" variant="outline" color="blue">
						{t("executionTargetPathFlavor", { flavor: target.pathFlavor })}
					</Badge>
				)}
				{target.runtimeGeneration != null && (
					<Badge size="xs" variant="outline" color="grape">
						{t("executionTargetRuntimeGeneration", { generation: target.runtimeGeneration })}
					</Badge>
				)}
			</Group>
			{target.cwd && <ReviewLine value={t("executionTargetCwd", { cwd: target.cwd })} />}
			{target.lexicalPath && (
				<ReviewLine value={t("executionTargetLexicalPath", { path: target.lexicalPath })} />
			)}
			{target.canonicalPath && (
				<ReviewLine value={t("executionTargetCanonicalPath", { path: target.canonicalPath })} />
			)}
		</Paper>
	);
}

function ReviewLine({ value }: { value: string }) {
	return (
		<Text size="xs" c="dimmed" style={{ overflowWrap: "anywhere" }}>
			{value}
		</Text>
	);
}

function ReviewBullets({ label, items }: { label: string; items: string[] }) {
	if (items.length === 0) return null;
	return (
		<Stack gap={2}>
			<Text size="xs" fw={600}>
				{label}
			</Text>
			{items.map((item) => (
				<ReviewLine key={item} value={`· ${item}`} />
			))}
		</Stack>
	);
}

/** Shared label + bounded scroll box, so a plan and a command frame identically. */
function ReviewBlock({ label, children }: { label: string; children: ReactNode }) {
	return (
		<Box>
			<Text size="xs" fw={600}>
				{label}
			</Text>
			<Box style={{ maxHeight: 400, overflow: "auto" }}>{children}</Box>
		</Box>
	);
}

/**
 * Preformatted text: literal line breaks, never escaped JSON, never markdown.
 *
 * Commands, paths and file content are the LITERAL bytes about to be run or
 * written. Rendering those as markdown would be a lie about what was requested —
 * `**` in a shell command is a glob, and a `#` line in a config file is a comment,
 * not a heading. Only bodies the model authored as prose get `ReviewMarkdown`.
 */
function ReviewText({ label, value }: { label: string; value: string }) {
	return (
		<ReviewBlock label={label}>
			<Text
				component="pre"
				size="xs"
				style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}
			>
				{value}
			</Text>
		</ReviewBlock>
	);
}

/**
 * A model-authored prose body (currently the ExitPlanMode plan), rendered as the
 * markdown it is.
 *
 * The owning session renders this exact string through `MarkdownContent`, so the
 * inbox showing raw source meant the same plan read as two different documents
 * depending on where you approved it — headings as `#`, emphasis as `**`, and
 * fenced code as indented noise, which is worst for the longest plans that most
 * need a human to read them carefully.
 *
 * Falls back to preformatted text while the chunk loads and if it fails to load:
 * an unreadable plan is better than an empty approval form.
 */
function ReviewMarkdown({ label, value }: { label: string; value: string }) {
	return (
		<ReviewBlock label={label}>
			<Suspense
				fallback={
					<Text
						component="pre"
						size="xs"
						style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", margin: 0 }}
					>
						{value}
					</Text>
				}
			>
				<FileReferenceScopeProvider value={INERT_FILE_REFERENCES}>
					<ReviewMarkdownBody text={value} />
				</FileReferenceScopeProvider>
			</Suspense>
		</ReviewBlock>
	);
}

type DecisionAction = () => Promise<{ ok: boolean }>;

function HumanAttentionForm({
	item: summary,
	attention,
}: {
	item: HumanAttentionItem;
	attention?: AttentionDecisionEvents;
}) {
	const { t } = useTranslation("narrator");
	const client = useQueryClient();
	const query = useHumanAttentionDetail(summary.id);
	const item = query.data?.item ?? summary;
	const permission = query.data?.permission;
	const question = query.data?.question;
	const [previewPlan, setPreviewPlan] = useState<string | null>(null);
	const preview = useCallback((_id: string, plan: string | null) => setPreviewPlan(plan), []);
	const actionLock = useRef(false);
	const askDraft =
		question?.toolCallId ?? (permission?.toolName === "AskUserQuestion" ? item.toolCallId : null);
	// Only InlinePermission clears its draft before confirmation. Questions keep theirs until success.
	const permissionDraft = useRef<string | null>(null);
	const captureDraft = useCallback(() => {
		if (!actionLock.current && !askDraft)
			permissionDraft.current = readSession("permission-draft", item.requestId);
	}, [askDraft, item.requestId]);
	useEffect(captureDraft, [captureDraft]);
	const mutation = useMutation({
		mutationFn: async ({
			action,
		}: {
			action: DecisionAction;
			result: HumanAttentionDecision | null;
		}) => {
			const response = await action();
			if (response?.ok !== true) throw new Error(t("humanAttentionDecisionError"));
		},
		onSuccess: (_, { result }) => {
			// Starting a plan review is not a verdict. Notify before reconciliation removes the row.
			if (!result) return;
			if (askDraft && result !== "defer") removeSession("ask-draft", askDraft);
			attention?.onDecided(result);
		},
		onError: () => {
			// A sibling surface may have saved a newer draft while this request was in flight.
			if (!askDraft && permissionDraft.current && !readSession("permission-draft", item.requestId))
				writeSession("permission-draft", item.requestId, permissionDraft.current);
		},
		onSettled: () =>
			invalidateHumanAttentionDecision(client, item).finally(() => {
				actionLock.current = false;
				attention?.onBusyChange(false);
			}),
	});
	const run = (result: HumanAttentionDecision | null, action: DecisionAction) => {
		if (
			actionLock.current ||
			!summary.canAct ||
			!item.canAct ||
			query.isError ||
			query.data?.tooLarge
		)
			return;
		actionLock.current = true;
		attention?.onBusyChange(true);
		mutation.mutate({ result, action });
	};

	if (query.isLoading) return <Text size="sm">{t("humanAttentionLoading")}</Text>;
	const loadError = query.isError && (
		<RetryNotice
			message={t(isAttentionGone(query.error) ? "humanAttentionGone" : "humanAttentionLoadError")}
			retry={() => void query.refetch()}
			busy={query.isFetching}
		/>
	);
	// GenUI also has regular permission gates. Only its assigned questions use the form endpoint.
	if (item.source === "question" && item.toolName === "GenUI") {
		const visible = query.isSuccess && !query.data.tooLarge && summary.canAct && item.canAct;
		if (visible || attention?.awaitingFormReceipt) {
			// A WS invalidation may beat the POST receipt. Hide the form immediately without
			// unmounting the request listener or counting an unrelated removal as success.
			return (
				<>
					{!visible && <Text size="sm">{t("humanAttentionLoading")}</Text>}
					<Suspense fallback={<Text size="sm">{t("humanAttentionLoading")}</Text>}>
						<GenUiRequestCard
							narratorId={item.narratorId}
							requestId={item.requestId}
							toolCallId={item.toolCallId}
							toolUseId={item.toolUseId}
							pendingOnly={!visible}
							onBusyChange={attention?.onBusyChange}
							onDecided={(status) => {
								attention?.onDecided(status);
								void invalidateHumanAttentionDecision(client, item);
							}}
						/>
					</Suspense>
				</>
			);
		}
		if (query.isError) return loadError;
	}
	// Keep the editor mounted on transient refetch failures, never on a rejected access check.
	if (
		query.isError &&
		(!query.data || (query.error instanceof ApiError && query.error.status < 500))
	)
		return loadError;
	if (query.data?.tooLarge || (!question && !permission))
		return (
			<Alert color="yellow">
				<Text size="sm">
					{t(query.data?.tooLarge ? "humanAttentionTooLarge" : "humanAttentionUnavailable")}
				</Text>
			</Alert>
		);
	const questionContext = question
		? question.context
		: permission?.toolName === "AskUserQuestion" &&
				typeof permission.inputJson?.context === "string"
			? permission.inputJson.context
			: null;
	const readOnly = !summary.canAct || !item.canAct;
	// Where the tool would run only means something for tools that run somewhere:
	// a question and a plan approval route nowhere, which is why InlinePermission
	// suppresses the block for ExitPlanMode too. Otherwise let the mounted form own
	// it, and draw it here only when no form will (read-only rows).
	const showExecutionTarget =
		!!permission &&
		permission.toolName !== "AskUserQuestion" &&
		permission.toolName !== "ExitPlanMode" &&
		(readOnly || !!question);
	return (
		<Stack gap="sm">
			{(!attention || (permission && permission.toolName !== "AskUserQuestion")) && (
				<Text size="xs" c="dimmed">
					{t("humanAttentionOwner", { narrator: item.narratorId, request: item.requestId })}
				</Text>
			)}
			{loadError}
			{questionContext && (
				<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
					{questionContext}
				</Text>
			)}
			{permission?.subagentNarratorId &&
				(!attention || permission.toolName !== "AskUserQuestion") && (
					<Text size="xs" c="dimmed">
						{t("humanAttentionChild", { narrator: permission.subagentNarratorId })}
					</Text>
				)}
			{permission && (
				<PermissionReviewContext
					permission={permission}
					previewPlan={previewPlan}
					showExecutionTarget={showExecutionTarget}
				/>
			)}
			{readOnly && (
				<Text size="sm" c="dimmed">
					{t("humanAttentionReadOnlyNotice")}
				</Text>
			)}
			{mutation.isError && !query.isError && !readOnly && (
				<Text role="alert" c="red" size="sm">
					{t(
						mutation.variables.result === "answer"
							? "humanAttentionSubmitFailed"
							: "humanAttentionDecisionError",
					)}
				</Text>
			)}
			<Box
				component="fieldset"
				key={readOnly ? "read-only" : "edit"}
				// Background WS reconciliation must not disable inputs: browsers blur a focused
				// textarea when its fieldset becomes disabled. A failed read does block submission.
				disabled={mutation.isPending || query.isError}
				style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
				onClickCapture={captureDraft}
				onKeyDownCapture={captureDraft}
				aria-busy={mutation.isPending}
			>
				{question ? (
					<AskUserQuestionBanner
						inbox={attention ? "card" : "row"}
						requestId={item.requestId}
						draftId={question.toolCallId}
						answerKey="id"
						questions={toBannerQuestions(question.questions)}
						readOnly={readOnly}
						busy={mutation.isPending}
						denyLabel={t("asyncQuestionDismiss")}
						onSubmit={(_id, answers) =>
							run("answer", () =>
								api.answerAsyncQuestion(item.narratorId, item.requestId, {
									answers,
									...(question.annotations ? { annotations: question.annotations } : {}),
								}),
							)
						}
						onDeny={() =>
							run("dismiss", () => api.dismissAsyncQuestion(item.narratorId, item.requestId))
						}
						onIgnore={() =>
							run("ignore", () => api.ignoreAsyncQuestion(item.narratorId, item.requestId))
						}
						ignoreLabel={t("asyncQuestionIgnore")}
					/>
				) : permission?.toolName === "AskUserQuestion" ? (
					<AskUserQuestionBanner
						inbox={attention ? "card" : "row"}
						requestId={item.requestId}
						draftId={item.toolCallId}
						questions={coerceQuestions(permission.inputJson?.questions)}
						readOnly={readOnly}
						busy={mutation.isPending}
						reflectionDeadline={permission.reflectionDeadline}
						onSubmit={(_id, answers) =>
							run("answer", () => api.approvePermission(item.requestId, { answers }))
						}
						onDeny={() => run("deny", () => api.denyPermission(item.requestId))}
						onDefer={() => run("defer", () => api.deferPermissionQuestion(item.requestId))}
						// This endpoint returns the generated answers only after submitting them.
						onReflect={() => run("answer", () => api.reflectQuestion(item.requestId))}
					/>
				) : permission && !readOnly ? (
					<InlinePermission
						permission={{ ...permission, id: item.requestId }}
						attention={attention}
						onPlanPreviewChange={preview}
						onPlanReflect={(requestId) => run(null, () => api.reflectPlan(requestId))}
						onDecision={(_id, decision, feedbackText, compactAfter, updatedPlan) =>
							run(decision, () =>
								decision === "allow"
									? api.approvePermission(item.requestId, {
											feedbackText,
											compactAfter,
											updatedPlan,
										})
									: api.denyPermission(item.requestId, { feedbackText }),
							)
						}
					/>
				) : null}
			</Box>
		</Stack>
	);
}

// Temporary compatibility names: these are aliases of the SAME center, not a second inbox.
export const AsyncQuestionInboxButton = HumanAttentionInboxButton;
export const AsyncQuestionInboxDrawer = HumanAttentionInboxDrawer;
