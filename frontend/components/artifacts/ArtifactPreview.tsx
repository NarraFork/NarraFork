import { loadBuiltinRuntime } from "@frontend/components/gen-ui/builtin-runtime";
import {
	createIsolatedAppShell,
	readPreviewTheme,
} from "@frontend/components/gen-ui/preview-shell";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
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
import { ARTIFACT_FILE_BYTES, type ArtifactContent, isInlineArtifactMime } from "@shared/artifacts";
import { parseUiMarkup } from "@shared/gen-ui-markup";
import { SHARE_TEXT_MAX_BYTES } from "@shared/share-preview";
import { IconDownload } from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import classes from "./ArtifactPreview.module.css";

interface Reader {
	content(signal: AbortSignal): Promise<ArtifactContent>;
	download(signal: AbortSignal, budget?: number): Promise<Blob>;
	/** An address the browser can play or download by itself, for a file too big to hold here. */
	stream(signal: AbortSignal): Promise<string>;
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
		const mime = isInlineArtifactMime(content.mime) ? content.mime : null;
		const large = content.bytes > ARTIFACT_FILE_BYTES;
		const smallText =
			/^text\/(plain|markdown|csv)$/.test(content.mime) &&
			Number.isSafeInteger(content.bytes) &&
			content.bytes >= 0 &&
			content.bytes <= SHARE_TEXT_MAX_BYTES;
		const file =
			!large && (mime || smallText)
				? await reader.download(signal, smallText ? SHARE_TEXT_MAX_BYTES : undefined)
				: null;
		signal.throwIfAborted();
		const text = smallText && file ? await file.text() : null;
		// A remote-access page has no direct connection a media element could use.
		const stream = large && !REMOTE_BUILD ? await reader.stream(signal) : null;
		signal.throwIfAborted();
		return {
			kind: "file" as const,
			title: content.title,
			name: content.name,
			file,
			text,
			mime,
			stream,
			unreachable: large && REMOTE_BUILD,
			reader,
		};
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
	const { mime, file, text, name, stream } = preview;
	const [blobUrl, setBlobUrl] = useState<string | null>(null);
	// The browser may not know this codec, or the address may have been withdrawn.
	const [broken, setBroken] = useState(false);
	const fail = () => setBroken(true);
	const url = broken ? null : (stream ?? blobUrl);
	const [download, setDownload] = useState<"idle" | "pending" | "failed" | "unavailable">("idle");
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	const save = async () => {
		if (request.current) return;
		const controller = new AbortController();
		request.current = controller;
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
		setDownload("pending");
		try {
			const blob = file ?? (await preview.reader.download(signal));
			signal.throwIfAborted();
			saveBlobAsFile(blob.slice(0, blob.size, "application/octet-stream"), name);
			setDownload("idle");
		} catch (error) {
			if (!controller.signal.aborted) {
				setDownload(
					error instanceof PublicShareError && error.unavailable ? "unavailable" : "failed",
				);
			}
		} finally {
			request.current = null;
		}
	};
	useEffect(() => {
		if (!mime || !file) return;
		const value = URL.createObjectURL(file.slice(0, file.size, mime));
		setBlobUrl(value);
		return () => URL.revokeObjectURL(value);
	}, [file, mime]);
	const downloadControls = stream ? (
		// No `download` attribute: an expired address must show its error, not save it as the file.
		<Button
			component="a"
			href={`${stream}?download=1`}
			target="_blank"
			rel="noopener noreferrer"
			leftSection={<IconDownload size={18} />}
		>
			{t("download")}
		</Button>
	) : preview.unreachable ? null : (
		<>
			{(download === "failed" || download === "unavailable") && (
				<Text role="alert" c="red" size="sm">
					{t(download === "failed" ? "downloadFailed" : "unavailable")}
				</Text>
			)}
			<Button
				leftSection={<IconDownload size={18} />}
				loading={download === "pending"}
				onClick={() => void save()}
			>
				{t("download")}
			</Button>
		</>
	);
	if (url && mime === "application/pdf")
		return (
			<>
				{/* Never add `sandbox`: Chrome's PDF viewer refuses to run in a sandboxed frame. */}
				<iframe className={classes.frame} title={name} src={url} />
				<Group justify="center" p="xs">
					{downloadControls}
				</Group>
			</>
		);
	return (
		<ScrollArea type="auto" className={classes.frame}>
			<Stack align="center" p="md" className={classes.file}>
				{url && mime?.startsWith("image/") && (
					<img src={url} alt={name} className={classes.media} onError={fail} />
				)}
				{url && mime?.startsWith("audio/") && (
					<audio controls src={url} className={classes.media} onError={fail} />
				)}
				{url && mime?.startsWith("video/") && (
					<video controls src={url} className={classes.media} onError={fail} />
				)}
				{name !== preview.title && <Text size="sm">{name}</Text>}
				{(broken || (!file && !(stream && mime))) && (
					<Text size="sm">{t(preview.unreachable ? "remoteFile" : "noPreview")}</Text>
				)}
				{downloadControls}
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
	onLoad,
}: {
	reader: Reader;
	standalone?: boolean;
	allowProjectKit?: boolean;
	onLoad?: (title: string) => void;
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
				if (controller.signal.aborted) return;
				setPreview(result);
				onLoad?.(result.title);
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
	}, [reader, attempt, t, standalone, allowProjectKit, onLoad]);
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
