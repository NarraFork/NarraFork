import { type RefObject, useLayoutEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	type AnchorEntry,
	collectGutterMarkers,
	observePreviewAnchorChanges,
} from "./editor-scroll-sync";
import classes from "./MarkdownLineGutter.module.css";

// Keep the gutter outside the selectable Markdown tree. Tables and code blocks have
// their own horizontal scrollports; the numbers must not move or clip inside them.
export function MarkdownLineGutter({
	bodyRef,
	onJump,
}: {
	bodyRef: RefObject<HTMLDivElement | null>;
	onJump: (line: number) => void;
}) {
	const { t } = useTranslation("narrator");
	const [markers, setMarkers] = useState<AnchorEntry[]>([]);
	useLayoutEffect(() => {
		const body = bodyRef.current;
		if (!body) return;
		const update = () => setMarkers(collectGutterMarkers(body));
		update();
		return observePreviewAnchorChanges(body, update).dispose;
	}, [bodyRef]);
	return (
		<div className={classes.gutter}>
			{markers.map(({ line, endLine = line, top, height }, index) => {
				const start = line + 1;
				const end = endLine + 1;
				const gap = (markers[index + 1]?.top ?? Infinity) - top;
				return (
					<button
						key={start}
						type="button"
						style={{ top, height: Math.min(gap, Math.max(16, Math.min(32, height))) }}
						data-source-line={start}
						data-range={t(start === end ? "fileEditor.markdownLine" : "fileEditor.markdownRange", {
							start,
							end,
						})}
						aria-label={t("fileEditor.goToSourceLine", { start })}
						onClick={() => onJump(start)}
					/>
				);
			})}
		</div>
	);
}
