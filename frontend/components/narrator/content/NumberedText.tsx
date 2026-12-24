import { memo, type ReactNode } from "react";
import classes from "./NumberedText.module.css";

/** Keep source characters (including empty lines and separators) selectable, not the gutter. */
export const NumberedText = memo(function NumberedText({ text }: { text: string }) {
	// CSS pre-wrap handles LF, but a literal CR in a DOM text node is not a line break.
	const source = text.replace(/\r\n?/g, "\n");
	const rows: ReactNode[] = [];
	let start = 0;
	let line = 1;
	// Dense pages can have hundreds of thousands of blank or very short lines.
	// Batch runs that fit the minimum text width; longer lines wrap independently.
	let groupStart = 0;
	let numbers: number[] = [];
	const flush = () => {
		rows.push(
			<span key={groupStart} data-lines={numbers.join("\n")}>
				{source.slice(groupStart, start)}
			</span>,
		);
		groupStart = start;
		numbers = [];
	};
	while (start <= source.length) {
		const newline = source.indexOf("\n", start);
		const end = newline < 0 ? source.length : newline;
		const short = end - start <= 8 && /^[ -~]*$/.test(source.slice(start, end));
		if (!short && numbers.length) flush();
		numbers.push(line++);
		start = end + 1;
		if (!short || numbers.length === 128 || newline < 0) flush();
	}
	return (
		<span className={classes.source} data-wide={line > 1000 || undefined}>
			{rows}
		</span>
	);
});
