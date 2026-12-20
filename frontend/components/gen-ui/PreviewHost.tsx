import { onTokenChange } from "@frontend/lib/api/client";
import { MANTINE_SM_BREAKPOINT_PX } from "@frontend/lib/responsive";
import { Center, Loader } from "@mantine/core";
import {
	createContext,
	type Dispatch,
	lazy,
	type ReactNode,
	Suspense,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useReducer,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { type PreviewTarget, previewIdentity } from "./preview-target";

const PreviewSurface = lazy(() =>
	import("./PreviewSurface").then((module) => ({ default: module.PreviewSurface })),
);

type Change =
	| { type: "open" | "update"; target: PreviewTarget }
	| { type: "dismiss"; identity: string }
	| { type: "close" };
const PreviewActions = createContext<Dispatch<Change> | null>(null);

function selectPreview(current: PreviewTarget | null, action: Change): PreviewTarget | null {
	if (action.type === "close") return null;
	if (action.type === "dismiss")
		return current && previewIdentity(current) === action.identity ? null : current;
	const { target } = action;
	if (action.type === "open") return target;
	if (!current || previewIdentity(current) !== previewIdentity(target)) return current;
	// A waiting form which just ended must not silently turn into a chat action.
	if (current.formToolUseId && !target.formToolUseId) return null;
	if (current.kind === "request" || target.kind === "request") {
		return current.kind === "request" &&
			target.kind === "request" &&
			current.requestId === target.requestId
			? target
			: null;
	}
	return target;
}

/** Rows publish changes, not lifetimes: recycling a row never closes its preview. */
export function usePreview(target: PreviewTarget) {
	const dispatch = useContext(PreviewActions);
	useEffect(() => {
		dispatch?.({ type: "update", target });
	}, [dispatch, target]);
	return {
		open: dispatch ? () => dispatch({ type: "open", target }) : undefined,
		submitted: () => dispatch?.({ type: "dismiss", identity: previewIdentity(target) }),
	};
}

export function useDismissEndedForm(narratorId?: string, toolUseId?: string, toolCallId = "") {
	const dispatch = useContext(PreviewActions);
	useLayoutEffect(() => {
		if (narratorId && toolUseId) {
			dispatch?.({
				type: "dismiss",
				identity: previewIdentity({ narratorId, toolUseId, toolCallId }),
			});
		}
	}, [dispatch, narratorId, toolUseId, toolCallId]);
}
const GUTTER = 8;
const MIN_PANE = 340;

/** One surface per conversation pane, outside the virtual list and its clipping boundaries. */
export function PreviewHost({
	narratorId,
	enabled = true,
	children,
}: {
	narratorId: string;
	enabled?: boolean;
	children: ReactNode;
}) {
	const [selection, dispatch] = useReducer(selectPreview, null);
	const target = enabled && selection?.narratorId === narratorId ? selection : null;
	const active = !!target;
	const host = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	const [ratio, setRatio] = useState(0.5);
	const [maximize, setMaximize] = useState(false);
	const { t } = useTranslation("narrator");

	useLayoutEffect(() => {
		if (selection && !target) dispatch({ type: "close" });
	}, [selection, target]);
	useLayoutEffect(() => {
		const element = host.current;
		if (!active || !element) {
			setMaximize(false);
			return;
		}
		const measure = () => setWidth(element.clientWidth);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(element);
		const unsubscribe = onTokenChange(() => dispatch({ type: "close" }));
		return () => {
			unsubscribe();
			observer.disconnect();
		};
	}, [active]);

	const dismiss = useCallback(() => {
		if (target) dispatch({ type: "dismiss", identity: previewIdentity(target) });
	}, [target]);
	const narrow = width < MANTINE_SM_BREAKPOINT_PX;
	const overlay = narrow || maximize;
	const usable = width - GUTTER;
	const clamp = (px: number) => Math.min(usable - MIN_PANE, Math.max(MIN_PANE, px));
	const previewWidth = clamp(Math.round(usable * ratio));
	const resize = (px: number) => setRatio(clamp(px) / usable);
	return (
		<PreviewActions.Provider value={dispatch}>
			<div
				ref={host}
				style={{ display: "flex", height: "100%", minWidth: 0, position: "relative" }}
			>
				<div inert={active && overlay} style={{ flex: 1, minWidth: 0, height: "100%" }}>
					{children}
				</div>
				{target && !overlay && (
					// biome-ignore lint/a11y/useSemanticElements: this is a focusable, movable splitter, not a thematic break
					<div
						role="separator"
						aria-orientation="vertical"
						aria-label={t("genUi.resize")}
						aria-valuemin={MIN_PANE}
						aria-valuemax={usable - MIN_PANE}
						aria-valuenow={previewWidth}
						tabIndex={0}
						style={{
							width: GUTTER,
							cursor: "col-resize",
							touchAction: "none",
							background: "var(--mantine-color-default-border)",
						}}
						onPointerDown={(event) => {
							if (event.button === 0) event.currentTarget.setPointerCapture(event.pointerId);
						}}
						onPointerMove={(event) => {
							if (!host.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
							resize(host.current.getBoundingClientRect().right - event.clientX - GUTTER / 2);
						}}
						onDoubleClick={() => setRatio(0.5)}
						onKeyDown={(event) => {
							event.stopPropagation();
							if (event.key === "ArrowLeft") resize(previewWidth + 24);
							else if (event.key === "ArrowRight") resize(previewWidth - 24);
							else if (event.key === "Home") resize(MIN_PANE);
							else if (event.key === "End") resize(usable);
							else if (event.key === "Escape") dispatch({ type: "close" });
							else return;
							event.preventDefault();
						}}
					/>
				)}
				{target && (
					<div
						key={previewIdentity(target)}
						style={
							overlay ? { position: "absolute", inset: 0, zIndex: 10 } : { width: previewWidth }
						}
					>
						<Suspense
							fallback={
								<Center h="100%">
									<Loader size="sm" />
								</Center>
							}
						>
							<PreviewSurface
								target={target}
								overlay={overlay}
								onClose={dismiss}
								onToggleSize={narrow ? undefined : () => setMaximize((value) => !value)}
							/>
						</Suspense>
					</div>
				)}
			</div>
		</PreviewActions.Provider>
	);
}
