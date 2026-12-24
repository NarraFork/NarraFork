import { measureNaturalWidth, prepareWithSegments } from "@chenglou/pretext";
import { FONT_WEIGHT, SANS_FAMILY } from "@shared/pretext-layout/pretext-fonts";
import { letterSpacingPxFor } from "@shared/pretext-layout/typography";
import { createContext, useContext } from "react";

/** A measured sm button has 18px padding and a 1px border on each side. */
export const PLAN_BUTTON_CHROME = (18 + 1) * 2;
export type PlanButtonLabel = string | readonly [string, string];

/** One explicit flex width for both the height model and the rendered action. Even a
 * subpixel difference between canvas and CSS can wrap the last button onto a new row. */
export function planButtonWidth(label: PlanButtonLabel, fontSize: number, first: boolean): number {
	const font = `${FONT_WEIGHT.medium} ${fontSize}px ${SANS_FAMILY}`;
	const letterSpacing = letterSpacingPxFor(fontSize);
	const width = (text: string) => {
		try {
			return measureNaturalWidth(prepareWithSegments(text, font, { letterSpacing }));
		} catch {
			// No canvas: estimate the short localized labels in ems.
			let advance = 0;
			for (const char of text) advance += char.charCodeAt(0) < 128 ? 0.6 : 1;
			return advance * fontSize + text.length * letterSpacing;
		}
	};
	const text =
		typeof label === "string" ? width(label) : Math.max(width(label[0]), width(label[1]));
	// The primary action includes the default Enter cue (12px + 4px), even while
	// another action is highlighted or a modal temporarily suppresses the cue.
	return PLAN_BUTTON_CHROME + Math.ceil(text) + (first ? 16 : 0);
}

/** Present only inside a premeasured transcript approval. Drafts shared with
 * the inbox and Dock must not change the committed row on mount or re-entry. */
export const PlanFeedbackRows = createContext<number | undefined>(undefined);

export function usePlanFeedbackRows() {
	return useContext(PlanFeedbackRows);
}
