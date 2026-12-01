/**
 * Shared affordance for sidebar drags and external narrator drops.
 *
 * Two shapes, because the outcomes are not variations of each other: an insertion LINE
 * for "order it here", and a BOX for "put it together with this" (merge two tabs into a
 * new folder, or join an existing folder). Drawing a line for the box case would promise
 * ordering and deliver membership.
 *
 * Absolutely positioned inside the tab list (which is `position: relative`), rendered
 * above the rows but never interactive — the drag singleton owns the pointer, and a
 * pointer-catching overlay here would break the hit test the drop itself relies on.
 */

import { Z } from "@frontend/lib/z-index";
import {
	type RecentTabDropRow,
	type RecentTabDropTarget,
	recentTabDropHighlight,
	recentTabDropIndicatorRow,
} from "./recent-tab-drop-target";

export interface RecentTabDropIndicatorProps {
	rows: RecentTabDropRow[];
	target: RecentTabDropTarget;
	/** Viewport-space top of the positioning container, captured with `rows`. */
	containerTop: number;
	/** Text inside the box saying what the drop does (make a folder / join one). */
	boxLabel?: string;
}

const ACCENT = "var(--mantine-color-indigo-5)";

export function RecentTabDropIndicator({
	rows,
	target,
	containerTop,
	boxLabel,
}: RecentTabDropIndicatorProps) {
	const highlight = recentTabDropHighlight(rows, target);
	if (highlight) {
		return (
			<div
				aria-hidden
				data-drop-indicator={target.kind}
				style={{
					position: "absolute",
					left: 0,
					right: 0,
					top: highlight.top - containerTop,
					height: highlight.bottom - highlight.top,
					border: `2px solid ${ACCENT}`,
					borderRadius: "var(--mantine-radius-sm)",
					background: "var(--mantine-color-indigo-light)",
					pointerEvents: "none",
					zIndex: Z.raised,
					display: "flex",
					alignItems: "center",
					justifyContent: "flex-end",
					paddingRight: 8,
				}}
			>
				{boxLabel && (
					<span
						data-drop-indicator-label
						style={{
							fontSize: "var(--mantine-font-size-xs)",
							fontWeight: 600,
							color: "var(--mantine-color-indigo-light-color)",
							background: "var(--mantine-color-body)",
							borderRadius: "var(--mantine-radius-xs)",
							padding: "0 6px",
							lineHeight: "18px",
							whiteSpace: "nowrap",
						}}
					>
						{boxLabel}
					</span>
				)}
			</div>
		);
	}

	const indicator = recentTabDropIndicatorRow(rows, target);
	if (!indicator) return null;
	const edge = indicator.side === "top" ? indicator.row.top : indicator.row.bottom;
	const nested = target.kind === "member-before" || target.kind === "member-after";
	return (
		<div
			aria-hidden
			data-drop-indicator={target.kind}
			style={{
				position: "absolute",
				// A line inside a folder is indented like the members it sits between.
				left: nested ? 20 : 0,
				right: 0,
				// Centre the 2px line on the boundary so it reads as "between rows"
				// rather than as an underline belonging to the row above it.
				top: edge - containerTop - 1,
				height: 2,
				background: ACCENT,
				borderRadius: 1,
				pointerEvents: "none",
				zIndex: Z.raised,
			}}
		/>
	);
}
