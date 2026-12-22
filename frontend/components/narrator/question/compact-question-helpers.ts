import {
	type KeyboardEvent,
	type MouseEvent as ReactMouseEvent,
	useLayoutEffect,
	useRef,
} from "react";
import type { Question, QuestionOption } from "./ask-user-question-utils";

/** The tool supplies this choice automatically; some older prompts also included it. */
export function isCustomOption(option: QuestionOption) {
	return /^(?:other|其他|其它)$/i.test(option.header.trim());
}

/** Structure only. Permission, fresh detail and the submission lock belong to the request owner. */
export function isCompactQuestion(questions: readonly Question[]): boolean {
	const [question] = questions;
	if (questions.length !== 1 || question.multiSelect) return false;
	if (!question.description?.trim() && !question.header.trim()) return false;
	const { options } = question;
	if (options.length < 2 || options.length > 4) return false;
	const labels = new Set<string>();
	for (const option of options) {
		if (option.preview || option.description?.trim() || isCustomOption(option)) return false;
		const label = option.header.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
		if (!label || labels.has(label)) return false;
		labels.add(label);
	}
	return true;
}

/** A click count may restart at one when the old button was unmounted between clicks. */
type QuestionClick = Pick<MouseEvent, "clientX" | "clientY" | "timeStamp"> & { id: string };

/**
 * `shownAt` is when the current step replaced the previous one. The time counts from there, not
 * only from the earlier click: a slow receipt can put the next question under the pointer long
 * after that click, and a second press at the same spot is still meant for the old one.
 */
export function repeatsPreviousStep(
	previous: QuestionClick | null,
	current: QuestionClick,
	shownAt = 0,
) {
	return (
		previous !== null &&
		previous.id !== current.id &&
		current.timeStamp - Math.max(previous.timeStamp, shownAt) < 500 &&
		Math.hypot(current.clientX - previous.clientX, current.clientY - previous.clientY) < 10
	);
}

/** Keep each surface's pointer history outside the keyed request or step being replaced. */
export function useQuestionClickGuard(id: string | undefined) {
	const previous = useRef<QuestionClick | null>(null);
	const shownAt = useRef(0);
	useLayoutEffect(() => {
		shownAt.current = performance.now();
	}, [id]);
	return (event: ReactMouseEvent<HTMLElement>) => {
		if (!id || !event.detail || !event.currentTarget.contains(event.target as Node)) return;
		const { clientX, clientY, timeStamp } = event;
		const click = { id, clientX, clientY, timeStamp };
		if (repeatsPreviousStep(previous.current, click, shownAt.current)) {
			event.preventDefault();
			event.stopPropagation();
		} else previous.current = click;
	};
}

/** Do not intercept typing, including spaces and IME composition in answer fields. */
export function preventRepeatedActivation(event: KeyboardEvent) {
	if (!event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
	if (
		(event.target as Element).closest(
			"button, [role=menuitem], input[type=checkbox], input[type=radio]",
		)
	) {
		event.preventDefault();
		event.stopPropagation();
	}
}
