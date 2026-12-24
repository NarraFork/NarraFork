import {
	asyncQuestionDetailKey,
	invalidateAsyncQuestionQueries,
} from "@frontend/hooks/useAsyncQuestions";
import { useAttentionAuth } from "@frontend/hooks/useHumanAttention";
import { api } from "@frontend/lib/api";
import { ApiError } from "@frontend/lib/api/client";
import type { AsyncQuestion } from "@frontend/types/narrator";
import { Alert, Badge, Button, Group, Modal, Stack, Text, Textarea } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import type { SideCarBody } from "@shared/sidecar-body";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { OutsideTranscriptTypography } from "../permission/permission-textarea-typography";
import { resolveSavedAnswer } from "./ask-user-question-utils";
import {
	AskUserQuestionBanner,
	confirmQuestionText,
	isolateQuestionKeys,
	QuestionFeedback,
	RetainedDraft,
} from "./AskUserQuestionBanner";
import { toBannerQuestions } from "./async-question-questions";
import { ProjectedQuestion, QuestionText } from "./ProjectedQuestion";
import { matchesQuestion, type QuestionResult } from "./question-receipt";
import { useQuestionState } from "./question-state";
import {
	matchesQuestionLayout,
	QuestionLayoutContext,
	type TranscriptQuestionLayout,
} from "./transcript-question-layout";

export type AsyncQuestionAnswerSnapshot = Extract<SideCarBody, { kind: "asyncQuestionAnswers" }>;

/** A message's frozen receipt is readable after fork/delete/ACL loss, never mutable. */
export function AsyncQuestionHistoricalSnapshot({
	snapshot,
}: {
	snapshot: AsyncQuestionAnswerSnapshot;
}) {
	const { t } = useTranslation("narrator");
	return (
		<Stack gap="sm" data-question-historical-snapshot={snapshot.questionId}>
			<Badge color="gray">{t("asyncQuestionHistoricalSnapshot")}</Badge>
			<Text size="xs">{t("asyncQuestionHistoricalFallback")}</Text>
			<Text size="xs">
				{snapshot.questionId} · {snapshot.createdAt}
			</Text>
			<Text style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
				{snapshot.context || t("asyncQuestionContextUnknown")}
			</Text>
			{snapshot.items.map((item) => (
				<Stack key={item.questionId ?? item.header} gap="xs">
					<Text fw={600}>{item.header}</Text>
					{item.options?.map((option) => (
						<Text
							key={option.header}
							size="sm"
							style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}
						>
							{option.header}
							{option.description ? ` — ${option.description}` : ""}
						</Text>
					))}
					<Text size="xs">{t("asyncQuestionHistoricalAnswer")}</Text>
					<Text style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.answer}</Text>
					{item.notes && (
						<Text style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{item.notes}</Text>
					)}
				</Stack>
			))}
			{snapshot.outcome === "dismissed" && <Text>{t("asyncQuestionState_dismissed")}</Text>}
			{snapshot.supplement && (
				<Stack gap="xs">
					<Text size="xs">{t("asyncQuestionSupplement")}</Text>
					<Text style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{snapshot.supplement}
					</Text>
				</Stack>
			)}
		</Stack>
	);
}

export function questionStateKey(question: AsyncQuestion) {
	return question.status === "answered"
		? question.resolution
			? "asyncQuestionResolved"
			: "asyncQuestionPending"
		: `asyncQuestionState_${question.status}`;
}

export function inlineQuestionStateKey(question: Pick<AsyncQuestion, "status" | "awaited">) {
	if (question.status === "answered") return "answered";
	if (question.status !== "open") return `asyncQuestionState_${question.status}`;
	return question.awaited ? "inlineQuestion.waiting" : "asyncQuestionState_open";
}
/** Resolve in question order, never object insertion order. An answer to an edited
 * prompt belongs in the full detail dialog, not below the previous wording. */
