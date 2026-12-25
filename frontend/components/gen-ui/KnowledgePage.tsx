import { Alert, Stack } from "@mantine/core";
import { GEN_UI_ENTRY, type GenUiFileReference } from "@shared/gen-ui-files";
import { localFileDirectory } from "@shared/markdown-file-path";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { FilePreview } from "./FilePreview";
import { createIsolatedHtmlPage } from "./preview-shell";
import { previewFrameStyle } from "./PreviewViewport";

const ignore = () => {};

/** A page that a knowledge/ text links to. Display only: it cannot act on the conversation. */
export function KnowledgePage({
	kind,
	html,
	filePath,
	deviceId,
	narratorId,
}: {
	kind: "canvas" | "html";
	/** The editor's current text. A canvas is built from the saved files instead. */
	html: string;
	filePath: string;
	deviceId: string;
	narratorId?: string;
}) {
	return (
		<Stack h="100%" gap={0} data-knowledge-page={kind}>
			{kind === "html" ? (
				<HtmlPage html={html} title={filePath} />
			) : (
				narratorId && <CanvasPage filePath={filePath} deviceId={deviceId} narratorId={narratorId} />
			)}
		</Stack>
	);
}

function CanvasPage({
	filePath,
	deviceId,
	narratorId,
}: {
	filePath: string;
	deviceId: string;
	narratorId: string;
}) {
	const reload = useRef<() => void>(null);
	const file = useMemo<GenUiFileReference>(() => {
		const directory = localFileDirectory(filePath);
		return {
			version: 1,
			previewOnly: true,
			knowledge: true,
			toolUseId: "",
			toolCallId: "",
			deviceId,
			workspaceKey: "",
			cwd: "",
			directory,
			entry: GEN_UI_ENTRY,
			title: directory,
		};
	}, [filePath, deviceId]);
	return <FilePreview narratorId={narratorId} file={file} reloadRef={reload} onLimited={ignore} />;
}

function HtmlPage({ html, title }: { html: string; title: string }) {
	const { t } = useTranslation("narrator");
	const frame = useRef<HTMLIFrameElement>(null);
	const srcDoc = useMemo(() => createIsolatedHtmlPage(html), [html]);
	const [left, setLeft] = useState<string | null>(null);
	useEffect(() => {
		const onMessage = (event: MessageEvent) => {
			if (
				event.source === frame.current?.contentWindow &&
				event.data?.type === "narrafork:preview-left"
			)
				setLeft(srcDoc);
		};
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [srcDoc]);
	if (left === srcDoc)
		return (
			<Alert variant="default" color="yellow">
				{t("genUi.navigationStopped")}
			</Alert>
		);
	return (
		<iframe
			ref={frame}
			title={title}
			sandbox="allow-scripts"
			referrerPolicy="no-referrer"
			srcDoc={srcDoc}
			style={previewFrameStyle}
		/>
	);
}
