import type { CoercedAskQuestion } from "@shared/ask-user-question-shape";
import { createContext } from "react";

/** The transcript measures only the immutable request. No answer, draft or
 * callback lives here; the same editor also works outside the virtual list. */
export interface QuestionLines {
	text: string;
	lines: string[];
	visibleLines?: number;
	font: string;
	letterSpacing: number;
	lineHeight: number;
}

export interface TranscriptQuestionLayout {
	height: number;
	/** The tool header inset, gaps between sections and spacing within each question. */
	top: number;
	gap: number;
	itemGap: number;
	async?: boolean;
	context?: QuestionLines;
	questions: {
		header: QuestionLines;
		description?: QuestionLines;
		options: { header: QuestionLines; description?: QuestionLines }[];
		answerRows: number;
		answerHeight: number;
		multiSelect: boolean;
	}[];
	buttonRows: number;
	buttonHeight: number;
	countdownHeight: number;
}

export const QuestionLayoutContext = createContext<TranscriptQuestionLayout | undefined>(undefined);

export function matchesQuestionLayout(
	layout: TranscriptQuestionLayout,
	questions: readonly CoercedAskQuestion[],
) {
	return (
		layout.questions.length === questions.length &&
		questions.every((question, i) => {
			const row = layout.questions[i];
			return (
				row.header.text === question.header &&
				row.multiSelect === !!question.multiSelect &&
				row.description?.text === question.description &&
				row.options.length === question.options.length &&
				question.options.every((choice, j) => {
					const option = row.options[j];
					return (
						option.header.text === choice.header &&
						option.description?.text ===
							(choice.preview
								? [choice.description, choice.preview].filter(Boolean).join("\n")
								: choice.description)
					);
				})
			);
		})
	);
}
