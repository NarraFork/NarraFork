/** Notification center: a single decision card and the paginated question history. */

import type { ExecutionTargetIdentity } from "@frontend/lib/api/types";
import {
	localizeDangerDetailText,
	localizeDangerText,
	localizeDangerTexts,
} from "@frontend/lib/localize-danger-copy";
import type { PendingPermission } from "@frontend/types/narrator";
import {
	Alert,
	Badge,
	Box,
	Button,
	Group,
	Paper,
	Stack,
	Text,
	UnstyledButton,
} from "@mantine/core";
import type { GenUiRequestReceipt } from "@shared/gen-ui-request";
import { isCanvasToolName } from "@shared/gen-ui-tool-policy";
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
import { IconChevronDown, IconChevronRight } from "@tabler/icons-react";
import {
	useInfiniteQuery,
	useIsFetching,
	useIsMutating,
	useQueryClient,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	createContext,
	lazy,
	type ReactNode,
	Suspense,
	useContext,
	useMemo,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import { globalQuestionsQueryKey } from "../../../hooks/useAsyncQuestions";
import {
	humanAttentionQueryKey,
	invalidateHumanAttentionDecision,
	isAttentionGone,
	useAttentionAuth,
	useHumanAttentionDetail,
} from "../../../hooks/useHumanAttention";
import { api, ApiError } from "../../../lib/api";
import {
	outlineRouterLink,
	useOutlineRouterHrefNavigate,
	useOutlineRouterNavigate,
} from "../../../lib/outline-router";
import { OutlineNavProvider } from "../../outline/outline-nav";
import { OutlineAttentionDetail } from "../../outline/OutlineQuestions";
import { OutlinePlanTree } from "../../outline/plan/OutlinePlanTree";
import { FileReferenceScopeProvider } from "../composer/FileReferenceScope";
import { nextHighlightRequestId } from "../panels/panel-kind";
import { InlinePermission } from "../permission/InlinePermission";
import { usePermissionDraft } from "../permission/permission-draft";
import { PermEnterHintCtx } from "../tool-call/tool-call-contexts";
import { AskUserQuestionBanner, coerceQuestions } from "./AskUserQuestionBanner";
import { toBannerQuestions } from "./async-question-questions";
import { AsyncQuestionSummary } from "./AsyncQuestionDetail";
import { CanvasRequestButton } from "./CanvasRequestButton";
import { isCompactQuestion } from "./CompactQuestionEditor";
import { matchesQuestion, type QuestionAttempt, type QuestionResult } from "./question-receipt";
import { useSessionAttentionPresentation } from "./session-attention-context";

/** Keep Markdown and its plugins out of the bundle until a decision needs them. */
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

export function QuestionLifecycleGroup({ filter }: { filter: "pending" | "history" }) {
	const { t } = useTranslation("narrator");
	const [expanded, setExpanded] = useState(false);
	const auth = useAttentionAuth();
	const query = useInfiniteQuery({
		queryKey: [...globalQuestionsQueryKey, filter, auth.userId, auth.generation],
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => api.getGlobalQuestionPage(filter, pageParam),
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		enabled: expanded && !!auth.userId,
	});
	return (
		<Stack gap="xs" data-question-group={filter}>
			<UnstyledButton aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
				<Group gap="xs" py="xs" wrap="nowrap">
					{expanded ? <IconChevronDown size={16} /> : <IconChevronRight size={16} />}
					<Text size="sm">
						{t(filter === "pending" ? "asyncQuestionPendingGroup" : "asyncQuestionHistoryGroup")}
					</Text>
				</Group>
			</UnstyledButton>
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
								<Text size="xs">{question.narratorTitle || question.narratorId}</Text>
								<AsyncQuestionSummary question={question} readOnly={question.canAct === false} />
							</Paper>
						))}
					{query.hasNextPage && (
						<Button
							variant="default"
							loading={query.isFetchingNextPage}
							onClick={() => void query.fetchNextPage()}
						>
							{t("humanAttentionLoadMore")}
						</Button>
					)}
				</>
			)}
		</Stack>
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
			<Button mt="xs" size="xs" variant="default" onClick={retry} loading={busy}>
				{t("humanAttentionRetry")}
			</Button>
		</Alert>
	);
}

