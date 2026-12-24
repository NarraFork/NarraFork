import type { ExecutionTargetIdentity } from "@frontend/lib/api/types";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import {
	GEN_UI_DIRECTORY,
	type GenUiFileReference,
	KNOWLEDGE_DIRECTORY,
	readGenUiFileReference,
} from "@shared/gen-ui-files";
import { GEN_UI_TOOL_NAME } from "@shared/gen-ui-tool-policy";

type PreviewFile = Pick<
	GenUiFileReference,
	"canvasId" | "directory" | "deviceId" | "cwd" | "toolCallId" | "knowledge"
>;

function sameCanvas(file: PreviewFile, next: PreviewFile) {
	if (file.canvasId || next.canvasId) return file.canvasId === next.canvasId;
	return file.deviceId === next.deviceId && file.directory === next.directory;
}

// A second show has a new ledger ID. This index is never used to authorize a preview.
const openPanels = new Set<{ narratorId: string; file: GenUiFileReference }>();
export function trackCanvasPanel(narratorId: string, file: GenUiFileReference) {
	const panel = { narratorId, file };
	openPanels.add(panel);
	return () => {
		openPanels.delete(panel);
	};
}

export function isCanvasOpen(narratorId: string, file: GenUiFileReference) {
	for (const entry of openPanels) {
		if ((file.canvasId || entry.narratorId === narratorId) && sameCanvas(file, entry.file))
			return true;
	}
	return false;
}

/** Workspace hints are worktree-relative, while the authorized reference is absolute.
 * Treat a directory rename/deletion and kit edits as changes too. */
