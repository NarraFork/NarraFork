import { getAuthSnapshot, request } from "@frontend/lib/api/client";
import { getAppBase } from "@frontend/lib/base-path";
import { REMOTE_BUILD } from "@frontend/lib/build-target";
import { notifications } from "@mantine/notifications";
import {
	canvasHref,
	type CanvasLink,
	type CanvasRef,
	isCanvasId,
	isCanvasNarratorId,
	isCanvasRef,
	parseCanvasHref,
} from "@shared/canvas";
import { useRouter } from "@tanstack/react-router";
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { CanvasView } from "./preview-target";

export interface CanvasHost {
	narratorId: string;
	open: (link: CanvasLink, background?: boolean) => void;
	focus: () => void;
	ownsFocus?: () => boolean;
	refresh?: (source: CanvasRef) => boolean;
}

// Only an interactive chat provides this context. Markdown in a shared transcript
// must stay inert even if the viewer has another chat open in the same document.
export const CanvasHostContext = createContext<CanvasHost | null>(null);
export const CanvasRouteContext = createContext<{ narratorId: string; href: string } | null>(null);

// The task center and dock resources are siblings, not descendants, of the chat.
// Keep only mounted handles; a cold route hands off via CanvasRouteContext instead.
const hosts = new Set<CanvasHost>();
function mountedHost(narratorId: string) {
	let match: CanvasHost | undefined;
	for (const host of hosts) {
		if (host.narratorId !== narratorId) continue;
		if (host.ownsFocus?.()) return host;
		match ??= host;
	}
	return match;
}

export function useCanvasHost(host: CanvasHost | null) {
	const route = useContext(CanvasRouteContext);
	const router = useRouter({ warn: false });
	const handled = useRef<string | null>(null);
	useLayoutEffect(() => {
		if (!host) return;
		hosts.add(host);
		return () => {
			hosts.delete(host);
		};
	}, [host]);
	useEffect(() => {
		if (!route) {
			handled.current = null;
			return;
		}
		if (!host || host.narratorId !== route.narratorId || handled.current === route.href) return;
		const link = parseCanvasHref(route.href);
		if (!link) return;
		handled.current = route.href;
		host.open(link);
		// Consume once so Back, a drawer close, and workspace layout changes cannot replay it.
		void router?.navigate({
			to: "/narrators/$narratorId",
			params: { narratorId: host.narratorId },
			search: (previous) => ({ ...previous, canvas: undefined }),
			hash: true,
			state: true,
			replace: true,
		});
	}, [host, route, router]);
}

export function canvasBrowserHref(narratorId: string, link: CanvasLink) {
	const query = new URLSearchParams({ canvas: canvasHref(link), view: "monitor" });
	return `${getAppBase()}narrators/${encodeURIComponent(narratorId)}?${query}`;
}

/** Resolve for the current login. Neither a saved row nor the resolver grants cross-chat access. */
export async function resolveCanvasSource(
	canvasId: string,
	signal: AbortSignal,
): Promise<CanvasRef> {
	const { canvas } = await request<{ canvas: unknown }>(
		`/artifacts/${encodeURIComponent(canvasId)}/canvas`,
		{ signal, cache: "no-store", redirect: "error", maxResponseBytes: 4096 },
	);
	if (!isCanvasRef(canvas) || canvas.canvasId !== canvasId)
		throw new Error("Invalid canvas source");
	const { narratorId, toolUseId, toolCallId } = canvas;
	return { canvasId, narratorId, toolUseId, toolCallId };
}

/** The view endpoint authorizes both directions and can promote an old three-part
 * link to its permanent ID. No guessed identity, including on transport failure. */
export async function resolveCanvasView(
	{
		canvasId,
		narratorId,
		toolUseId,
		toolCallId,
		conversationId = narratorId,
		targetNarratorId,
	}: CanvasRef & CanvasView,
	signal: AbortSignal,
) {
	const params = new URLSearchParams(
		canvasId ? { canvasId, conversationId } : { toolUseId, toolCallId, conversationId },
	);
	if (targetNarratorId) params.set("targetNarratorId", targetNarratorId);
	const result = await request<{ ok: boolean; canvasId?: string }>(
		`/narrators/${encodeURIComponent(narratorId)}/gen-ui/canvas-view?${params}`,
		{ signal, cache: "no-store", redirect: "error", maxResponseBytes: 4096 },
	);
	if (
		result.ok !== true ||
		(result.canvasId !== undefined &&
			(!isCanvasId(result.canvasId) || (canvasId && result.canvasId !== canvasId)))
	)
		throw new Error("Invalid canvas view");
	return result;
}

export function useOpenCanvas() {
	const local = useContext(CanvasHostContext);
	const router = useRouter({ warn: false });
	const { t } = useTranslation("narrator");
	const pending = useRef<AbortController | null>(null);
	useEffect(() => () => pending.current?.abort(), []);
	return useCallback(
		(ref: CanvasLink, options?: CanvasView & { background?: boolean }) => {
			if (REMOTE_BUILD || (!isCanvasRef(ref) && !isCanvasId(ref?.canvasId))) return;
			const conversationId =
				options?.conversationId ??
				local?.narratorId ??
				(isCanvasRef(ref) ? ref.narratorId : undefined);
			const targetNarratorId = options?.targetNarratorId ?? ref.targetNarratorId;
			const requestId = options?.requestId ?? ref.requestId;
			const assignmentVersion = options?.assignmentVersion ?? ref.assignmentVersion;
			if (conversationId !== undefined && !isCanvasNarratorId(conversationId)) return;
			if (targetNarratorId !== undefined && !isCanvasNarratorId(targetNarratorId)) return;
			if (
				(requestId !== undefined || assignmentVersion !== undefined) &&
				(!isCanvasId(requestId) ||
					!Number.isSafeInteger(assignmentVersion) ||
					!assignmentVersion ||
					assignmentVersion < 1)
			)
				return;
			const link = { ...ref, targetNarratorId, requestId, assignmentVersion };
			const open = (narratorId: string) => {
				const host = local?.narratorId === narratorId ? local : mountedHost(narratorId);
				if (host) return host.open(link, options?.background);
				if (options?.background) return;
				if (!router) return window.location.assign(canvasBrowserHref(narratorId, link));
				void router.navigate({
					to: "/narrators/$narratorId",
					params: { narratorId },
					search: { canvas: canvasHref(link), view: "monitor" },
				});
			};
			pending.current?.abort();
			if (conversationId) return open(conversationId);
			// Only a bare ID opened outside a conversation needs a destination lookup here.
			if (options?.background || !ref.canvasId) return;
			const owner = getAuthSnapshot();
			const controller = new AbortController();
			pending.current = controller;
			const current = () => !controller.signal.aborted && getAuthSnapshot() === owner;
			void resolveCanvasSource(
				ref.canvasId,
				AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
			)
				.then((source) => {
					if (current()) open(source.narratorId);
				})
				.catch(() => {
					if (current()) notifications.show({ color: "red", message: t("genUi.viewUnavailable") });
				});
		},
		[local, router, t],
	);
}

export function useViewConversation() {
	const router = useRouter({ warn: false });
	return useCallback(
		(narratorId: string) => {
			if (!isCanvasNarratorId(narratorId)) return;
			const host = mountedHost(narratorId);
			if (host) return host.focus();
			if (!router)
				return window.location.assign(
					`${getAppBase()}narrators/${encodeURIComponent(narratorId)}?view=monitor`,
				);
			void router.navigate({
				to: "/narrators/$narratorId",
				params: { narratorId },
				search: { view: "monitor" },
			});
		},
		[router],
	);
}
