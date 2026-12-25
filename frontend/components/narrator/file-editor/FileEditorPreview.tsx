import { Box, Center, Loader, Text } from "@mantine/core";
import { knowledgePageKind } from "@shared/gen-ui-files";
import { localFileDirectory } from "@shared/markdown-file-path";
import { lazy, Suspense, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { FileReferenceScopeProvider } from "../composer/FileReferenceScope";
import type { FileViewerMode } from "../file-viewer/file-viewer-modes";
import {
	detectStructuredFormat,
	isStructuredParseError,
	parseStructured,
} from "../file-viewer/structured-parse";
import { MarkdownLineGutter } from "./MarkdownLineGutter";
import classes from "./MarkdownLineGutter.module.css";

const MarkdownContent = lazy(() =>
	import("../markdown/MarkdownContent").then((m) => ({ default: m.MarkdownContent })),
);
const StructuredNodeTree = lazy(() =>
	import("../file-viewer/StructuredNodeTree").then((m) => ({ default: m.StructuredNodeTree })),
);

const KnowledgePage = lazy(() =>
	import("@frontend/components/gen-ui/KnowledgePage").then((m) => ({ default: m.KnowledgePage })),
);

/** Preview work must remain bounded even when an unsaved buffer grows beyond the read cap. */
export const MAX_EDITOR_PREVIEW_CHARS = 1024 * 1024;

/** Only mounted when requested: no parsing/rendering cost on the typing path. */
export function FileEditorPreview({
	text,
	mode,
	filePath,
	deviceId,
	narratorId,
	withSourceLines,
	onSourceLineClick,
}: {
	text: string;
	mode: Exclude<FileViewerMode, "raw">;
	filePath: string;
	deviceId: string;
	narratorId?: string;
	/** Stamp `data-line` anchors: split scroll sync, line jumps and mode-switch positions. */
	withSourceLines?: boolean;
	onSourceLineClick?: (line: number) => void;
}) {
	const { t } = useTranslation("narrator");
	const bodyRef = useRef<HTMLDivElement>(null);
	const tooLarge = text.length > MAX_EDITOR_PREVIEW_CHARS;
	const format = mode === "node" ? detectStructuredFormat(filePath) : null;
	const page = mode === "preview" ? knowledgePageKind(filePath) : null;
	const parsed = useMemo(
		() => (format && !tooLarge ? parseStructured(text, format) : null),
		[format, text, tooLarge],
	);
	const scope = useMemo(() => {
		const directory = localFileDirectory(filePath);
		return { narratorId, context: directory === "." ? null : { deviceId, cwd: directory } };
	}, [deviceId, filePath, narratorId]);
	if (tooLarge)
		return (
			<Text size="sm" c="dimmed" p="xs">
				{t("fileEditor.previewTooLarge")}
			</Text>
		);
	if (mode === "node" && (!parsed || isStructuredParseError(parsed))) {
		return (
			<Text size="sm" c="orange" p="xs" role="status">
				{t("fileEditor.previewParseFailed", { format })}
			</Text>
		);
	}
	return (
		<FileReferenceScopeProvider value={scope}>
			<Suspense
				fallback={
					<Center p="md">
						<Loader size="sm" />
					</Center>
				}
			>
				{page ? (
					<KnowledgePage
						kind={page}
						html={text}
						filePath={filePath}
						deviceId={deviceId}
						narratorId={narratorId}
					/>
				) : mode === "preview" ? (
					<Box p="xs">
						<div className={onSourceLineClick ? classes.numbered : undefined}>
							<div ref={bodyRef} style={{ display: "flow-root" }}>
								<MarkdownContent text={text} sourceLines={withSourceLines} />
							</div>
							{onSourceLineClick && (
								<MarkdownLineGutter bodyRef={bodyRef} onJump={onSourceLineClick} />
							)}
						</div>
					</Box>
				) : parsed && !isStructuredParseError(parsed) ? (
					<>
						<StructuredNodeTree nodes={parsed.nodes} />
						{parsed.truncated && (
							<Text size="xs" c="yellow" p="xs">
								{t("fileViewer.nodesTruncated")}
							</Text>
						)}
					</>
				) : null}
			</Suspense>
		</FileReferenceScopeProvider>
	);
}
