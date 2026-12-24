import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Checkbox,
	Group,
	Menu,
	Modal,
	NumberInput,
	Popover,
	Radio,
	Stack,
	Switch,
	Text,
	Textarea,
	Tooltip,
} from "@mantine/core";
import {
	IconClockHour4,
	IconDots,
	IconInfoCircle,
	IconNotes,
	IconSettings,
} from "@tabler/icons-react";
import { type KeyboardEvent, useContext, useEffect, useId, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useRuntimeSettings } from "../../../hooks/useRuntimeSettings";
import { useUpdateRuntimeSettings } from "../../../hooks/useUpdateRuntimeSettings";
import { api } from "../../../lib/api";
import { usePermissionTextareaStyle } from "../permission/permission-textarea-typography";
import {
	coerceQuestions,
	formatHMS,
	getCustomSavedAnswer,
	getSelectedOptionValue,
	isSavedOptionSelected,
	type Question,
	resolveSavedAnswer,
} from "./ask-user-question-utils";
import { preventRepeatedActivation } from "./compact-question-helpers";
import { CompactQuestionEditor } from "./CompactQuestionEditor";
import { ProjectedQuestion, QuestionNotice, QuestionText } from "./ProjectedQuestion";
import type {
	QuestionAnnotations,
	QuestionAttempt,
	QuestionResponse,
	QuestionResult,
} from "./question-receipt";
import { hasDraftContent, type QuestionDraft, useQuestionState } from "./question-state";
import { useSessionAttentionPresentation } from "./session-attention-context";
import { QuestionLayoutContext } from "./transcript-question-layout";

export { coerceQuestions, formatHMS } from "./ask-user-question-utils";
export { askDraftKey } from "./question-state";

interface AskUserQuestionBannerProps {
	requestId: string;
	/** Tool ledger id, never used in place of the actual decision endpoint id. */
	draftId?: string;
	narratorId?: string;
	assignmentVersion?: number;
	deferred?: boolean;
	questions: Question[];
	inbox?: boolean;
	awaited?: boolean;
	extraContext?: string;
	hasContext?: boolean;
	answers?: Record<string, string>;
	annotations?: QuestionAnnotations | null;
	readOnly?: boolean;
	reflectionDeadline?: number | null;
	onSubmit?: (
		requestId: string,
		answers: Record<string, string>,
		annotations?: QuestionAnnotations,
	) => Promise<QuestionResponse>;
	/** Async questions use frozen ids; blocking legacy prompts still use headers. */
	answerKey?: "id" | "header";
	onDeny?: (requestId: string) => Promise<QuestionResponse>;
	onReflect?: (requestId: string) => Promise<QuestionResponse>;
	denyLabel?: string;
	onIgnore?: (requestId: string) => Promise<QuestionResponse>;
	ignoreLabel?: string;
	busy?: boolean;
	onDefer?: (requestId: string) => Promise<QuestionResponse>;
	onBusyChange?: (busy: boolean) => void;
	onSettled?: (result: QuestionResult, attempt: QuestionAttempt, initiatedHere: boolean) => void;
}

export function AskUserQuestionBanner(props: AskUserQuestionBannerProps) {
	return (
		<QuestionEditor
			key={JSON.stringify([
				props.narratorId,
				props.requestId,
				props.draftId,
				props.answerKey,
				props.readOnly,
			])}
			{...props}
		/>
	);
}

type QuestionState = ReturnType<typeof useQuestionState>;

export function RetainedDraft({ draft }: { draft: QuestionDraft }) {
	const { t } = useTranslation("narrator");
	if (!hasDraftContent(draft)) return null;
	return (
		<Stack gap={4} data-question-retained-draft="">
			<Text size="xs">{t("questionDraftRetained")}</Text>
			<Text
				size="sm"
				style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", userSelect: "text" }}
			>
				{[draft.selections, draft.customInputs, draft.notes]
					.flatMap((fields) => Object.values(fields))
					.filter(Boolean)
					.join("\n")}
			</Text>
		</Stack>
	);
}

