import {
	CanvasIdentityChanged,
	loadGenUiPreview,
	type PreviewBundle,
} from "@frontend/components/gen-ui/preview-loader";
import { watchPreviewUpdates } from "@frontend/components/gen-ui/preview-updates";
import { useNarratorPanelVisible } from "@frontend/components/narrator/narrator-panel-visibility";
import { getAuthSnapshot, subscribeAuth } from "@frontend/lib/api/client";
import { GEN_UI_FILE_LIMITS, type GenUiFileReference } from "@shared/gen-ui-files";
import {
	type RefObject,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";

/** Retain the last good build only in this mounted view, never in history or query caches. */
export function useGenUI(
	narratorId: string,
	file: GenUiFileReference,
	view?: RefObject<HTMLElement | null>,
) {
	const { t } = useTranslation("narrator");
	const auth = useSyncExternalStore(subscribeAuth, getAuthSnapshot, getAuthSnapshot);
	const [generation] = useState(auth.generation);
	const authorized = auth.hasToken && auth.generation === generation;
	const visible = useNarratorPanelVisible();
	const watcher = useRef<ReturnType<typeof watchPreviewUpdates> | null>(null);
	const [revision, setRevision] = useState(0);
	const [attempt, setAttempt] = useState(0);
	const { canvasId, toolUseId, toolCallId, directory, deviceId, cwd, knowledge } = file;
	// A panel can follow a new receipt without remounting. Never pair the prior
	// bundle (or its action version) with a different authorization source.
	const source = useMemo(
		() => ({ narratorId, canvasId, toolUseId, toolCallId, directory, deviceId, cwd, knowledge }),
		[narratorId, canvasId, toolUseId, toolCallId, directory, deviceId, cwd, knowledge],
	);
	const [result, setResult] = useState<{
		source: typeof source;
		bundle?: PreviewBundle;
		error?: Error;
		denied?: boolean;
	} | null>(null);
	const reload = useCallback(() => {
		setResult(null);
		setAttempt((value) => value + 1);
	}, []);
	useLayoutEffect(() => {
		setResult(null);
		if (!authorized) return;
		let previous: PreviewBundle | undefined;
		watcher.current = watchPreviewUpdates(
			source.narratorId,
			source,
			view?.current ?? null,
			async (signal) => {
				const current = () => !signal.aborted && generation === getAuthSnapshot().generation;
				if (!current()) return;
				const timeout = new AbortController();
				const timer = setTimeout(() => {
					timeout.abort();
					if (!current()) return;
					previous = undefined;
					setResult({ source, error: new Error("Preview build timed out") });
				}, GEN_UI_FILE_LIMITS.timeoutMs + 5_000);
				try {
					const next = await loadGenUiPreview(
						source.narratorId,
						source,
						AbortSignal.any([signal, timeout.signal]),
						previous,
					);
					if (!current() || timeout.signal.aborted || next === previous) return;
					previous = next;
					setResult({ source, bundle: next });
					setRevision((value) => value + 1);
				} catch (reason: unknown) {
					if (!current() || timeout.signal.aborted) return;
					previous = undefined;
					setResult({
						source,
						error: reason instanceof Error ? reason : new Error("Preview build failed"),
					});
				} finally {
					clearTimeout(timer);
				}
			},
			(denied) => {
				previous = undefined;
				setResult(denied ? { source, denied } : null);
			},
		);
		return () => {
			watcher.current?.stop();
			watcher.current = null;
		};
	}, [authorized, generation, source, view, attempt]);
	// Host visibility (including visibility:hidden floating previews) can change
	// independently of this view's geometry. Keep its WS and iframe state intact.
	useLayoutEffect(() => {
		watcher.current?.setPanelVisible(visible);
	});
	const current = authorized && result?.source === source ? result : null;
	const error =
		current?.denied || !authorized
			? t("access.denied")
			: current?.error instanceof CanvasIdentityChanged
				? t("genUi.identityChanged")
				: (current?.error?.message ?? null);
	return { bundle: current?.bundle ?? null, error, reload, revision };
}
