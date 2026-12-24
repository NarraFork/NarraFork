import {
	IconCheck,
	IconChevronDown,
	IconChevronUp,
	IconNotes,
	IconTextWrap,
	IconTextWrapDisabled,
} from "@tabler/icons-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { keepEnterAfterSubmit } from "../interaction/enter-ownership";
import type { Question } from "./ask-user-question-utils";
import {
	isCompactQuestion,
	isCustomOption,
	preventRepeatedActivation,
	useQuestionClickGuard,
} from "./compact-question-helpers";
import { useSessionAttentionPresentation } from "./session-attention-context";
import classes from "./CompactQuestionEditor.module.css";

export { isCompactQuestion } from "./compact-question-helpers";

interface CompactQuestionEditorProps {
	questions: Question[];
	selections: Record<string, string>;
	customInputs: Record<string, string>;
	notes: Record<string, string>;
	currentId: string;
	onCurrentId: (id: string) => void;
	onRadioChange: (id: string, value: string) => void;
	isChecked: (id: string, header: string) => boolean;
	onCheckboxChange: (id: string, header: string, checked: boolean) => void;
	onCustomInput: (id: string, value: string) => void;
	onNotes?: (id: string, value: string) => void;
	onSubmit: (selection?: { id: string; value: string }) => void;
	allAnswered: boolean;
	busy: boolean;
	hasContext: boolean;
	/** The server refuses a longer answer or note. */
	maxLength?: number;
	moreActions: ReactNode;
}

/** The banner owns every answer, the current question and the request lock. */
export function CompactQuestionEditor(props: CompactQuestionEditorProps) {
	const guardClick = useQuestionClickGuard(props.currentId);
	const promptId = useId();
	const index = props.questions.findIndex((q) => q.id === props.currentId);
	if (index < 0) return null;
	return (
		<div
			data-compact-question=""
			className={classes.editor}
			role="group"
			aria-labelledby={promptId}
			aria-busy={props.busy}
			onClickCapture={guardClick}
			onKeyDownCapture={preventRepeatedActivation}
		>
			<QuestionStep key={props.currentId} {...props} index={index} promptId={promptId} />
		</div>
	);
}

function QuestionStep({
	questions,
	index,
	promptId,
	selections,
	customInputs,
	notes,
	isChecked,
	onCurrentId,
	onRadioChange,
	onCheckboxChange,
	onCustomInput,
	onNotes,
	onSubmit,
	allAnswered,
	busy,
	hasContext,
	maxLength,
	moreActions,
}: CompactQuestionEditorProps & { index: number; promptId: string }) {
	const { t } = useTranslation("narrator");
	const presentation = useSessionAttentionPresentation();
	const [otherOpen, setOtherOpen] = useState(false);
	const [notesOpen, setNotesOpen] = useState(false);
	const question = questions[index];
	const { id, options, multiSelect } = question;
	const previous = questions[index - 1];
	const next = questions[index + 1];
	const prompt = question.description?.trim() || question.header;
	const selection = selections[id] ?? "";
	const custom = customInputs[id] ?? "";
	const note = notes[id] ?? "";
	const showCustom = !options.length || otherOpen || !!custom;
	const showNotes = notesOpen || !!note;
	const compact = isCompactQuestion(questions);
	const quick = compact && !selection && !showCustom && !showNotes;
	const hasPreview = options.some((option) => option.preview);
	const preview = selection
		? options.find((option) => option.header === selection)
		: options.find((option) => option.preview);
	const hasCustom = !!custom.trim();
	// Opening Other must never let an empty Enter submit a previous radio choice.
	const canSubmit = allAnswered && (!showCustom || hasCustom) && !busy;
	const choose = (value: string) => {
		if (busy || hasCustom) return;
		if (quick) {
			onSubmit({ id, value });
			return;
		}
		setOtherOpen(false);
		onRadioChange(id, value);
		if (next && !hasPreview && !showNotes) onCurrentId(next.id);
	};
	const confirmText = () => {
		if (busy || (showCustom && !hasCustom)) return;
		if (next) onCurrentId(next.id);
		else if (canSubmit) onSubmit();
	};
	const toggleNotes = onNotes && (
		<button
			type="button"
			data-question-add-note=""
			className={classes.icon}
			title={t("asyncQuestionSupplement")}
			aria-label={t("asyncQuestionSupplement")}
			aria-expanded={showNotes}
			disabled={busy || !!note}
			onClick={() => setNotesOpen(!notesOpen)}
		>
			<IconNotes size={16} />
		</button>
	);
	return (
		<>
			<div className={classes.prompt} data-question-prompt="" id={promptId} aria-live="polite">
				{questions.length > 1 && (
					<span className={classes.hint}>
						{t("compactQuestion.progress", { index: index + 1, total: questions.length })}
					</span>
				)}
				{compact && hasContext && presentation ? (
					<button
						type="button"
						className={classes.context}
						title={t(presentation.expanded ? "showLess" : "showMore")}
						aria-expanded={presentation.expanded}
						onClick={() => presentation.setExpanded(!presentation.expanded)}
					>
						{prompt}
						{presentation.expanded ? <IconChevronDown size={14} /> : <IconChevronUp size={14} />}
					</button>
				) : (
					prompt
				)}
				{multiSelect && <span className={classes.hint}>{t("compactQuestion.multiple")}</span>}
			</div>
			{options.length > 0 && (
				<div
					className={classes.options}
					data-details={options.some((option) => option.description?.trim()) || undefined}
				>
					{options.map((option, position) => {
						const { header, description } = option;
						const label = (
							<span>
								{header}
								{description && <span className={classes.description}>{description}</span>}
							</span>
						);
						if (multiSelect)
							return (
								<label className={classes.choice} key={position}>
									<input
										type="checkbox"
										data-question-option=""
										disabled={busy || hasCustom}
										checked={!hasCustom && isChecked(id, header)}
										onChange={(event) => {
											setOtherOpen(false);
											onCheckboxChange(id, header, event.currentTarget.checked);
										}}
									/>
									{label}
								</label>
							);
						const selected = !hasCustom && selection === header;
						return (
							<button
								key={`${position}:${quick}`}
								type="button"
								data-question-option=""
								className={classes.choice}
								aria-pressed={quick ? undefined : selected}
								disabled={busy || hasCustom}
								onClick={() => choose(header)}
							>
								{selected && <IconCheck size={14} />}
								{label}
							</button>
						);
					})}
					<button
						type="button"
						data-question-other=""
						className={classes.choice}
						aria-expanded={showCustom}
						disabled={busy || !!custom}
						onClick={() => setOtherOpen(!otherOpen)}
					>
						{t(options.some(isCustomOption) ? "compactQuestion.custom" : "compactQuestion.other")}
					</button>
					{toggleNotes}
					{quick && moreActions}
				</div>
			)}
			{preview?.preview && (
				<div className={classes.preview}>
					{t("compactQuestion.preview", { option: preview.header })}
					<pre>{preview.preview}</pre>
				</div>
			)}
			{showCustom && (
				<AnswerField
					label={t("compactQuestion.custom")}
					value={custom}
					maxLength={maxLength}
					busy={busy}
					focusOnOpen={otherOpen}
					onChange={(value) => {
						setOtherOpen(true);
						onCustomInput(id, value);
					}}
					onConfirm={confirmText}
				/>
			)}
			{showNotes && onNotes && (
				<AnswerField
					note
					label={t("asyncQuestionSupplement")}
					value={note}
					maxLength={maxLength}
					busy={busy}
					focusOnOpen={notesOpen}
					onChange={(value) => {
						setNotesOpen(true);
						onNotes(id, value);
					}}
					onConfirm={confirmText}
				/>
			)}
			{!quick && (
				<div className={classes.actions}>
					{!options.length && toggleNotes}
					{previous && (
						<button
							type="button"
							data-question-previous=""
							className={classes.choice}
							disabled={busy}
							onClick={() => onCurrentId(previous.id)}
						>
							{t("compactQuestion.previous")}
						</button>
					)}
					{next ? (
						<button
							type="button"
							data-question-next=""
							className={classes.choice}
							disabled={busy}
							onClick={() => onCurrentId(next.id)}
						>
							{t("compactQuestion.next")}
						</button>
					) : (
						<button
							type="button"
							data-question-submit=""
							className={classes.submit}
							disabled={!canSubmit}
							onClick={() => onSubmit()}
						>
							{t("submitAnswer")}
						</button>
					)}
					{moreActions}
				</div>
			)}
		</>
	);
}