export function QuestionFeedback({
	state,
	check,
}: Pick<QuestionState, "state"> & { check: () => void }) {
	const { t } = useTranslation("narrator");
	const { result, kind, draft } = state;
	if (!result) return null;
	if (result === "success") {
		const key =
			kind === "defer"
				? "humanAttentionDefer"
				: kind === "ignore"
					? "asyncQuestionState_withdrawn"
					: kind === "deny" || kind === "dismiss"
						? "asyncQuestionState_dismissed"
						: "answered";
		return (
			<Text role="status" data-question-result={result} size="sm">
				{t(key)}
			</Text>
		);
	}
	const failedKey =
		kind === "answer" || kind === "reflect" || kind === "supplement"
			? "humanAttentionSubmitFailed"
			: "humanAttentionDecisionError";
	return (
		<Stack gap={4} role="alert" data-question-result={result} align="flex-start">
			<Text size="sm" c={result === "failed" ? "red" : undefined}>
				{result === "failed"
					? state.error || t(failedKey)
					: t(
							result === "unknown"
								? "questionResultUnknown"
								: result === "closed"
									? "questionClosedElsewhere"
									: "humanAttentionGone",
						)}
			</Text>
			{result === "unknown" && (
				<Button type="button" size="xs" variant="default" onClick={check}>
					{t("questionCheckResult")}
				</Button>
			)}
			{result === "closed" && <RetainedDraft draft={draft} />}
		</Stack>
	);
}

/** Keep keyboard shortcuts local even through a React portal inside a composer. */
export function isolateQuestionKeys(event: KeyboardEvent) {
	if (["Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", " "].includes(event.key)) {
		event.stopPropagation();
		preventRepeatedActivation(event);
	}
}

export function confirmQuestionText(event: KeyboardEvent, confirm: () => void) {
	if (
		event.key !== "Enter" ||
		!(event.ctrlKey || event.metaKey) ||
		event.nativeEvent.isComposing ||
		event.nativeEvent.keyCode === 229
	)
		return;
	event.preventDefault();
	if (!event.repeat) confirm();
}

function answerFor(draft: QuestionDraft, id: string) {
	return draft.customInputs[id]?.trim() || draft.selections[id] || "";
}

