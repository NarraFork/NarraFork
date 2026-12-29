import {
	type DragEndEvent,
	type DragMoveEvent,
	type DragStartEvent,
	KeyboardSensor,
	MouseSensor,
	TouchSensor,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import type { QueryClient } from "@tanstack/react-query";
import { type RefObject, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { invalidateNarratorGitIdentities } from "../../hooks/git-identity-query-keys";
import { type RecentTab, recentTabLiveNarratorId } from "../../hooks/recent-tabs-utils";
import {
	applyRecentTabsDeltaAndFollowUp,
	refreshRecentTabsLoadedWindow,
} from "../../hooks/useRecentTabs";
import { api } from "../../lib/api";
import {
	cancelDrag,
	endDrag,
	getPanelDrag,
	moveDrag,
	PANEL_DROP_PRIORITY,
	registerPanelDropTarget,
	startDragManual,
} from "../../lib/panel-drag";
import { isRecentTabsScopeCurrent, type RecentTabsScope } from "../../lib/recent-tabs-owner";
import {
	createRecentTabDragModel,
	type FolderViewOptions,
	planRecentTabDrop,
	projectRecentTabDragOrder,
	recentTabDragMeasuredRow,
	type RecentTabDragModel,
	type RecentTabDragPlan,
	recentTabDragSource,
} from "./recent-tab-drag-model";
import {
	type RecentTabDropRow,
	type RecentTabDropTarget,
	resolveRecentTabDropTarget,
	resolveRecentTabKeyboardDrop,
} from "./recent-tab-drop-target";
import { autoScrollAllowedForPointer } from "./recent-tabs-logic";

export interface UseRecentTabsDragOptions {
	scope: RecentTabsScope;
	/** Latest section tabs; project/narrator filtering belongs to the caller. */
	tabs: RecentTab[];
	/** How each folder is shown; decides which members are rows. */
	folderOptions: FolderViewOptions;
	containerRef: RefObject<HTMLElement | null>;
	qc: QueryClient;
	onError: () => void;
	/** Title for a folder created by dropping one tab onto another. */
	newFolderTitle: string;
	/** Title the server gets for that folder; defaults to `newFolderTitle`. */
	folderTitleFor?: (targetKey: string, sourceKey: string) => string;
	/** A drop made a folder: the caller asks for its name. */
	onFolderCreated?: (folderId: string) => void;
}

/** A drag is cancelled when its source changes shape under it (moved into a folder elsewhere, …). */
function sourceIdentity(entry: { kind: string; pinned: boolean; folderId?: string }) {
	return JSON.stringify([entry.kind, entry.pinned, entry.folderId]);
}

/** Pointer → target for an internal drag, null when outside the list. */
function resolveInternalDrop(
	model: RecentTabDragModel,
	sourceKey: string,
	rows: RecentTabDropRow[],
	pointer: { x: number; y: number },
	container: { left: number; right: number; top: number; bottom: number },
	pinDivider?: { top: number; bottom: number } | null,
): RecentTabDropTarget | null {
	if (
		pointer.x < container.left ||
		pointer.x > container.right ||
		pointer.y < container.top ||
		pointer.y > container.bottom
	) {
		return null;
	}
	return resolveRecentTabDropTarget(
		rows,
		pointer.y,
		recentTabDragSource(model, sourceKey),
		pinDivider,
	);
}

// A bounded submission includes serial moves and any required cache reconciliation.
const SUBMISSION_TIMEOUT_MS = 120_000;

function awaitSubmission<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise((resolve, reject) => {
		const onAbort = () => {
			signal.removeEventListener("abort", onAbort);
			reject(signal.reason ?? new Error("Recent tab reorder cancelled"));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
		// Attach both branches even after abort so late responses cannot cause unhandled rejection.
		operation.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener("abort", onAbort);
				reject(error);
			},
		);
	});
}
function eventPointer(event: Event): { x: number; y: number } | null {
	const pointer = event as MouseEvent | TouchEvent;
	if ("clientX" in pointer) return { x: pointer.clientX, y: pointer.clientY };
	const touch = pointer.touches?.[0] ?? pointer.changedTouches?.[0];
	return touch ? { x: touch.clientX, y: touch.clientY } : null;
}