function AnswerField({
	note,
	label,
	value,
	maxLength,
	busy,
	focusOnOpen,
	onChange,
	onConfirm,
}: {
	note?: boolean;
	label: string;
	value: string;
	maxLength?: number;
	busy: boolean;
	focusOnOpen: boolean;
	onChange: (value: string) => void;
	onConfirm: () => void;
}) {
	const { t } = useTranslation("narrator");
	const composing = useRef(false);
	const submitted = useRef(false);
	useEffect(() => {
		if (!busy || !submitted.current) return;
		// The locked field has lost the focus. Keep its key while the answer is on its way (up to
		// 5 s), and for a moment after the field is released or gone.
		submitted.current = false;
		keepEnterAfterSubmit(5_000);
		return () => keepEnterAfterSubmit();
	}, [busy]);
	const [expanded, setExpanded] = useState(!!note);
	const hasBreak = /[\r\n]/.test(value);
	const multiline = expanded || hasBreak;
	const toggleLabel = t(multiline ? "compactQuestion.singleLine" : "compactQuestion.multiline");
	return (
		<div className={classes.field}>
			<textarea
				data-question-custom={note ? undefined : ""}
				data-question-note={note ? "" : undefined}
				aria-label={label}
				placeholder={label}
				autoFocus={focusOnOpen}
				rows={multiline ? 3 : 1}
				disabled={busy}
				value={value}
				maxLength={maxLength}
				onChange={(event) => {
					const nextValue = event.currentTarget.value;
					if (/[\r\n]/.test(nextValue)) setExpanded(true);
					onChange(nextValue);
				}}
				onCompositionStart={() => {
					composing.current = true;
				}}
				onCompositionEnd={() => {
					composing.current = false;
				}}
				onKeyDown={(event) => {
					event.stopPropagation();
					if (
						event.key !== "Enter" ||
						event.nativeEvent.isComposing ||
						composing.current ||
						event.nativeEvent.keyCode === 229
					)
						return;
					if (event.shiftKey || event.altKey || (multiline && !(event.metaKey || event.ctrlKey)))
						return;
					event.preventDefault();
					if (event.repeat || busy) return;
					submitted.current = true;
					keepEnterAfterSubmit();
					onConfirm();
				}}
			/>
			{!hasBreak && (
				<button
					type="button"
					className={classes.icon}
					aria-label={toggleLabel}
					title={toggleLabel}
					disabled={busy}
					onClick={() => setExpanded(!expanded)}
				>
					{multiline ? <IconTextWrapDisabled size={16} /> : <IconTextWrap size={16} />}
				</button>
			)}
		</div>
	);
}
