import { useCallback, useEffect, useRef, useState } from "react";

/** Rows mounted beyond each viewport edge, in px, so ordinary scrolling never shows a gap. */
export const ITEM_OVERSCAN = 600;
/** How long the viewport must rest after a jump before the overscan band mounts. */
export const JUMP_FILL_MS = 120;

/**
 * Overscan for the mounted window, dropped while the reader jumps through history.
 *
 * Dragging the scrollbar moves by more than a whole viewport per frame, so nothing
 * mounted for one frame is on screen in the next. The band outside the viewport is more
 * than half of those rows and is thrown away unseen, which is what makes a drag stutter.
 * A jump therefore mounts only the rows it lands on; the band follows once the viewport
 * rests, or with the next fine scroll, whichever comes first.
 *
 * The narrowing is tied to the exact landing position: any other `scrollTop` (a fine
 * scroll, a programmatic write, a reload) gets the full band without having to clear it.
 */
export function useJumpOverscan(scrollTop: number): {
	overscan: number;
	/** Report each window change; `jumpedTo` is the landing position of a jump, else null. */
	recordWindowMove: (jumpedTo: number | null) => void;
} {
	const [landing, setLanding] = useState<number | null>(null);
	const fillTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const cancelFill = useCallback(() => {
		if (fillTimerRef.current === null) return;
		clearTimeout(fillTimerRef.current);
		fillTimerRef.current = null;
	}, []);
	const recordWindowMove = useCallback(
		(jumpedTo: number | null) => {
			cancelFill();
			setLanding(jumpedTo);
			if (jumpedTo === null) return;
			fillTimerRef.current = setTimeout(() => {
				fillTimerRef.current = null;
				setLanding(null);
			}, JUMP_FILL_MS);
		},
		[cancelFill],
	);
	useEffect(() => cancelFill, [cancelFill]);
	return { overscan: landing === scrollTop ? 0 : ITEM_OVERSCAN, recordWindowMove };
}