export function inlineAnswers(question: AsyncQuestion, layout?: TranscriptQuestionLayout) {
	if (question.status !== "answered" || !question.answers) return;
	const questions = toBannerQuestions(question.questions);
	if (
		layout &&
		((layout.context && layout.context.text !== question.context) ||
			!matchesQuestionLayout(layout, questions))
	)
		return;
	const options = {
		answerKey: "id" as const,
		canonicalQuestionIds: new Set(questions.map((q) => q.id)),
		allowSingleAnswerFallback: questions.length === 1,
	};
	return questions.map((q) => resolveSavedAnswer(q, question.answers ?? undefined, options));
}
/** Durable summary stays on the originating tool; details are loaded on demand. */
export function AsyncQuestionSummary({
	question,
	readOnly = false,
	changed = false,
	compact = false,
}: {
	question: AsyncQuestion;
	readOnly?: boolean;
	changed?: boolean;
	compact?: boolean;
}) {
	const { t } = useTranslation("narrator");
	const [opened, setOpened] = useState(false);
	const layout = useContext(QuestionLayoutContext);
	const details = (
		<>
			<Button
				size={layout?.async ? "xs" : "compact-xs"}
				variant={layout?.async || compact ? "subtle" : "default"}
				style={layout?.async || compact ? { fontSize: 12, flexShrink: 0 } : undefined}
				onClick={() => setOpened(true)}
			>
				{t(layout?.async || compact ? "inlineQuestion.details" : "asyncQuestionDetails")}
			</Button>
			<Modal
				opened={opened}
				onClose={() => setOpened(false)}
				title={t("asyncQuestionDetails")}
				closeButtonProps={{ "aria-label": t("common:close") }}
				size="lg"
			>
				{opened && (
					<OutsideTranscriptTypography>
						<AsyncQuestionDetail
							narratorId={question.narratorId}
							questionId={question.id}
							toolCallId={question.toolCallId}
							toolUseId={question.toolUseId}
							readOnly={readOnly}
						/>
					</OutsideTranscriptTypography>
				)}
			</Modal>
		</>
	);
	if (compact)
		return (
			<Group wrap="nowrap" h="100%">
				<Text size="xs" truncate style={{ fontSize: 12, lineHeight: "18px" }}>
					{t(readOnly ? "humanAttentionReadOnly" : inlineQuestionStateKey(question))}
				</Text>
				{details}
			</Group>
		);
	if (layout?.async)
		return (
			<ProjectedQuestion
				layout={layout}
				answers={inlineAnswers(question, layout)}
				status={t(
					changed
						? "inlineQuestion.changed"
						: readOnly && question.status === "open"
							? "humanAttentionReadOnly"
							: inlineQuestionStateKey(question),
				)}
				action={details}
			/>
		);
	return (
		<Stack gap="xs">
			<Group gap="xs">
				<Badge color={question.status === "open" ? "blue" : "gray"}>
					{t(questionStateKey(question))}
				</Badge>
				{question.awaited && question.status === "open" && (
					<Text size="xs">{t("asyncQuestionAwaitedNotice")}</Text>
				)}
			</Group>
			<Text size="sm">{question.questions.map((item) => item.header).join(" · ")}</Text>
			<Text size="xs">{question.context || t("asyncQuestionContextUnknown")}</Text>
			{question.resolution && <Text size="sm">{question.resolution.note}</Text>}
			{question.withdrawReason && <Text size="sm">{question.withdrawReason}</Text>}
			{details}
		</Stack>
	);
}

type AsyncQuestionDetailProps = {
	narratorId: string;
	questionId: string;
	toolCallId?: string;
	toolUseId?: string;
	outcomeOnly?: boolean;
	assignmentVersion?: number;
	readOnly?: boolean;
	/** Scroll a background longer than this inside its own box (the transcript's fixed frame). */
	contextLines?: number;
	snapshot?: AsyncQuestionAnswerSnapshot;
	/** Inherited events are historical even when the original actor's API is authorized. */
	historicalOnly?: boolean;
};

export function AsyncQuestionDetail(props: AsyncQuestionDetailProps) {
	const { t } = useTranslation("narrator");
	const { userId, generation } = useAttentionAuth();
	const layout = useContext(QuestionLayoutContext);
	if (props.historicalOnly) {
		return props.snapshot ? (
			<AsyncQuestionHistoricalSnapshot snapshot={props.snapshot} />
		) : (
			<Text>{t("asyncQuestionContextUnknown")}</Text>
		);
	}
	// Keep live hooks unmounted for inherited history: readOnly alone still reads future state.
	if (!userId)
		return layout?.async ? (
			<ProjectedQuestion layout={layout} status={t("inlineQuestion.checking")} />
		) : (
			<Text>{t("humanAttentionLoading")}</Text>
		);
	return (
		<AsyncQuestionLiveDetail
			key={JSON.stringify([
				userId,
				generation,
				props.narratorId,
				props.questionId,
				props.toolCallId,
			])}
			{...props}
			userId={userId}
			generation={generation}
		/>
	);
}

