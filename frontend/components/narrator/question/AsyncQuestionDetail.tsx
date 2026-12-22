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
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	AskUserQuestionBanner,
	confirmQuestionText,
	isolateQuestionKeys,
	QuestionFeedback,
	RetainedDraft,
} from "./AskUserQuestionBanner";
import { toBannerQuestions } from "./async-question-questions";
import { matchesQuestion, type QuestionResult } from "./question-receipt";
import { useQuestionState } from "./question-state";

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

/** Durable summary stays on the originating tool; details are loaded on demand. */
export function AsyncQuestionSummary({
	question,
	readOnly = false,
}: {
	question: AsyncQuestion;
	readOnly?: boolean;
}) {
	const { t } = useTranslation("narrator");
	const [opened, setOpened] = useState(false);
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
			<Button size="compact-xs" variant="default" onClick={() => setOpened(true)}>
				{t("asyncQuestionDetails")}
			</Button>
			<Modal
				opened={opened}
				onClose={() => setOpened(false)}
				title={t("asyncQuestionDetails")}
				closeButtonProps={{ "aria-label": t("common:close") }}
				size="lg"
			>
				{opened && (
					<AsyncQuestionDetail
						narratorId={question.narratorId}
						questionId={question.id}
						readOnly={readOnly}
					/>
				)}
			</Modal>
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
	if (props.historicalOnly) {
		return props.snapshot ? (
			<AsyncQuestionHistoricalSnapshot snapshot={props.snapshot} />
		) : (
			<Text>{t("asyncQuestionContextUnknown")}</Text>
		);
	}
	// Keep live hooks unmounted for inherited history: readOnly alone still reads future state.
	if (!userId) return <Text>{t("humanAttentionLoading")}</Text>;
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
		query.data?.pages[0]?.canAct !== false &&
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
		return (
			<Alert color="red">
				<Text>{t(key)}</Text>
				<Button onClick={() => void query.refetch()}>{t("humanAttentionRetry")}</Button>
			</Alert>
		);
	}
	if (!question) return <Text>{t("humanAttentionLoading")}</Text>;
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
	return (
		<Stack
			gap="sm"
			data-question-detail={questionId}
			onKeyDown={isolateQuestionKeys}
			onKeyUp={isolateQuestionKeys}
		>
			{question.status !== "open" && <Badge>{t(questionStateKey(question))}</Badge>}
			{question.status === "open" && question.awaited && (
				<Text size="xs" c="yellow">
					{t("asyncQuestionAwaitedNotice")}
				</Text>
			)}
			{question.context && (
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
				questions={toBannerQuestions(question.questions)}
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