export function useRecentTabsDrag(options: UseRecentTabsDragOptions) {
	const { scope, tabs, folderOptions } = options;
	const targetId = useId();
	const dropTaskRef = useRef<Promise<void> | null>(null);
	const [draggingId, setDraggingId] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	const [optimistic, setOptimistic] = useState<RecentTab[] | null>(null);
	const [indicator, setIndicator] = useState<{
		rows: RecentTabDropRow[];
		target: RecentTabDropTarget;
		containerTop: number;
	} | null>(null);
	const renderTabs = useMemo(() => projectRecentTabDragOrder(tabs, optimistic), [tabs, optimistic]);
	const model = useMemo(
		() => createRecentTabDragModel(renderTabs, folderOptions),
		[renderTabs, folderOptions],
	);
	const modelRef = useRef(model);
	modelRef.current = model;
	const optionsRef = useRef(options);
	optionsRef.current = options;
	const draggingRef = useRef(false);
	const pendingRef = useRef(false);
	const submissionRef = useRef<AbortController | null>(null);
	const activeRef = useRef<string | null>(null);
	const sourceIdentityRef = useRef<string | null>(null);
	const ownedRef = useRef<ReturnType<typeof getPanelDrag>>(null);
	const pointerRef = useRef<{ x: number; y: number } | null>(null);
	const originRef = useRef<{ x: number; y: number } | null>(null);
	const keyboardAnchorRef = useRef<string | null>(null);
	const capturedRef = useRef(false);
	const clickRef = useRef(false);
	const clickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const mountedRef = useRef(true);
	const indicatorFrameRef = useRef<number | null>(null);
	/** Removes the active sensor's listeners and release watchdog. */
	const stopWatchingRef = useRef<(() => void) | null>(null);

	const measureRows = useCallback((): RecentTabDropRow[] => {
		const container = optionsRef.current.containerRef.current;
		if (!container) return [];
		const result: RecentTabDropRow[] = [];
		for (const el of container.querySelectorAll<HTMLElement>("[data-tab-sort-id]")) {
			const rect = el.getBoundingClientRect();
			const row = recentTabDragMeasuredRow(
				modelRef.current,
				el.dataset.tabSortId ?? "",
				rect.top,
				rect.bottom,
			);
			if (row && rect.height > 0) result.push(row);
		}
		return result.sort((a, b) => a.top - b.top);
	}, []);

	const updateIndicator = useCallback(() => {
		const source = activeRef.current;
		const pointer = pointerRef.current;
		const el = optionsRef.current.containerRef.current;
		const anchor = keyboardAnchorRef.current;
		if (!source || !el) return;
		const rect = el.getBoundingClientRect();
		const rows = measureRows();
		const target = anchor
			? resolveRecentTabKeyboardDrop(rows, source, anchor)?.target
			: pointer &&
				resolveInternalDrop(
					modelRef.current,
					source,
					rows,
					pointer,
					rect,
					// The divider is not a sortable row; measure it separately for the pin zone.
					el.querySelector("[data-recent-tab-pin-divider]")?.getBoundingClientRect() ?? null,
				);
		// Only show what a release would actually do: dropping in place (or into the folder
		// the tab is already in) plans nothing, so it draws nothing.
		const next =
			target &&
			planRecentTabDrop(modelRef.current, source, target, optionsRef.current.newFolderTitle)
				? { rows, target, containerTop: rect.top }
				: null;
		setIndicator((previous) => {
			if (!previous || !next) return previous === next ? previous : next;
			if (
				previous.containerTop !== next.containerTop ||
				JSON.stringify(previous.target) !== JSON.stringify(next.target) ||
				previous.rows.length !== next.rows.length
			)
				return next;
			const unchanged = previous.rows.every((row, index) => {
				const other = next.rows[index];
				return (
					row.key === other.key &&
					row.top === other.top &&
					row.bottom === other.bottom &&
					row.pinned === other.pinned &&
					row.kind === other.kind &&
					row.folderId === other.folderId
				);
			});
			return unchanged ? previous : next;
		});
	}, [measureRows]);

	const scheduleIndicator = useCallback(() => {
		if (!activeRef.current || indicatorFrameRef.current !== null) return;
		indicatorFrameRef.current = requestAnimationFrame(() => {
			indicatorFrameRef.current = null;
			updateIndicator();
		});
	}, [updateIndicator]);

	const sensors = useSensors(
		useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
		useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 5 } }),
		useSensor(KeyboardSensor, {
			scrollBehavior: "auto",
			coordinateGetter(event, { currentCoordinates }) {
				const source = activeRef.current;
				const anchor = keyboardAnchorRef.current;
				if (!source || !anchor || (event.code !== "ArrowUp" && event.code !== "ArrowDown")) return;
				event.preventDefault();
				const step = event.code === "ArrowUp" ? -1 : 1;
				const next = resolveRecentTabKeyboardDrop(measureRows(), source, anchor, step);
				if (!next) return;
				// dnd-kit may scroll instead of emitting a move. The key, not its delta,
				// drives both the insertion line and the eventual submission.
				keyboardAnchorRef.current = next.row.key;
				scheduleIndicator();
				return { x: currentCoordinates.x, y: next.row.top };
			},
		}),
	);
	const clear = useCallback(() => {
		if (indicatorFrameRef.current !== null) {
			cancelAnimationFrame(indicatorFrameRef.current);
			indicatorFrameRef.current = null;
		}
		stopWatchingRef.current?.();
		stopWatchingRef.current = null;
		activeRef.current = null;
		sourceIdentityRef.current = null;
		draggingRef.current = false;
		pointerRef.current = null;
		originRef.current = null;
		keyboardAnchorRef.current = null;
		capturedRef.current = false;
		ownedRef.current = null;
		if (mountedRef.current) {
			setDraggingId(null);
			setIndicator(null);
		}
	}, []);
	const suppressClick = useCallback(() => {
		clickRef.current = true;
		if (clickTimerRef.current !== null) clearTimeout(clickTimerRef.current);
		clickTimerRef.current = setTimeout(() => {
			clickRef.current = false;
			clickTimerRef.current = null;
		}, 0);
	}, []);
	const onDragCancel = useCallback(() => {
		if (!activeRef.current) return;
		suppressClick();
		if (ownedRef.current && getPanelDrag() === ownedRef.current) cancelDrag();
		clear();
	}, [clear, suppressClick]);
	const onDragCancelRef = useRef(onDragCancel);
	onDragCancelRef.current = onDragCancel;

	useEffect(() => {
		if (!activeRef.current) return;
		const entry = model.entries.get(activeRef.current);
		if (!entry || sourceIdentity(entry) !== sourceIdentityRef.current) onDragCancel();
		else scheduleIndicator();
	}, [model, onDragCancel, scheduleIndicator]);

	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
			submissionRef.current?.abort();
			if (ownedRef.current && getPanelDrag() === ownedRef.current) cancelDrag();
			clear();
			if (clickTimerRef.current !== null) clearTimeout(clickTimerRef.current);
		};
	}, [clear]);

	/**
	 * @dnd-kit drops the end callback when the release arrives before it has committed the
	 * drag (`active`/translate still null in its sensor context): a quick click or double
	 * click that crossed the 5px threshold. onDragStart already ran, so without this the
	 * hook stays "dragging" — every mousemove keeps broadcasting the panel drag (drop
	 * previews on the page) and nothing ever ends it until another drag runs. After any
	 * release, give @dnd-kit's own handler a tick; if it never came, cancel.
	 */
	const watchDrag = useCallback(
		(activator: Event) => {
			stopWatchingRef.current?.();
			const doc = optionsRef.current.containerRef.current?.ownerDocument ?? document;
			const win = doc.defaultView;
			let timer: ReturnType<typeof setTimeout> | null = null;
			const check = () => {
				if (timer !== null) return;
				timer = setTimeout(() => {
					timer = null;
					if (activeRef.current) onDragCancelRef.current();
				}, 0);
			};
			// Long press may also produce compatibility mouse events. Only the initiating
			// sensor may update the drop point or signal release, even on hybrid devices.
			const touch = activator.type === "touchstart";
			const move = touch ? "touchmove" : "mousemove";
			const end = touch ? "touchend" : "mouseup";
			const capture = (event: Event) => {
				if (
					event.type === end ||
					(event.type === "mousemove" && (event as MouseEvent).buttons === 0)
				)
					check();
				const pointer = eventPointer(event);
				if (!pointer || !activeRef.current) return;
				capturedRef.current = true;
				pointerRef.current = pointer;
				if (ownedRef.current && getPanelDrag() === ownedRef.current) {
					moveDrag(pointer.x, pointer.y);
					ownedRef.current = getPanelDrag();
				}
				scheduleIndicator();
			};
			doc.addEventListener(move, capture, true);
			doc.addEventListener(end, capture, true);
			// A pointercancel can occur while the touch sensor is still live.
			if (touch) doc.addEventListener("touchcancel", check, true);
			// Auto-scroll can change the target while the pointer is stationary.
			doc.addEventListener("scroll", scheduleIndicator, true);
			win?.addEventListener("resize", scheduleIndicator);
			win?.addEventListener("blur", check);
			stopWatchingRef.current = () => {
				if (timer !== null) clearTimeout(timer);
				doc.removeEventListener(move, capture, true);
				doc.removeEventListener(end, capture, true);
				if (touch) doc.removeEventListener("touchcancel", check, true);
				doc.removeEventListener("scroll", scheduleIndicator, true);
				win?.removeEventListener("resize", scheduleIndicator);
				win?.removeEventListener("blur", check);
			};
		},
		[scheduleIndicator],
	);
	const onDragStart = useCallback(
		(event: DragStartEvent) => {
			if (pendingRef.current || activeRef.current || !isRecentTabsScopeCurrent(scope)) return;
			const key = String(event.active.id);
			const entry = modelRef.current.entries.get(key);
			if (!entry) return;
			activeRef.current = key;
			sourceIdentityRef.current = sourceIdentity(entry);
			draggingRef.current = true;
			const pointer = eventPointer(event.activatorEvent);
			pointerRef.current = pointer;
			originRef.current = pointer;
			capturedRef.current = false;
			setDraggingId(key);
			if (event.activatorEvent.type === "keydown") {
				keyboardAnchorRef.current = key;
				return;
			}
			const tab = entry.tab;
			const narratorId = tab && recentTabLiveNarratorId(tab);
			if (narratorId && tab && pointer) {
				startDragManual(narratorId, tab.title, pointer.x, pointer.y, "narrator");
				ownedRef.current = getPanelDrag();
			}
			watchDrag(event.activatorEvent);
			updateIndicator();
		},
		[watchDrag, scope, updateIndicator],
	);
	const updatePointer = useCallback((event: DragMoveEvent | DragEndEvent) => {
		if (!activeRef.current) return;
		const origin = originRef.current;
		if (!capturedRef.current && origin)
			pointerRef.current = { x: origin.x + event.delta.x, y: origin.y + event.delta.y };
		const pointer = pointerRef.current;
		if (pointer && ownedRef.current && getPanelDrag() === ownedRef.current) {
			moveDrag(pointer.x, pointer.y);
			ownedRef.current = getPanelDrag();
		}
	}, []);
	const onDragMove = useCallback(
		(event: DragMoveEvent) => {
			updatePointer(event);
			scheduleIndicator();
		},
		[updatePointer, scheduleIndicator],
	);
	/**
	 * Persist a drop. Also used by external drops (a narrator dragged in from the list
	 * page), so both paths share the optimistic render, timeout and failure resync.
	 */
	const submitPlan = useCallback(
		async (plan: RecentTabDragPlan): Promise<void> => {
			if (pendingRef.current || !isRecentTabsScopeCurrent(scope)) return;
			pendingRef.current = true;
			setPending(true);
			setOptimistic(plan.finalTabs);
			const { qc, onError, newFolderTitle, folderTitleFor, onFolderCreated } = optionsRef.current;
			const controller = new AbortController();
			submissionRef.current = controller;
			const timeout = setTimeout(
				() => controller.abort(new Error("Recent tab reorder timed out")),
				SUBMISSION_TIMEOUT_MS,
			);
			const { signal } = controller;
			try {
				const result = await awaitSubmission(
					plan.kind === "merge"
						? api.createRecentTabFolder(
								{
									targetKey: plan.targetKey,
									sourceKey: plan.sourceKey,
									title: folderTitleFor?.(plan.targetKey, plan.sourceKey) ?? newFolderTitle,
								},
								signal,
							)
						: api.moveRecentTab(plan.key, plan.target, signal),
					signal,
				);
				if (!isRecentTabsScopeCurrent(scope)) return;
				const followUp = applyRecentTabsDeltaAndFollowUp(qc, result, scope);
				// Folder membership may have changed, and with it the git identity a session follows.
				void invalidateNarratorGitIdentities(qc);
				await awaitSubmission(followUp, signal);
				const folderId = (result as { folderId?: string }).folderId;
				if (plan.kind === "merge" && folderId && mountedRef.current) onFolderCreated?.(folderId);
			} catch {
				if (!isRecentTabsScopeCurrent(scope)) return;
				try {
					if (mountedRef.current) onError();
				} finally {
					// Resync partial commits, but never keep a cancelled submission locked on a hung refresh.
					await awaitSubmission(
						refreshRecentTabsLoadedWindow(qc, { reset: true }, scope),
						signal,
					).catch(() => {});
				}
			} finally {
				clearTimeout(timeout);
				if (submissionRef.current === controller) submissionRef.current = null;
				pendingRef.current = false;
				if (mountedRef.current) {
					setPending(false);
					setOptimistic(null);
				}
			}
		},
		[scope],
	);
	const resolveSidebarDrop = useCallback(
		(pointer: { x: number; y: number }): { plan: RecentTabDragPlan | null } | null => {
			const source = activeRef.current;
			const el = optionsRef.current.containerRef.current;
			if (!source || !el) return null;
			const rect = el.getBoundingClientRect();
			if (
				pointer.x < rect.left ||
				pointer.x > rect.right ||
				pointer.y < rect.top ||
				pointer.y > rect.bottom
			)
				return null;
			const target = resolveInternalDrop(
				modelRef.current,
				source,
				measureRows(),
				pointer,
				rect,
				el.querySelector("[data-recent-tab-pin-divider]")?.getBoundingClientRect() ?? null,
			);
			// A no-op is still a sidebar hit, not permission for a lower-priority consumer.
			return {
				plan: target
					? planRecentTabDrop(modelRef.current, source, target, optionsRef.current.newFolderTitle)
					: null,
			};
		},
		[measureRows],
	);
	useEffect(
		() =>
			registerPanelDropTarget({
				id: `sidebar-internal:${targetId}`,
				priority: PANEL_DROP_PRIORITY.sidebar,
				hitTest: (state) => (ownedRef.current === state ? resolveSidebarDrop(state) : null),
				onDrop: (_state, { plan }) => {
					if (plan) dropTaskRef.current = submitPlan(plan);
				},
			}),
		[resolveSidebarDrop, submitPlan, targetId],
	);
	const onDragEnd = useCallback(
		async (event: DragEndEvent) => {
			if (!activeRef.current) return;
			if (!isRecentTabsScopeCurrent(scope)) {
				onDragCancel();
				return;
			}
			updatePointer(event);
			suppressClick();
			let task: Promise<void> | null = null;
			try {
				if (ownedRef.current) {
					if (getPanelDrag() === ownedRef.current) {
						dropTaskRef.current = null;
						// @dnd-kit owns release; bridge it once into the shared arbiter.
						endDrag();
						task = dropTaskRef.current;
						dropTaskRef.current = null;
					}
				} else if (keyboardAnchorRef.current) {
					const source = activeRef.current;
					const target = resolveRecentTabKeyboardDrop(
						measureRows(),
						source,
						keyboardAnchorRef.current,
					)?.target;
					const plan = target && planRecentTabDrop(modelRef.current, source, target);
					if (plan) task = submitPlan(plan);
				} else {
					// Projects/folders are sortable but never become global narrator subjects.
					const pointer = pointerRef.current;
					const plan = pointer ? resolveSidebarDrop(pointer)?.plan : null;
					if (plan) task = submitPlan(plan);
				}
			} finally {
				clear();
			}
			if (task) await task;
		},
		[
			clear,
			measureRows,
			onDragCancel,
			resolveSidebarDrop,
			scope,
			submitPlan,
			suppressClick,
			updatePointer,
		],
	);

	const autoScrollOptions = useMemo(
		() => ({
			canScroll: (element: Element) => {
				const container = optionsRef.current.containerRef.current;
				if (!container || (element !== container && !element.contains(container))) return false;
				const gate =
					container.closest("[data-auto-scroll-gate]") ?? container.closest("nav") ?? container;
				if (element !== container && !gate.contains(element)) return false;
				return autoScrollAllowedForPointer(
					pointerRef.current?.x ?? null,
					gate.getBoundingClientRect(),
				);
			},
		}),
		[],
	);
	const consumeClick = useCallback(() => {
		if (!clickRef.current) return false;
		clickRef.current = false;
		return true;
	}, []);
	const draggingEntry = draggingId ? model.entries.get(draggingId) : undefined;
	return {
		model,
		renderTabs,
		draggingId,
		draggingTab: draggingEntry?.tab ?? null,
		draggingRef,
		submitPlan,
		pending,
		sensors,
		autoScrollOptions,
		onDragStart,
		onDragMove,
		onDragEnd,
		onDragCancel,
		indicator,
		measureRows,
		consumeClick,
	};
}
