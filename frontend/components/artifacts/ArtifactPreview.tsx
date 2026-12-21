import { loadBuiltinRuntime } from "@frontend/components/gen-ui/builtin-runtime";
import {
	createIsolatedAppShell,
	readPreviewTheme,
} from "@frontend/components/gen-ui/preview-shell";
import { saveBlobAsFile } from "@frontend/lib/file-download";
import { PublicShareError } from "@frontend/lib/public-share-api";
import {
	Alert,
	Button,
	Center,
	Divider,
	Group,
	ScrollArea,
	Skeleton,
	Stack,
	Text,
	Title,
} from "@mantine/core";
import type { ArtifactContent } from "@shared/artifacts";
import { parseUiMarkup } from "@shared/gen-ui-markup";
import { IconDownload } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import classes from "./ArtifactPreview.module.css";

interface Reader {
	content(signal: AbortSignal): Promise<ArtifactContent>;
	download(signal: AbortSignal): Promise<Blob>;
}

/** Files never become an HTML or SVG document on the app's origin. */
export function previewMediaType(mime: string) {
	return /^(?:image\/(?:png|gif|jpeg|webp|avif)|video\/(?:mp4|webm|ogg)|audio\/(?:mpeg|wav|ogg|mp4|webm))$/.test(
		mime,
	)
		? mime
		: null;
}

class PrivateKitError extends Error {}

async function loadPreview(
	reader: Reader,
	signal: AbortSignal,
	failed: string,
	allowProjectKit: boolean,
) {
	const content = await reader.content(signal);
	signal.throwIfAborted();
	if (content.kind === "file") {
		const file = await reader.download(signal);
		const mime = previewMediaType(content.mime);
		const text =
			/^text\/(plain|markdown|csv)$/.test(content.mime) && file.size <= 512 * 1024
				? await file.text()
				: null;
		return { kind: "file" as const, title: content.title, name: content.name, file, text, mime };
	}
	if (content.kit && !allowProjectKit) throw new PrivateKitError();
	const runtime = content.kit
		? { runtimeJs: content.kit.js, runtimeCss: content.kit.css }
		: await loadBuiltinRuntime(signal);
	signal.throwIfAborted();
	const srcDoc = createIsolatedAppShell(
		content.kind === "app" ? { ...runtime, js: content.js, css: content.css } : runtime,
		readPreviewTheme(),
		failed,
		{ mode: content.kind, interactive: false, kit: !!content.kit },
	);
	const nodes =
		content.kind === "markup" ? parseUiMarkup(content.source, { complete: true }).nodes : null;
	return { kind: "canvas" as const, title: content.title, srcDoc, nodes };
}

type Preview = Awaited<ReturnType<typeof loadPreview>>;

function FileView({ preview }: { preview: Extract<Preview, { kind: "file" }> }) {
	const { t } = useTranslation("artifacts");
	const { mime, file, text, name } = preview;
	const [url, setUrl] = useState<string | null>(null);
	useEffect(() => {
		if (!mime) return;
		const value = URL.createObjectURL(file.slice(0, file.size, mime));
		setUrl(value);
		return () => URL.revokeObjectURL(value);
	}, [file, mime]);
	return (
		<ScrollArea type="auto" className={classes.frame}>
			<Stack align="center" p="md" className={classes.file}>
				{url && mime?.startsWith("image/") && (
					<img src={url} alt={name} className={classes.media} />
				)}
				{url && mime?.startsWith("audio/") && (
					<audio controls src={url} className={classes.media} />
				)}
				{url && mime?.startsWith("video/") && (
					<video controls src={url} className={classes.media} />
				)}
				{name !== preview.title && <Text size="sm">{name}</Text>}
				<Button
					leftSection={<IconDownload size={18} />}
					onClick={() => saveBlobAsFile(file.slice(0, file.size, "application/octet-stream"), name)}
				>
					{t("download")}
				</Button>
				{text !== null && (
					<Text size="sm" className={classes.text}>
						{text}
					</Text>
				)}
			</Stack>
		</ScrollArea>
	);
}

/** The reader owns the grant. No query cache, event bridge, host actions or persisted drafts. */
export function ArtifactPreview({
	reader,
	standalone = false,
	allowProjectKit = false,
}: {
	reader: Reader;
	standalone?: boolean;
	allowProjectKit?: boolean;
}) {
	const { t } = useTranslation("artifacts");
	const [attempt, setAttempt] = useState(0);
	const [preview, setPreview] = useState<Preview>();
	const [error, setError] = useState<string>();
	useEffect(() => {
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
		setError(undefined);
		setPreview(undefined);
		void loadPreview(reader, signal, t("renderFailed"), !standalone && allowProjectKit).then(
			(result) => {
				if (!controller.signal.aborted) setPreview(result);
			},
			(reason) => {
				if (controller.signal.aborted) return;
				if (reason instanceof PrivateKitError || reason?.data?.code === "ARTIFACT_PRIVATE_KIT") {
					setError(t("sharedKit"));
				} else if (reason instanceof PublicShareError && reason.unavailable) {
					setError(t("unavailable"));
				} else setError(t("loadFailed"));
			},
		);
		return () => controller.abort();
	}, [reader, attempt, t, standalone, allowProjectKit]);
	return (
		<div className={standalone ? classes.page : classes.preview}>
			{error ? (
				<Center className={classes.frame}>
					<Alert variant="default" color="red" title={error}>
						<Button variant="default" onClick={() => setAttempt(attempt + 1)}>
							{t("retry")}
						</Button>
					</Alert>
				</Center>
			) : !preview ? (
				<Stack p="md" aria-busy="true" aria-label={t("loading")}>
					<Skeleton h={24} w="45%" />
					<Skeleton h={180} />
				</Stack>
			) : (
				<>
					{standalone && (
						<>
							<Group px="md" py="xs" wrap="nowrap">
								<Title
									order={1}
									size="h4"
									c="var(--mantine-color-bright)"
									lineClamp={2}
									className={classes.file}
								>
									{preview.title}
								</Title>
							</Group>
							<Divider />
						</>
					)}
					{preview.kind === "file" ? (
						<FileView preview={preview} />
					) : (
						<iframe
							className={classes.frame}
							sandbox="allow-scripts"
							referrerPolicy="no-referrer"
							title={preview.title}
							srcDoc={preview.srcDoc}
							onLoad={(event) => {
								if (preview.nodes)
									event.currentTarget.contentWindow?.postMessage(
										{ type: "narrafork:ui-tree", nodes: preview.nodes },
										"*",
									);
							}}
						/>
					)}
				</>
			)}
		</div>
	);
}