function touchesApp(frame: Record<string, unknown>, { directory, knowledge }: PreviewFile) {
	// Local history is disabled: every mutation sends an anonymous empty tree hint.
	// Use the targeted write/canvas events instead, but keep real overflow and legacy hints.
	if (frame.truncated === true)
		return frame.toolUseId !== "" || (Array.isArray(frame.changes) && frame.changes.length > 0);
	if (!Array.isArray(frame.changes)) return false;
	const normalized = directory.replaceAll("\\", "/").replace(/\/$/, "");
	const app = knowledge
		? normalized.slice(normalized.lastIndexOf(`/${KNOWLEDGE_DIRECTORY}/`) + 1)
		: `${GEN_UI_DIRECTORY}/${normalized.split("/").at(-1)}`;
	const kit = `${GEN_UI_DIRECTORY}/kit`;
	return frame.changes.some((change) => {
		if (typeof change?.path !== "string") return false;
		const path = change.path.replaceAll("\\", "/").replace(/^\.\//, "");
		return (
			path === GEN_UI_DIRECTORY ||
			(knowledge && app.startsWith(`${path}/`)) ||
			path === app ||
			path.startsWith(`${app}/`) ||
			path === kit ||
			path.startsWith(`${kit}/`)
		);
	});
}

/** Unlike tree deltas, the executor reports a normalized absolute path. Match the
 * actual target (including redirects), not model input or a directory basename. */
function writesApp(file: PreviewFile, target?: ExecutionTargetIdentity) {
	if (target?.deviceId !== file.deviceId || target.pathFlavor === "spec") return false;
	const path = target.canonicalPath ?? target.lexicalPath ?? target.resolvedFilePath;
	if (typeof path !== "string") return false;
	const windows =
		target.pathFlavor === "windows" || (!target.pathFlavor && /^[a-z]:[\\/]/i.test(file.cwd));
	const key = (value: string) => (windows ? value.replaceAll("\\", "/").toLowerCase() : value);
	const directory = key(file.directory).replace(/\/$/, "");
	const app = directory.startsWith(`${GEN_UI_DIRECTORY}/`)
		? `${key(file.cwd).replace(/\/$/, "")}/${directory}`
		: directory;
	const kit = `${app.slice(0, app.lastIndexOf("/"))}/kit`;
	const written = key(path);
	return written.startsWith(`${app}/`) || written.startsWith(`${kit}/`);
}

export const PREVIEW_DEBOUNCE_MS = 350;

/** Never poll. Keep the frame mounted while hidden, but gate even the initial
 * build on the host panel, document and viewport. A denial bypasses all gates. */
export function watchPreviewUpdates(
	narratorId: string,
	file: PreviewFile,
	view: HTMLElement | null,
	refresh: (signal: AbortSignal) => Promise<void>,
	clear: (denied: boolean) => void,
) {
	let stopped = false;
	let started = false;
	let panelVisible = false;
	let intersecting = !view || typeof IntersectionObserver === "undefined";
	let dirtySince: number | undefined = Date.now();
	let running: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const visible = () => panelVisible && intersecting && document.visibilityState !== "hidden";
	const cancel = () => {
		clearTimeout(timer);
		running?.abort();
		running = undefined;
	};
	const schedule = () => {
		clearTimeout(timer);
		if (stopped) return;
		if (!visible()) {
			if (running) {
				cancel();
				dirtySince ??= Date.now();
			}
			return;
		}
		if (dirtySince === undefined || running) return;
		if (!started) return run();
		// A continuous stream of writes must not starve the trailing refresh.
		const delay = Math.min(PREVIEW_DEBOUNCE_MS, Math.max(0, dirtySince + 1500 - Date.now()));
		timer = setTimeout(() => {
			if (visible()) run();
		}, delay);
	};
	const run = () => {
		started = true;
		dirtySince = undefined;
		const controller = new AbortController();
		running = controller;
		void refresh(controller.signal).finally(() => {
			if (running !== controller) return;
			running = undefined;
			schedule();
		});
	};
	const invalidate = () => {
		dirtySince ??= Date.now();
		schedule();
	};
	const observer =
		view && typeof IntersectionObserver !== "undefined"
			? new IntersectionObserver((entries) => {
					intersecting = entries.at(-1)?.isIntersecting === true;
					schedule();
				})
			: undefined;
	if (view) observer?.observe(view);
	document.addEventListener("visibilitychange", schedule);
	// A separate window may not have any chat mounted. Subscribe to the source
	// only; the server routes cross-session edits to this same private channel.
	const subscription = narratorWSManager.subscribe([narratorId], { kind: "list" });
	const listener = narratorWSManager.addListener(
		{
			narratorIds: [narratorId],
			types: [
				"canvas_changed",
				"workspace_paths_changed",
				"tool_completed",
				"workspace_context_changed",
				"permission_policy_changed",
				"narrator_access_changed",
				"project_access_changed",
				"subscribe_denied",
			],
		},
		(frame) => {
			if (stopped || (frame.narratorId !== narratorId && frame.type !== "project_access_changed"))
				return;
			switch (frame.type) {
				case "subscribe_denied":
					stopped = true;
					cancel();
					clear(true);
					return;
				case "narrator_access_changed":
				case "project_access_changed":
				case "permission_policy_changed":
				case "workspace_context_changed":
					cancel();
					clear(false);
					break;
				case "canvas_changed":
					if (
						frame.canvasId === undefined
							? frame.toolCallId !== file.toolCallId
							: frame.canvasId !== file.canvasId
					)
						return;
					break;
				case "workspace_paths_changed":
					if (!touchesApp(frame, file)) return;
					break;
				case "tool_completed": {
					if (frame.parentToolUseId || frame.status !== "success") return;
					const metadata = frame.metadata as Record<string, unknown> | undefined;
					if (frame.toolName === GEN_UI_TOOL_NAME) {
						const next = readGenUiFileReference(metadata?.genUi);
						if (!next || next.toolCallId === file.toolCallId || !sameCanvas(file, next)) return;
					} else if (
						!["Write", "Edit", "StructSed"].includes(String(frame.toolName)) ||
						metadata?.dryRun === true ||
						!writesApp(file, metadata?.executionTarget as ExecutionTargetIdentity | undefined)
					)
						return;
					break;
				}
				default:
					return;
			}
			invalidate();
		},
	);
	const offConnection = narratorWSManager.onConnectionChange((connected, reconnect) => {
		if (connected && reconnect) invalidate();
	});
	return {
		setPanelVisible(value: boolean) {
			if (panelVisible === value) return;
			panelVisible = value;
			schedule();
		},
		stop() {
			stopped = true;
			cancel();
			observer?.disconnect();
			document.removeEventListener("visibilitychange", schedule);
			offConnection();
			narratorWSManager.removeListener(listener);
			narratorWSManager.unsubscribe(subscription);
		},
	};
}