function AsyncQuestionLiveDetail({
	narratorId,
	questionId,
	toolCallId,
	toolUseId,
	outcomeOnly,
	assignmentVersion,
	readOnly = false,
	contextLines,
	snapshot,
	userId,
	generation,
}: AsyncQuestionDetailProps & { userId: string; generation: number }) {
	const { t } = useTranslation("narrator");
	const client = useQueryClient();
	const transcript = useContext(QuestionLayoutContext);
	const query = useInfiniteQuery({
		queryKey: asyncQuestionDetailKey(narratorId, questionId, userId, generation),
		initialPageParam: undefined as string | undefined,
		queryFn: ({ pageParam }) => api.getAsyncQuestionDetail(narratorId, questionId, pageParam),
		getNextPageParam: (page) => page.nextCursor ?? undefined,
		// A frozen receipt needs no retries or cross-subject lookup after fork/ACL loss.
		retry: false,
		...(outcomeOnly ? { refetchOnMount: "always" as const } : {}),
	});
	const question = query.data?.pages[0]?.question;
	const canAct =
		!readOnly &&
		!query.isError &&
		(transcript?.async
			? query.data?.pages[0]?.canAct === true
			: query.data?.pages[0]?.canAct !== false) &&
		!query.data?.pages[0]?.tooLarge;
	const refresh = (result: QuestionResult) => {
		if (result !== "unknown")
			void invalidateAsyncQuestionQueries(client, narratorId, {
				id: questionId,
				toolCallId: question?.toolCallId,
			});
	};
	const matches =
		!!question &&
		matchesQuestion({ narratorId, requestId: questionId, toolCallId, toolUseId }, question);
	const target =
		matches && canAct
			? {
					source: "question" as const,
					narratorId,
					requestId: questionId,
					toolCallId: question.toolCallId,
					assignmentVersion,
					deferred: question.origin === "user_deferred",
				}
			: null;
	const original = useQuestionState(target && question?.status !== "open" ? target : null);
	const { state, session } = useQuestionState(
		target && !outcomeOnly && question?.status === "answered"
			? { ...target, deferred: false, supplement: true }
			: null,
	);
	const text = state.draft.customInputs.text ?? "";
	const sendSupplement = () => {
		if (!session || !text.trim() || !question) return;
		const answerMessageId = question.answerMessageId;
		void session.run(
			{ kind: "supplement", text, answerMessageId },
			() =>
				api.supplementAsyncQuestion(narratorId, questionId, {
					text,
					...(answerMessageId ? { answerMessageId } : {}),
				}),
			{ onSettled: refresh },
		);
	};
	if ((query.isError || (question && !matches)) && snapshot)
		return <AsyncQuestionHistoricalSnapshot snapshot={snapshot} />;
	if (query.isError || query.data?.pages[0]?.tooLarge || (question && !matches)) {
		const status = query.error instanceof ApiError ? query.error.status : undefined;
		const key =
			status === 413 || query.data?.pages[0]?.tooLarge
				? "humanAttentionTooLarge"
				: (status && [401, 403, 404].includes(status)) || (question && !matches)
					? "humanAttentionGone"
					: "humanAttentionLoadError";
		if (transcript?.async)
			return (
				<ProjectedQuestion layout={transcript} error={t(key)} retry={() => void query.refetch()} />
			);
		return (
			<Alert color="red">
				<Text>{t(key)}</Text>
				<Button onClick={() => void query.refetch()}>{t("humanAttentionRetry")}</Button>
			</Alert>
		);
	}
	if (!question)
		return transcript?.async ? (
			<ProjectedQuestion layout={transcript} status={t("inlineQuestion.checking")} />
		) : (
			<Text>{t("humanAttentionLoading")}</Text>
		);
	const retained = original.state.busy ? null : <RetainedDraft draft={original.state.draft} />;
	if (outcomeOnly) {
		if (query.isFetching || !query.isFetchedAfterMount)
			return <Text size="sm">{t("humanAttentionLoading")}</Text>;
		if (query.data?.pages[0]?.canAct !== true || question.status === "open")
			return <Text size="sm">{t("humanAttentionGone")}</Text>;
		return (
			<Stack gap={4} data-question-result="closed">
				<Text size="sm">{t(questionStateKey(question))}</Text>
				{retained}
			</Stack>
		);
	}
	// A substituted prompt must be reviewed separately. Legacy calls can lack
	// background; keep a detail-only context reachable next to the inline answer.
	const questions = toBannerQuestions(question.questions);
	if (transcript?.async) {
		if (!canAct || question.status !== "open")
			return <AsyncQuestionSummary question={question} readOnly />;
		if (
			(transcript.context && transcript.context.text !== question.context) ||
			!matchesQuestionLayout(transcript, questions)
		)
			return <AsyncQuestionSummary question={question} changed />;
	}
	return (
		<Stack
			gap={transcript?.async ? transcript.gap : "sm"}
			pt={transcript?.async ? transcript.top : undefined}
			data-question-detail={questionId}
			onKeyDown={isolateQuestionKeys}
			onKeyUp={isolateQuestionKeys}
		>
			{question.status !== "open" && <Badge>{t(questionStateKey(question))}</Badge>}
			{!transcript?.async && question.status === "open" && question.awaited && (
				<Text size="xs" c="yellow">
					{t("asyncQuestionAwaitedNotice")}
				</Text>
			)}
			{transcript?.async
				? transcript.context && <QuestionText layout={transcript.context} />
				: question.context && (
						<Text
							size="sm"
							data-question-context=""
							// Keyboard readers can only scroll a region they can focus.
							tabIndex={contextLines ? 0 : undefined}
							style={{
								whiteSpace: "pre-wrap",
								overflowWrap: "anywhere",
								...(contextLines && { maxHeight: `${contextLines}lh`, overflowY: "auto" }),
							}}
						>
							{question.context}
						</Text>
					)}
			<AskUserQuestionBanner
				narratorId={narratorId}
				requestId={question.id}
				draftId={question.toolCallId}
				deferred={question.origin === "user_deferred"}
				answerKey="id"
				awaited={question.awaited}
				extraContext={
					transcript?.async && !transcript.context ? (question.context ?? undefined) : undefined
				}
				questions={questions}
				answers={question.answers ?? undefined}
				annotations={question.annotations}
				readOnly={!canAct || question.status !== "open"}
				onSubmit={(id, answers, annotations) =>
					api.answerAsyncQuestion(narratorId, id, { answers, ...(annotations && { annotations }) })
				}
				onDeny={(id) => api.dismissAsyncQuestion(narratorId, id)}
				denyLabel={t("asyncQuestionDismiss")}
				onIgnore={(id) => api.ignoreAsyncQuestion(narratorId, id)}
				onSettled={refresh}
			/>
			{retained}
			{question.resolution && (
				<Alert color="gray">
					<Text size="xs">
						{t("asyncQuestionResolved")} · {question.resolution.resolvedAt}
					</Text>
					<Text>{question.resolution.note}</Text>
				</Alert>
			)}
			{question.withdrawReason && <Text>{question.withdrawReason}</Text>}
			{query.data?.pages
				.flatMap((page) => page.supplements)
				.map((item) => (
					<Alert key={item.messageId} color="gray">
						<Text size="xs">{item.createdAt}</Text>
						<Text style={{ whiteSpace: "pre-wrap" }}>{item.text}</Text>
					</Alert>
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
			{session && (
				<QuestionFeedback
					state={state}
					check={() => {
						if (state.attempt) void session.run(state.attempt, null, { onSettled: refresh });
					}}
				/>
			)}
			{session && state.result !== "closed" && state.result !== "revoked" && (
				<Stack gap="xs">
					<Text size="xs">{t("asyncQuestionSupplementReference", { id: question.id })}</Text>
					<Textarea
						label={t("asyncQuestionSupplement")}
						value={text}
						disabled={!session.editable}
						onChange={(event) =>
							session.edit({ ...state.draft, customInputs: { text: event.currentTarget.value } })
						}
						onKeyDown={(event) => confirmQuestionText(event, sendSupplement)}
						autosize
						minRows={3}
						maxRows={10}
						maxLength={16_384}
					/>
					<Button
						type="button"
						disabled={!text.trim() || !session.editable}
						loading={!!state.busy}
						onClick={sendSupplement}
					>
						{t("asyncQuestionSendSupplement")}
					</Button>
				</Stack>
			)}
		</Stack>
	);
}

/** Removal alone is not proof of a decision or of continuing access to the draft. */
export function QuestionOutcome({
	item,
}: {
	item: Pick<
		HumanAttentionItem,
		| "id"
		| "narratorId"
		| "requestId"
		| "toolCallId"
		| "kind"
		| "toolName"
		| "source"
		| "assignmentVersion"
	>;
}) {
	if (item.source !== "question" || item.toolName !== "AskUserQuestion") return null;
	return (
		<AsyncQuestionDetail
			outcomeOnly
			narratorId={item.narratorId}
			questionId={item.requestId}
			toolCallId={item.toolCallId}
			assignmentVersion={item.assignmentVersion}
		/>
	);
}
