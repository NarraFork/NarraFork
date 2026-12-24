import { NumberInput } from "@mantine/core";
import { useRef, useState } from "react";
import { draftNumber } from "../../lib/draft-number";

interface DraftNumberInputProps {
	value: number;
	onCommit: (next: number) => void;
	min?: number;
	max?: number;
	step?: number;
	decimalScale?: number;
	allowDecimal?: boolean;
	suffix?: string;
	label?: string;
	description?: string;
	size?: "xs" | "sm";
	w?: number;
}

/**
 * NumberInput that keeps the typed text as a local draft and commits on blur or Enter.
 * Correcting on every keystroke makes "20" impossible to type once "2" is out of range, and
 * where a commit saves right away the accompanying `disabled` toggle would drop the focus.
 * An empty field goes back to the previous value.
 */
export function DraftNumberInput({ value, min, max, onCommit, ...props }: DraftNumberInputProps) {
	/** null = not being edited: show `value`. */
	const [draft, setDraft] = useState<number | string | null>(null);
	const blurringRef = useRef(false);

	const commit = () => {
		if (draft === null) return;
		setDraft(null);
		const next = draftNumber(draft, { min, max });
		if (next !== null && next !== value) onCommit(next);
	};

	return (
		<NumberInput
			{...props}
			min={min}
			max={max}
			clampBehavior="none"
			value={draft ?? value}
			onChange={(next) => {
				if (!blurringRef.current) setDraft(next);
			}}
			onBlur={() => {
				commit();
				// Mantine may tidy the old text right after this handler; that is not a new edit.
				blurringRef.current = true;
				queueMicrotask(() => {
					blurringRef.current = false;
				});
			}}
			onKeyDown={(event) => {
				if (event.key !== "Enter") return;
				event.preventDefault();
				commit();
			}}
		/>
	);
}
