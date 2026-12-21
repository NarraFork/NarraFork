import { api } from "@frontend/lib/api";
import { type AuthSnapshot, getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { Button, Center, Loader, Stack, Text } from "@mantine/core";
import { readGenUiFileReference } from "@shared/gen-ui-files";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-public";
import { classifyToolDetail } from "@shared/pretext-layout/tool-detail";
import { isClearedToolOutput } from "@shared/storage-retention";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { PreviewWindowDescriptor } from "../window/panel-window";
import { type PreviewIdentity, previewIdentity, type PreviewTarget } from "./preview-target";
import { PreviewSurface } from "./PreviewSurface";

type PreviewResult = PreviewTarget | "unavailable" | "formEnded";

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Only the private tool-detail response supplies content. It is a ledger row, not a chat card. */
function resolvePreview(
	{ narratorId, toolUseId, toolCallId }: PreviewIdentity,
	value: unknown,
	fallbackTitle: string,
): PreviewResult {
	const row = record(value);
	const input = record(row?.inputJson);
	if (
		!row ||
		row.id !== toolCallId ||
		row.toolUseId !== toolUseId ||
		typeof row.narratorId !== "string" ||
		!row.narratorId ||
		row.toolName !== GEN_UI_TOOL_NAME ||
		row.isError ||
		row.publicSummary ||
		row.outputCleared ||
		row.payloadCleared ||
		isClearedToolOutput(row.outputJson) ||
		!input ||
		(input.action !== "render" &&
			input.action !== "show" &&
			input.action !== "create" &&
			input.action !== "request") ||
		(input.wait !== undefined && (input.action !== "render" || typeof input.wait !== "boolean"))
	)
		return "unavailable";

	const metadata = record(record(row.outputJson)?._metadata);
	const waiting = input.action === "render" && input.wait === true;
	// A terminal wait loses formToolUseId in the ordinary classifier. Never reinterpret
	// that card's submit() as a new message, including a window opened after submission.
	if (metadata?.genUiForm || (waiting && (row.status === "success" || row.status === "fail")))
		return "formEnded";
	if (row.errorMessage || (row.status !== "success" && row.status !== "running"))
		return "unavailable";
	// The route checks visibility in the *requested* narrator. A shared historical row
	// may retain another author, but that author can never supply a live form here.
	if (
		row.status === "running" &&
		(!waiting || row.narratorId !== narratorId || row.executionOriginToolCallId || row.completedAt)
	)
		return "unavailable";

	const body = classifyToolDetail({
		toolName: row.toolName,
		toolUseId,
		toolCallId,
		category: "generic",
		status: row.status,
		inputJson: input,
		outputJson: row.outputJson,
		metadata,
	})?.sections[0]?.body;
	if (
		body?.kind !== "gen-ui" ||
		body.publicSummary ||
		body.formToolUseId !== (waiting ? toolUseId : undefined)
	)
		return "unavailable";
	const identity = { narratorId, toolUseId, toolCallId, formToolUseId: body.formToolUseId };
	if (input.action === "request") {
		if (
			row.status !== "success" ||
			row.narratorId !== narratorId ||
			row.executionOriginToolCallId ||
			!body.requestId
		)
			return "unavailable";
		return { ...identity, kind: "request", requestId: body.requestId, title: fallbackTitle };
	}
	if (body.text !== undefined) {
		if (
			input.action !== "render" ||
			input.path !== undefined ||
			input.source !== body.text ||
			!body.text ||
			body.text.length > UI_MARKUP_LIMITS.sourceChars
		)
			return "unavailable";
		return {
			...identity,
			kind: "inline",
			title: body.title || fallbackTitle,
			source: body.text,
			live: body.live === true,
			runtime: body.runtime,
		};
	}
	if (!body.file || body.file.toolUseId !== toolUseId || body.file.toolCallId !== toolCallId)
		return "unavailable";
	// The classifier substitutes the visible PK for COW and synthesizes a provisional
	// render({path}) card. For settled files first validate the original host reference.
	let file = body.file;
	if (row.status === "success") {
		const stored = readGenUiFileReference(metadata?.genUi);
		if (
			!stored ||
			stored.toolUseId !== toolUseId ||
			(stored.toolCallId !== toolCallId && stored.toolCallId !== row.executionOriginToolCallId)
		)
			return "unavailable";
		file = { ...stored, toolCallId };
	}
	return { ...identity, kind: "file", title: body.title || file.title || fallbackTitle, file };
}

const closeWindow = () => window.close();

export function PreviewWindow({ descriptor }: { descriptor: PreviewWindowDescriptor }) {
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const [generation] = useState(auth.generation);
	const [attempt, setAttempt] = useState(0);
	if (!auth.hasToken || auth.generation !== generation) return null;
	// The outer layout may already be showing a cached user while /auth/me is pending.
	if (!auth.userId)
		return (
			<Center h="100%">
				<Loader size="sm" />
			</Center>
		);
	return (
		<AuthorizedPreview
			key={`${previewIdentity(descriptor)}:${attempt}`}
			descriptor={descriptor}
			auth={auth}
			retry={() => setAttempt((current) => current + 1)}
		/>
	);
}

function AuthorizedPreview({
	descriptor,
	auth,
	retry,
}: {
	descriptor: PreviewWindowDescriptor;
	auth: AuthSnapshot;
	retry: () => void;
}) {
	const { t } = useTranslation("narrator");
	const [owner] = useState(auth);
	const [result, setResult] = useState<PreviewResult | null>(null);
	const { narratorId, toolUseId, toolCallId } = descriptor;
	const fallbackTitle = t("genUi.title");
	useEffect(() => {
		if (auth !== owner || getAuthSnapshot() !== owner) return;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
		void api
			.getToolCallDetail(narratorId, toolUseId, { toolCallId }, signal)
			.then((row: unknown) => {
				signal.throwIfAborted();
				if (getAuthSnapshot() === owner)
					setResult(resolvePreview({ narratorId, toolUseId, toolCallId }, row, fallbackTitle));
			})
			.catch(() => {
				if (!controller.signal.aborted && getAuthSnapshot() === owner) setResult("unavailable");
			});
		return () => controller.abort();
	}, [auth, owner, narratorId, toolUseId, toolCallId, fallbackTitle]);

	if (auth !== owner) return null;
	if (!result)
		return (
			<Center h="100%">
				<Loader size="sm" />
			</Center>
		);
	if (typeof result === "string") {
		return (
			<Center h="100%">
				<Stack align="center" gap="xs">
					<Text role="alert">
						{t(result === "formEnded" ? "genUi.formEnded" : "genUi.unavailable")}
					</Text>
					{result === "unavailable" && <Button onClick={retry}>{t("genUi.reload")}</Button>}
				</Stack>
			</Center>
		);
	}
	return <PreviewSurface target={result} standalone onClose={closeWindow} />;
}