function TranscriptNote({
	header,
	value,
	disabled,
	onChange,
	submit,
}: {
	header: string;
	value: string;
	disabled: boolean;
	onChange: (value: string) => void;
	submit: () => void;
}) {
	const { t } = useTranslation("narrator");
	const label = t(value.trim() ? "inlineQuestion.editNote" : "inlineQuestion.note");
	return (
		<Popover
			position="top-end"
			width="min(22rem, 90vw)"
			shadow="md"
			withArrow
			trapFocus
			returnFocus
		>
			<Popover.Target>
				<ActionIcon
					type="button"
					size="sm"
					variant={value.trim() ? "filled" : "subtle"}
					aria-label={`${header}: ${label}`}
					title={label}
					data-question-add-note=""
					disabled={disabled}
				>
					<IconNotes size={16} />
				</ActionIcon>
			</Popover.Target>
			<Popover.Dropdown>
				<Textarea
					data-autofocus
					data-question-note=""
					size="sm"
					label={t("asyncQuestionSupplement")}
					value={value}
					onChange={(event) => onChange(event.currentTarget.value)}
					onKeyDown={(event) => confirmQuestionText(event, submit)}
					maxLength={10_000}
					disabled={disabled}
					autosize
					minRows={2}
					maxRows={6}
				/>
			</Popover.Dropdown>
		</Popover>
	);
}
function QuestionEditor({
	requestId,
	draftId,
	narratorId = "",
	assignmentVersion,
	deferred,
	questions: rawQuestions,
	inbox,
	awaited,
	extraContext,
	hasContext,
	answers: savedAnswers,
	annotations,
	readOnly,
	reflectionDeadline,
	onSubmit,
	answerKey = "header",
	onDeny,
	onReflect,
	denyLabel,
	onIgnore,
	ignoreLabel,
	busy: unavailable,
	onDefer,
	onBusyChange,
	onSettled,
}: AskUserQuestionBannerProps) {
	const { t } = useTranslation("narrator");
	const { t: tc } = useTranslation("common");
	const presentation = useSessionAttentionPresentation();
	const bar = presentation?.surface === "bar";
	const name = useId();
	const textareaStyle = usePermissionTextareaStyle();
	const transcriptLayout = useContext(QuestionLayoutContext);
	const questions = coerceQuestions(rawQuestions);
	// The async detail checks the authoritative prompt before mounting its editor.
	const layout =
		!bar && !inbox && !readOnly && !!transcriptLayout?.async === (answerKey === "id")
			? transcriptLayout
			: undefined;
	const { state, session } = useQuestionState(
		readOnly
			? null
			: {
					narratorId,
					requestId,
					toolCallId: draftId ?? requestId,
					assignmentVersion,
					deferred,
					source: answerKey === "id" ? "question" : "permission",
				},
	);
	const { draft } = state;
	const { selections, customInputs, notes } = draft;
	const busy = !!(unavailable || state.busy || state.result === "unknown");
	const answerMaxLength = answerKey === "id" ? 10_000 : undefined;
	const [showNotes, setShowNotes] = useState<Record<string, boolean>>({});
	const [now, setNow] = useState(() => Date.now());
	const activeDeadline =
		!readOnly && typeof reflectionDeadline === "number" && state.disarmed !== reflectionDeadline
			? reflectionDeadline
			: null;
	useEffect(() => {
		if (activeDeadline === null) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [activeDeadline]);
	const disarm = () => {
		if (activeDeadline !== null && requestId && session?.disarm(activeDeadline)) {
			// The server may have started reflection already; never turn this into an answer.
			void api.disarmQuestionReflection(requestId).catch(() => {});
		}
	};
	const events = {
		onEdit: presentation?.markEditing,
		onBusyChange,
		onSettled: (result: QuestionResult, attempt: QuestionAttempt, initiatedHere: boolean) => {
			if (result === "unknown" || result === "closed") presentation?.onUncertain();
			onSettled?.(result, attempt, initiatedHere);
		},
	};
	// A decision made in the transcript also pins and advances the mounted queue for this item.
	useLayoutEffect(() => (inbox && !unavailable ? session?.observe(events) : undefined));
	if (!questions.length) return <Text size="sm">{t("humanAttentionUnavailable")}</Text>;
	if (!readOnly && !session)
		return layout ? (
			<ProjectedQuestion layout={layout} nested status={t("inlineQuestion.checking")} />
		) : (
			<Text size="sm">{t("humanAttentionLoading")}</Text>
		);
	const check = () => {
		if (state.attempt) void session?.run(state.attempt, null, events);
	};
	const feedback = <QuestionFeedback state={state} check={check} />;
	// Keep the original prompt visible even if the receipt wins the race with
	// the next summary. Never append feedback to the measured stack.
	const terminal =
		state.result === "success" || state.result === "closed" || state.result === "revoked";
	const notice = layout && state.result && state.result !== "success" && (
		<QuestionNotice
			label={t(
				state.result === "closed"
					? "inlineQuestion.closed"
					: state.result === "revoked"
						? "inlineQuestion.failed"
						: "inlineQuestion.unconfirmed",
			)}
		>
			{feedback}
		</QuestionNotice>
	);
	if (terminal) {
		if (!layout) return feedback;
		return (
			<ProjectedQuestion
				layout={layout}
				nested
				footer={
					<Group
						data-question-result={state.result}
						role={state.result === "success" ? "status" : "alert"}
						wrap="nowrap"
						h={layout.buttonHeight}
					>
						{notice || feedback}
					</Group>
				}
			/>
		);
	}
	const update = (patch: (current: QuestionDraft) => Partial<QuestionDraft>) => {
		if (!session?.editable || unavailable) return;
		disarm();
		const current = session.snapshot().draft;
		session.edit({ ...current, currentId, ...patch(current) });
	};
	const setField = (field: "selections" | "customInputs" | "notes", id: string, value: string) =>
		update((current) => ({
			[field]: Object.assign(Object.create(null), current[field], { [id]: value }),
		}));
	const radio = (id: string, value: string) => setField("selections", id, value);
	const custom = (id: string, value: string) => setField("customInputs", id, value);
	const note =
		answerKey === "id" ? (id: string, value: string) => setField("notes", id, value) : undefined;
	const checkedValues = (current: QuestionDraft, id: string) =>
		current.checked[id] ?? (current.selections[id] ? current.selections[id].split(", ") : []);
	const isChecked = (id: string, header: string) => checkedValues(draft, id).includes(header);
	const checkbox = (id: string, header: string, checked: boolean) =>
		update((current) => {
			const values = checkedValues(current, id);
			const next = checked ? [...new Set([...values, header])] : values.filter((v) => v !== header);
			return {
				checked: Object.assign(Object.create(null), current.checked, { [id]: next }),
				selections: Object.assign(Object.create(null), current.selections, {
					[id]: next.join(", "),
				}),
			};
		});
	const unanswered = questions.find((q) => !answerFor(draft, q.id));
	const currentId =
		questions.find((q) => q.id === draft.currentId)?.id ?? unanswered?.id ?? questions[0].id;
	const submit = (selection?: { id: string; value: string }) => {
		if (!onSubmit || !session?.editable || unavailable) return;
		if (selection) {
			// The compact button must not overwrite a draft changed in another surface since paint.
			if (draft !== session.snapshot().draft || hasDraftContent(draft)) return;
			radio(selection.id, selection.value);
		}
		const current = session.snapshot().draft;
		const answers: Record<string, string> = Object.create(null);
		const extras: QuestionAnnotations = Object.assign(Object.create(null), annotations);
		for (const q of questions) {
			const value = answerFor(current, q.id);
			if (!value) return;
			answers[answerKey === "id" ? q.id : q.header] = value;
			const text = current.notes[q.id]?.trim();
			if (text && answerKey === "id") extras[q.id] = { ...extras[q.id], notes: text };
		}
		const attached = Object.keys(extras).length ? extras : undefined;
		void session.run(
			{ kind: "answer", answers, annotations: attached },
			() => (attached ? onSubmit(requestId, answers, attached) : onSubmit(requestId, answers)),
			events,
		);
	};
	const action =
		(
			kind: "deny" | "dismiss" | "reflect" | "ignore" | "defer",
			handler?: (id: string) => Promise<QuestionResponse>,
		) =>
		() => {
			if (!unavailable && handler) void session?.run({ kind }, () => handler(requestId), events);
		};
	const deny = action(answerKey === "id" ? "dismiss" : "deny", onDeny);
	const reflect = action("reflect", onReflect);
	const defer = action("defer", onDefer);
	const ignore = action("ignore", onIgnore);
	const moreActions = (
		<Menu
			position={bar ? "top-end" : "bottom-end"}
			shadow="md"
			transitionProps={bar ? { duration: 0 } : undefined}
		>
			<Menu.Target>
				{bar || layout?.async ? (
					<ActionIcon
						aria-label={t("attentionBar.more")}
						title={t("attentionBar.more")}
						data-question-more=""
						size="sm"
						variant="subtle"
						color="gray"
						disabled={busy}
					>
						<IconDots size={16} />
					</ActionIcon>
				) : (
					<Button type="button" size="xs" variant="default" disabled={busy}>
						{t("moreActions")}
					</Button>
				)}
			</Menu.Target>
			<Menu.Dropdown>
				{bar && presentation.menuItems}
				{onDefer && (
					<Menu.Item disabled={busy} onClick={defer}>
						{t("humanAttentionDefer")}
					</Menu.Item>
				)}
				{onReflect && (
					<Menu.Item disabled={busy} onClick={reflect}>
						{t("humanAttentionReflect")}
					</Menu.Item>
				)}
				{onDeny && (
					<Menu.Item disabled={busy} color={denyLabel ? undefined : "red"} onClick={deny}>
						{denyLabel ?? tc("deny")}
					</Menu.Item>
				)}
				{onIgnore && (
					<Menu.Item disabled={busy} onClick={ignore}>
						{ignoreLabel ?? t("asyncQuestionIgnore")}
					</Menu.Item>
				)}
			</Menu.Dropdown>
		</Menu>
	);
	const savedAnswerOptions = {
		allowSingleAnswerFallback: questions.length === 1,
		answerKey,
		canonicalQuestionIds: new Set(questions.map((question) => question.id)),
	};
	const countdown =
		activeDeadline !== null
			? t("questionReflectionCountdown", { time: formatHMS(activeDeadline - now) })
			: undefined;
	// The last extra row belongs to reflection (with settings), then to deferral.
	const reflectRow = !!onReflect && !!layout && layout.buttonRows > 1;
	const deferRow = !!onDefer && !!layout && layout.buttonRows > (reflectRow ? 2 : 1);
	const columns =
		1 + [onDeny, onIgnore, !reflectRow && onReflect, !deferRow && onDefer].filter(Boolean).length;
	const form = (
		<Stack
			gap={bar ? 4 : layout?.gap}
			pt={layout?.async ? undefined : layout?.top}
			style={{ minWidth: 0, overflowWrap: "anywhere" }}
			onKeyDown={isolateQuestionKeys}
			onKeyUp={isolateQuestionKeys}
			onPointerDownCapture={disarm}
			onFocusCapture={disarm}
			aria-busy={!!state.busy}
		>
			{!unavailable && !layout && feedback}
			{bar && !readOnly ? (
				<CompactQuestionEditor
					questions={questions}
					selections={selections}
					customInputs={customInputs}
					notes={notes}
					onNotes={note}
					hasContext={!!hasContext}
					maxLength={answerMaxLength}
					currentId={currentId}
					onCurrentId={(id) => update(() => ({ currentId: id }))}
					onRadioChange={radio}
					isChecked={isChecked}
					onCheckboxChange={checkbox}
					onCustomInput={custom}
					onSubmit={submit}
					allAnswered={!unanswered}
					busy={busy}
					moreActions={moreActions}
				/>
			) : (
				questions.map((q, questionIndex) => {
					const hasCustom = !readOnly && !!customInputs[q.id]?.trim();
					const savedAnswer = readOnly
						? resolveSavedAnswer(q, savedAnswers, savedAnswerOptions)
						: undefined;
					const customAnswer = readOnly
						? getCustomSavedAnswer(q, savedAnswers, savedAnswerOptions)
						: undefined;
					const row = layout?.questions[questionIndex];
					const showFailure =
						!!layout &&
						!layout.async &&
						state.result === "failed" &&
						questionIndex === questions.length - 1;
					const optionProps = (index: number) => {
						const option = q.options[index]!;
						const lines = row?.options[index];
						if (!lines)
							return {
								label: option.header,
								description: option.preview ? (
									<span style={{ whiteSpace: "pre-wrap" }}>
										{[option.description, option.preview].filter(Boolean).join("\n")}
									</span>
								) : (
									option.description
								),
							};
						return {
							label: <QuestionText layout={lines.header} />,
							description: lines.description ? (
								<QuestionText layout={lines.description} />
							) : undefined,
							styles: { labelWrapper: { minWidth: 0 }, description: { marginTop: 5 } },
						};
					};
					return (
						<Stack key={q.id} gap={layout?.itemGap ?? "xs"}>
							{row ? (
								<QuestionText layout={row.header} />
							) : (
								<Text size="sm" fw={500} style={{ whiteSpace: "pre-wrap" }}>
									{q.header}
								</Text>
							)}
							{row?.description ? (
								<QuestionText layout={row.description} />
							) : q.description ? (
								<Text size="sm" style={{ whiteSpace: "pre-wrap" }}>
									{q.description}
								</Text>
							) : null}
							{q.options.length > 0 &&
								(q.multiSelect ? (
									<Stack gap={4}>
										{q.options.map((opt, index) => (
											<Checkbox
												key={`${index}-${opt.header}`}
												{...optionProps(index)}
												disabled={readOnly || busy || hasCustom}
												checked={
													readOnly
														? isSavedOptionSelected(q, opt.header, savedAnswers, savedAnswerOptions)
														: isChecked(q.id, opt.header)
												}
												onChange={
													readOnly
														? undefined
														: (e) => checkbox(q.id, opt.header, e.currentTarget.checked)
												}
											/>
										))}
									</Stack>
								) : (
									<Radio.Group
										name={`${name}-question-${questionIndex}`}
										value={
											readOnly
												? getSelectedOptionValue(q, savedAnswers, savedAnswerOptions)
												: hasCustom
													? ""
													: (selections[q.id] ?? "")
										}
										onChange={readOnly ? () => {} : (val) => radio(q.id, val)}
									>
										<Stack gap={4}>
											{q.options.map((opt, index) => (
												<Radio
													key={`${index}-${opt.header}`}
													value={opt.header}
													{...optionProps(index)}
													disabled={readOnly || busy || hasCustom}
												/>
											))}
										</Stack>
									</Radio.Group>
								))}
							{readOnly ? (
								customAnswer && (
									<Text size="xs" ff="monospace" c="teal" style={{ whiteSpace: "pre-wrap" }}>
										{customAnswer}
									</Text>
								)
							) : (
								<div
									style={
										layout?.async || showFailure
											? { display: "flex", alignItems: "center", gap: 6, height: row?.answerHeight }
											: undefined
									}
								>
									<Textarea
										size="xs"
										placeholder={
											layout?.async
												? t(q.options.length ? "compactQuestion.other" : "inlineQuestion.answer")
												: t("typeCustomAnswer")
										}
										style={layout?.async || showFailure ? { flex: 1, minWidth: 0 } : undefined}
										aria-label={q.header}
										value={customInputs[q.id] ?? ""}
										disabled={busy}
										onChange={(e) => custom(q.id, e.currentTarget.value)}
										onKeyDown={(event) => confirmQuestionText(event, submit)}
										maxLength={answerMaxLength}
										autosize
										minRows={row?.answerRows ?? 1}
										maxRows={row?.answerRows ?? 3}
										styles={textareaStyle ? { input: textareaStyle } : undefined}
									/>
									{showFailure && (
										<span
											role="alert"
											data-question-result="failed"
											style={{ display: "flex", minWidth: 0 }}
										>
											{notice}
										</span>
									)}
									{layout?.async && note && (
										<TranscriptNote
											header={q.header}
											value={notes[q.id] ?? ""}
											disabled={busy}
											onChange={(value) => note(q.id, value)}
											submit={submit}
										/>
									)}
								</div>
							)}
							{readOnly && savedAnswer && (
								<Badge size="xs" color="teal">
									{t("answered")}
								</Badge>
							)}
							{annotations?.[q.id]?.notes && (
								<Text size="xs" style={{ whiteSpace: "pre-wrap" }}>
									{annotations[q.id].notes}
								</Text>
							)}
							{!readOnly &&
								note &&
								!layout?.async &&
								(showNotes[q.id] || notes[q.id] ? (
									<Textarea
										size="xs"
										label={t("asyncQuestionSupplement")}
										value={notes[q.id] ?? ""}
										onChange={(event) => note(q.id, event.currentTarget.value)}
										onKeyDown={(event) => confirmQuestionText(event, submit)}
										maxLength={10_000}
										disabled={busy}
										autosize
										minRows={1}
										maxRows={3}
									/>
								) : (
									<Button
										size="compact-xs"
										variant="subtle"
										type="button"
										disabled={busy}
										style={{ alignSelf: "flex-start" }}
										onClick={() => setShowNotes({ ...showNotes, [q.id]: true })}
									>
										{t("asyncQuestionSupplement")}
									</Button>
								))}
						</Stack>
					);
				})
			)}
			{countdown !== undefined ? (
				<Group
					gap={6}
					wrap="nowrap"
					style={layout ? { height: layout.countdownHeight } : undefined}
				>
					<IconClockHour4
						size={14}
						color="var(--mantine-color-yellow-6)"
						style={{ flexShrink: 0 }}
					/>
					<Text size="xs" truncate={!!layout} title={layout ? countdown : undefined}>
						{countdown}
					</Text>
				</Group>
			) : layout?.countdownHeight ? (
				// Disarming on pointer down must not move the button out from under the click.
				<Text size="xs" c="dimmed" truncate style={{ lineHeight: `${layout.countdownHeight}px` }}>
					{t("questionReflectionCancelled")}
				</Text>
			) : null}
			{layout && state.result === "unknown" ? (
				<Group
					h={layout.buttonHeight}
					gap={8}
					wrap="nowrap"
					data-question-result="unknown"
					role="alert"
				>
					{notice}
					<Button
						type="button"
						size="xs"
						variant="default"
						px={6}
						style={{ fontSize: 12, flexShrink: 0 }}
						styles={{ label: { letterSpacing: 0 } }}
						onClick={check}
					>
						{t("questionCheckResult")}
					</Button>
				</Group>
			) : (
				!readOnly &&
				!bar && (
					<Group
						gap={layout ? 8 : undefined}
						style={
							layout?.async
								? { height: layout.buttonHeight, flexWrap: "nowrap" }
								: layout
									? {
											display: "grid",
											gridTemplateColumns: `repeat(${columns}, minmax(0, ${layout.buttonRows === 1 ? "max-content" : "auto"}))`,
											gridAutoRows: 30,
											justifyContent: layout.buttonRows === 1 ? "start" : "stretch",
										}
									: undefined
						}
					>
						<Button
							type="button"
							size="xs"
							data-question-submit=""
							style={layout?.async ? { fontSize: 12, flexShrink: 0 } : undefined}
							styles={layout?.async ? { label: { letterSpacing: 0 } } : undefined}
							onClick={() => submit()}
							disabled={!!unanswered || busy || !onSubmit}
							loading={state.busy === "answer"}
							px={layout ? 6 : undefined}
							title={layout ? t("submitAnswer") : undefined}
						>
							{t("submitAnswer")}
						</Button>
						{layout?.async && extraContext && (
							<Popover width="min(22rem, 90vw)" withArrow shadow="md" trapFocus returnFocus>
								<Popover.Target>
									<ActionIcon
										type="button"
										size="sm"
										variant="subtle"
										aria-label={t("inlineQuestion.context")}
										title={t("inlineQuestion.context")}
									>
										<IconInfoCircle size={16} />
									</ActionIcon>
								</Popover.Target>
								<Popover.Dropdown style={{ maxHeight: "min(60vh, 24rem)", overflowY: "auto" }}>
									<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
										{extraContext}
									</Text>
								</Popover.Dropdown>
							</Popover>
						)}
						{layout?.async && state.result === "failed" ? (
							<span
								role="alert"
								data-question-result="failed"
								style={{ display: "flex", minWidth: 0 }}
							>
								{notice}
							</span>
						) : (
							layout?.async &&
							awaited && (
								<Text
									data-question-waiting=""
									role="status"
									size="xs"
									c="orange"
									truncate
									title={t("asyncQuestionAwaitedNotice")}
									aria-label={t("asyncQuestionAwaitedNotice")}
									style={{ minWidth: 0, fontSize: 12, lineHeight: "18px", letterSpacing: 0 }}
								>
									{t("inlineQuestion.waiting")}
								</Text>
							)
						)}
						{inbox || layout?.async ? (
							moreActions
						) : (
							<>
								{onReflect && (
									<Group
										gap={4}
										wrap="nowrap"
										style={reflectRow ? { order: 2, gridColumn: "1/-1", minWidth: 0 } : undefined}
									>
										<Button
											size="xs"
											variant="default"
											disabled={busy}
											loading={state.busy === "reflect"}
											onClick={reflect}
											px={layout ? 6 : undefined}
											style={layout ? { minWidth: 0 } : undefined}
											title={layout ? t("questionReflectionAnswer") : undefined}
										>
											{state.busy === "reflect"
												? t("questionReflecting")
												: t("questionReflectionAnswer")}
										</Button>
										<ReflectionSettings />
									</Group>
								)}
								{onDefer && (
									<Button
										size="xs"
										variant="default"
										loading={state.busy === "defer"}
										disabled={busy}
										onClick={defer}
										px={layout ? 6 : undefined}
										style={deferRow ? { order: 1, gridColumn: "1/-1" } : undefined}
										title={layout ? t("deferQuestion") : undefined}
									>
										{t("deferQuestion")}
									</Button>
								)}
								{onDeny && (
									<Button
										size="xs"
										variant="default"
										c="red"
										disabled={busy}
										onClick={deny}
										px={layout ? 6 : undefined}
										title={layout ? (denyLabel ?? t("skipQuestion")) : undefined}
									>
										{denyLabel ?? t("skipQuestion")}
									</Button>
								)}
								{onIgnore && (
									<Button
										size="xs"
										variant="default"
										disabled={busy}
										onClick={ignore}
										px={layout ? 6 : undefined}
									>
										{ignoreLabel ?? t("asyncQuestionIgnore")}
									</Button>
								)}
							</>
						)}
					</Group>
				)
			)}
		</Stack>
	);
	// In the transcript the tool card is already the surface for the whole form.
	return inbox || layout ? (
		form
	) : (
		<Alert color={readOnly ? "gray" : "blue"} radius="md">
			{form}
		</Alert>
	);
}

function ReflectionSettings() {
	const { t } = useTranslation("narrator");
	const { t: ts } = useTranslation("settings");
	const { t: tc } = useTranslation("common");
	const [settingsOpen, setSettingsOpen] = useState(false);
	const { data: settingsData, isLoading: settingsLoading } = useRuntimeSettings();
	const updateSettingsMutation = useUpdateRuntimeSettings();
	const questionReflectionEnabled = settingsData?.agent?.questionReflectionEnabled ?? false;
	const questionReflectionTimeoutMs = settingsData?.agent?.questionReflectionTimeoutMs ?? 300000;
	const settingsDisabled = settingsLoading || updateSettingsMutation.isPending;
	const updateQuestionReflectionEnabled = (enabled: boolean) => {
		updateSettingsMutation.mutate({ agent: { questionReflectionEnabled: enabled } });
	};
	const updateQuestionReflectionTimeout = (secondsValue: string | number) => {
		if (typeof secondsValue !== "number" || !Number.isFinite(secondsValue)) return;
		const timeoutMs = Math.max(10000, Math.min(3600000, Math.round(secondsValue * 1000)));
		updateSettingsMutation.mutate({ agent: { questionReflectionTimeoutMs: timeoutMs } });
	};
	return (
		<>
			<Tooltip label={t("questionReflectionSettings")}>
				<ActionIcon
					size="sm"
					variant="default"
					aria-label={t("questionReflectionSettings")}
					onClick={() => setSettingsOpen(true)}
				>
					<IconSettings size={14} />
				</ActionIcon>
			</Tooltip>
			<Modal
				opened={settingsOpen}
				onClose={() => setSettingsOpen(false)}
				title={t("questionReflectionSettings")}
				centered
			>
				<Stack>
					<Text size="sm">{t("questionReflectionSettingsDesc")}</Text>
					<Switch
						label={ts("questionReflectionEnabled")}
						description={ts("questionReflectionEnabledDesc")}
						checked={questionReflectionEnabled}
						onChange={(event) => updateQuestionReflectionEnabled(event.currentTarget.checked)}
						disabled={settingsDisabled}
					/>
					<NumberInput
						label={ts("questionReflectionTimeout")}
						description={ts("questionReflectionTimeoutDesc")}
						value={questionReflectionTimeoutMs / 1000}
						onChange={updateQuestionReflectionTimeout}
						min={10}
						max={3600}
						step={10}
						decimalScale={0}
						suffix="s"
						disabled={settingsDisabled}
					/>
					<Group justify="flex-end">
						<Button variant="default" onClick={() => setSettingsOpen(false)}>
							{tc("close")}
						</Button>
					</Group>
				</Stack>
			</Modal>
		</>
	);
}