export function useOpenTaskSession() {
	const navigate = useNavigate();
	const onClose = useContext(CloseAttentionContext);
	return (item: HumanAttentionItem) => {
		if (!item.narratorId || item.outline?.sessionHidden) return;
		void navigate({
			to: "/narrators/$narratorId",
			params: { narratorId: item.narratorId },
			...(item.messageId && {
				hash: `msg-${item.messageId}`,
				state: { taskJumpId: nextHighlightRequestId() },
			}),
		});
		onClose();
	};
}

export function OwnerLink({ item }: { item: HumanAttentionItem }) {
	const { t } = useTranslation("narrator");
	const openSession = useOpenTaskSession();
	if (!item.narratorId || item.outline?.sessionHidden) return null;
	return (
		<Button onClick={() => openSession(item)} size="compact-xs" variant="default">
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
	"allow" | "deny" | "answer" | "defer" | "dismiss" | "ignore" | GenUiRequestReceipt["status"];

interface DecisionCardProps {
	item: HumanAttentionItem;
	/** The session bar and its Dockview panel already identify the owner of the question. */
	inSession?: boolean;
	awaitingFormReceipt?: boolean;
	onDecided: (result?: HumanAttentionDecision) => void;
	onAnsweredElsewhere?: () => void;
	onBusyChange: (busy: boolean) => void;
}

/** Optional for the same forms used outside the single-card flow. */
export interface AttentionDecisionEvents extends Omit<DecisionCardProps, "item" | "inSession"> {
	/** For independent outline endpoints that do not invalidate the inbox themselves. */
	refresh: () => Promise<unknown> | void;
	draft: ReturnType<typeof usePermissionDraft>;
	/** Outline plan feedback and pending reasons only need the text field. */
	readDraft: () => string;
	writeDraft: (value: string) => void;
}

export function HumanAttentionDecisionCard({
	item,
	inSession,
	onDecided,
	onAnsweredElsewhere,
	onBusyChange,
	awaitingFormReceipt,
}: DecisionCardProps) {
	const client = useQueryClient();
	const draft = usePermissionDraft(item);
	const attention: AttentionDecisionEvents = {
		awaitingFormReceipt,
		onAnsweredElsewhere,
		onBusyChange: (busy) => {
			if (busy) draft.begin();
			onBusyChange(busy);
		},
		refresh: () => invalidateHumanAttentionDecision(client, item),
		onDecided: (result) => {
			draft.clearSubmitted();
			onDecided(result);
		},
		draft,
		readDraft: () => draft.read().feedback,
		writeDraft: (feedback) => draft.write({ feedback }),
	};
	const key = item.source === "question" || item.kind === "blocking_question" ? item.id : draft.key;
	return (
		<PermEnterHintCtx.Provider value={isolatedPermissionKeys}>
			{inSession ? (
				<HumanAttentionForm key={key} item={item} attention={attention} />
			) : (
				<HumanAttentionReview key={key} item={item} attention={attention} />
			)}
		</PermEnterHintCtx.Provider>
	);
}

function CanvasDecision({ item }: { item: HumanAttentionItem }) {
	const { t } = useTranslation("nav");
	const onClose = useContext(CloseAttentionContext);
	const client = useQueryClient();
	const fetching = useIsFetching({ queryKey: humanAttentionQueryKey });
	if (item.canvasUnavailable || !item.canvas)
		return (
			<Stack gap="xs" align="flex-start">
				<Text size="sm" role="status">
					{t("attention.canvasUnavailableHint")}
				</Text>
				<Button
					size="xs"
					variant="default"
					loading={fetching > 0}
					onClick={() => void client.invalidateQueries({ queryKey: humanAttentionQueryKey })}
				>
					{t("notificationRetry")}
				</Button>
			</Stack>
		);
	return (
		<Stack gap="xs" align="flex-start">
			<Text size="sm">{item.summary}</Text>
			{item.canAct && item.narratorId && !item.outline?.sessionHidden && (
				<CanvasRequestButton
					canvas={item.canvas}
					conversationId={item.narratorId}
					requestId={item.requestId}
					assignmentVersion={item.assignmentVersion}
					label={item.summary || item.narratorTitle || item.narratorId}
					onOpen={onClose}
					primary
				/>
			)}
		</Stack>
	);
}

function HumanAttentionReview({
	item,
	attention,
}: {
	item: HumanAttentionItem;
	attention: AttentionDecisionEvents;
}) {
	const { t } = useTranslation("narrator");
	const onClose = useContext(CloseAttentionContext);
	const navigateOutline = useOutlineRouterNavigate();
	const navigateHref = useOutlineRouterHrefNavigate();
	const outline = item.source === "outline";
	const narrator = item.narratorTitle || item.narratorId;
	// The question itself already contains its full heading and options.
	const questionCard = item.source === "question" || item.kind === "blocking_question";
	const pendingOnly = attention.awaitingFormReceipt && !item.canAct;
	const source = !outline
		? t("humanAttentionSource", {
				tool: isCanvasToolName(item.toolName) ? t("genUi.title") : item.toolName,
				narrator,
			})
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
					<Badge size="xs" variant="default" color={outline ? "teal" : undefined}>
						{t(`humanAttentionKind.${item.kind}`)}
					</Badge>
				)}
				{!outline && item.blocking && (
					<Badge size="xs" color="yellow">
						{t("humanAttentionBlocking")}
					</Badge>
				)}
				{!pendingOnly && !item.canAct && (
					<Badge size="xs" color="gray" variant="default">
						{t("humanAttentionReadOnly")}
					</Badge>
				)}
				{questionCard && !pendingOnly && (
					<Text size="sm" fw={600} truncate style={{ flex: 1, minWidth: 80 }} title={narrator}>
						{narrator}
					</Text>
				)}
				{!pendingOnly && <OwnerLink item={item} />}
			</Group>
			{!questionCard && (
				<>
					<Text size="sm">
						{outline
							? outlineRowText(t, item)
							: item.summary || t(`humanAttentionKind.${item.kind}`)}
					</Text>
					{source && <Text size="xs">{source}</Text>}
				</>
			)}
			{item.source === "question" && (item.canvasUnavailable || item.canvas) ? (
				<CanvasDecision item={item} />
			) : outline ? (
				<OutlineNavProvider
					onNavigate={navigateOutline}
					renderLink={outlineRouterLink}
					onNavigateHref={navigateHref}
				>
					<OutlineAttentionDetail item={item} onOpen={onClose} attention={attention} />
				</OutlineNavProvider>
			) : (
				<HumanAttentionForm item={item} attention={attention} />
			)}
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
					// targets are a stable ordered list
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
						<Badge size="xs" variant="default" color="orange">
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
								// mutations are a stable ordered list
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
					<Badge size="xs" variant="default">
						{t(`humanAttentionTaskMutation_${kind}`, { defaultValue: kind })}
					</Badge>
				)}
				{from && to && (
					<Text size="xs">
						{t("humanAttentionTaskStatusChange", {
							from: statusLabel(from),
							to: statusLabel(to),
						})}
					</Text>
				)}
				{mutation.createdBy && (
					<Text size="xs">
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
				<Badge size="xs" variant="default" color={target.deviceId === "local" ? "gray" : "indigo"}>
					{target.deviceId === "local" ? t("executionTargetLocal") : target.deviceId}
				</Badge>
				{target.selectionSource && (
					<Badge size="xs" variant="default" color="gray">
						{t(`toolCallInspector.executionTarget.${target.selectionSource}`)}
					</Badge>
				)}
				{target.pathFlavor && (
					<Badge size="xs" variant="default" color="blue">
						{t("executionTargetPathFlavor", { flavor: target.pathFlavor })}
					</Badge>
				)}
				{target.runtimeGeneration != null && (
					<Badge size="xs" variant="default" color="grape">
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
		<Text size="xs" style={{ overflowWrap: "anywhere" }}>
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

function HumanAttentionForm({
	item: summary,
	attention,
}: {
	item: HumanAttentionItem;
	attention: AttentionDecisionEvents;
}) {
	const { t } = useTranslation("narrator");
	const client = useQueryClient();
	const query = useHumanAttentionDetail(summary.id);
	const item = query.data?.item ?? summary;
	const permission = query.data?.permission;
	const question = query.data?.question;
	// Render the preview from the same synchronous revision as the approval controls.
	const previewPlan = useSyncExternalStore(
		attention.draft.subscribe,
		() => attention.draft.read().editedPlan,
		() => null,
	);
	const gateBusy = useIsMutating(attention.draft.gate) > 0;
	const presentation = useSessionAttentionPresentation();
	const isQuestion = !!question || permission?.toolName === "AskUserQuestion";
	const [questionBusy, setQuestionBusy] = useState(false);
	const questionEvents = {
		narratorId: item.narratorId,
		requestId: item.requestId,
		draftId: item.toolCallId,
		assignmentVersion: item.assignmentVersion,
		onBusyChange: (busy: boolean) => {
			setQuestionBusy(busy);
			attention.onBusyChange(busy);
		},
		onSettled: (result: QuestionResult, attempt: QuestionAttempt, initiatedHere: boolean) => {
			if (result === "success" && attempt.kind !== "supplement") {
				attention.onDecided(attempt.kind === "reflect" ? "answer" : attempt.kind);
			}
			if (initiatedHere && result !== "unknown") attention.refresh();
		},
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
	const sameIdentity =
		summary.id === item.id &&
		summary.source === item.source &&
		summary.narratorId === item.narratorId &&
		summary.requestId === item.requestId &&
		summary.toolCallId === item.toolCallId &&
		summary.toolName === item.toolName &&
		(!summary.toolUseId || !item.toolUseId || summary.toolUseId === item.toolUseId) &&
		(summary.assignmentVersion === undefined ||
			summary.assignmentVersion === item.assignmentVersion);
	if (summary.source === "question" && isCanvasToolName(summary.toolName)) {
		if (!sameIdentity && !attention.awaitingFormReceipt) {
			return <Text size="sm">{t("humanAttentionGone")}</Text>;
		}
		// A refreshed detail can identify a canvas before its list projection catches up.
		if (sameIdentity && (item.canvasUnavailable || (item.canvas && summary.canAct)))
			return query.isError ? loadError : <CanvasDecision item={item} />;
		const visible =
			sameIdentity && query.isSuccess && !query.data.tooLarge && summary.canAct && item.canAct;
		if (visible || attention.awaitingFormReceipt) {
			// A WS invalidation may beat the POST receipt. Hide the form immediately without
			// unmounting the request listener or counting an unrelated removal as success.
			return (
				<>
					{!visible && <Text size="sm">{t("humanAttentionLoading")}</Text>}
					<Suspense fallback={<Text size="sm">{t("humanAttentionLoading")}</Text>}>
						<GenUiRequestCard
							narratorId={summary.narratorId}
							requestId={summary.requestId}
							toolCallId={summary.toolCallId}
							toolUseId={summary.toolUseId ?? item.toolUseId}
							assignmentVersion={summary.assignmentVersion ?? item.assignmentVersion}
							pendingOnly={!visible}
							onBusyChange={attention.onBusyChange}
							onAnsweredElsewhere={attention.onAnsweredElsewhere}
							onDecided={(status) => {
								attention.onDecided(status);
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
	if (isQuestion) {
		// An old detail must not lend its controls to a new row, owner or assignment.
		if (
			!sameIdentity ||
			summary.assignmentVersion !== item.assignmentVersion ||
			(question
				? item.source !== "question" ||
					question.status !== "open" ||
					!matchesQuestion(item, question)
				: item.source !== "permission" ||
					permission?.id !== item.requestId ||
					(permission.ownerNarratorId && permission.ownerNarratorId !== item.narratorId))
		) {
			return <Text size="sm">{t("humanAttentionGone")}</Text>;
		}
		const questions = question
			? toBannerQuestions(question.questions)
			: coerceQuestions(permission?.inputJson?.questions);
		const bar = presentation?.surface === "bar";
		const showContext = !bar || presentation.expanded || !isCompactQuestion(questions) || readOnly;
		return (
			<Stack gap={bar ? 4 : "sm"} style={{ minWidth: 0 }}>
				{loadError}
				{showContext && questionContext && (
					<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{questionContext}
					</Text>
				)}
				{permission && (permission.decisionReason || permission.suggestions?.length) ? (
					<PermissionReviewContext
						permission={permission}
						previewPlan={null}
						showExecutionTarget={false}
					/>
				) : null}
				{readOnly && <Text size="sm">{t("humanAttentionReadOnlyNotice")}</Text>}
				<Box
					component="fieldset"
					disabled={questionBusy || query.isError}
					style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
					aria-busy={questionBusy}
				>
					<AskUserQuestionBanner
						inbox
						{...questionEvents}
						questions={questions}
						hasContext={!!questionContext}
						readOnly={readOnly}
						busy={query.isError}
						{...(question
							? {
									answerKey: "id" as const,
									deferred: question.origin === "user_deferred",
									annotations: question.annotations,
									denyLabel: t("asyncQuestionDismiss"),
									onSubmit: (id, answers, annotations) =>
										api.answerAsyncQuestion(item.narratorId, id, {
											answers,
											...(annotations && { annotations }),
										}),
									onDeny: (id) => api.dismissAsyncQuestion(item.narratorId, id),
									onIgnore: (id) => api.ignoreAsyncQuestion(item.narratorId, id),
								}
							: {
									reflectionDeadline: permission?.reflectionDeadline,
									onSubmit: (id, answers) => api.approvePermission(id, { answers }),
									onDeny: (id) => api.denyPermission(id),
									onDefer: (id) => api.deferPermissionQuestion(id),
									onReflect: (id) => api.reflectQuestion(id),
								})}
					/>
				</Box>
			</Stack>
		);
	}
	if (
		!sameIdentity ||
		item.source !== "permission" ||
		permission?.id !== item.requestId ||
		(permission.ownerNarratorId && permission.ownerNarratorId !== item.narratorId)
	) {
		return <Text size="sm">{t("humanAttentionGone")}</Text>;
	}
	// Editable approvals show the execution target inside InlinePermission. Plans route nowhere.
	return (
		<Stack gap="sm">
			<Text size="xs">
				{t("humanAttentionOwner", { narrator: item.narratorId, request: item.requestId })}
			</Text>
			{loadError}
			{permission.subagentNarratorId && (
				<Text size="xs">
					{t("humanAttentionChild", { narrator: permission.subagentNarratorId })}
				</Text>
			)}
			<PermissionReviewContext
				permission={permission}
				previewPlan={readOnly ? null : previewPlan}
				showExecutionTarget={readOnly && permission.toolName !== "ExitPlanMode"}
			/>
			{readOnly && <Text size="sm">{t("humanAttentionReadOnlyNotice")}</Text>}
			<Box
				component="fieldset"
				key={readOnly ? "read-only" : "edit"}
				// Background WS reconciliation must not disable inputs: browsers blur a focused
				// textarea when its fieldset becomes disabled. A failed read does block submission.
				disabled={gateBusy || query.isError}
				style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
				aria-busy={gateBusy}
			>
				{!readOnly ? (
					<InlinePermission
						permission={permission}
						attention={attention}
						readOnly={query.isError}
						onPlanReflect={api.reflectPlan}
						onDecision={(_id, decision, feedbackText, compactAfter, updatedPlan) =>
							decision === "allow"
								? api.approvePermission(item.requestId, { feedbackText, compactAfter, updatedPlan })
								: api.denyPermission(item.requestId, { feedbackText })
						}
					/>
				) : null}
			</Box>
		</Stack>
	);
}
