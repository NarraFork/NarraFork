import { Menu, Portal } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconFolder, IconWindowMaximize } from "@tabler/icons-react";
import { DockviewDefaultTab, type IDockviewPanelHeaderProps } from "dockview-react";
import {
	createContext,
	type FunctionComponent,
	useContext,
	useEffect,
	useRef,
	useState,
} from "react";
import { useTranslation } from "react-i18next";
import { usePlatform } from "../../hooks/usePlatform";
import { useUserPreferences } from "../../hooks/useUserPreferences";
import { api } from "../../lib/api";
import { canRevealFromBrowser } from "../../lib/local-origin";
import { fileRevealDirectory } from "../../lib/reveal-directory";
import { usePluginUiSurface } from "../plugins/PluginUiSurfaceContext";
import {
	normalizePanelWindowDescriptor,
	openPanelInWindow,
	pluginPanelWindowHostContext,
} from "../window/panel-window";
import {
	closeSurfaceTabs,
	DEFAULT_CLOSE_PROTECTED,
	getTabCloseTargets,
	type TabCloseAction,
} from "./tab-close";

/** The enclosing surface's close-protected panel components (`DockviewSurface`'s prop). */
export const DockviewCloseProtectedContext =
	createContext<readonly string[]>(DEFAULT_CLOSE_PROTECTED);

const actions: TabCloseAction[] = ["all", "left", "right", "auxiliary"];
const wrappers = new WeakMap<
	FunctionComponent<IDockviewPanelHeaderProps>,
	FunctionComponent<IDockviewPanelHeaderProps>
>();

/** Reveal runs on the server desktop, never on a remote executor or browser. */
export function fileTabRevealDirectory(
	params: IDockviewPanelHeaderProps["params"],
	platform: string,
	localOrigin: boolean,
): string | null {
	if (params?.panelType !== "file") return null;
	return fileRevealDirectory(params.filePath, params.deviceId, platform, localOrigin);
}

/** Cache by renderer, not registry identity, so parent rerenders never remount tabs. */
export function withSurfaceTabMenu(Tab: FunctionComponent<IDockviewPanelHeaderProps>) {
	const existing = wrappers.get(Tab);
	if (existing) return existing;
	function SurfaceTab(props: IDockviewPanelHeaderProps) {
		const { t } = useTranslation("common");
		const closeProtected = useContext(DockviewCloseProtectedContext);
		const platform = usePlatform();
		const { data: userPrefs } = useUserPreferences();
		const revealDirectory = fileTabRevealDirectory(
			props.params,
			platform,
			canRevealFromBrowser(userPrefs?.treatAsLocalAccess),
		);
		// Every panel whose params carry its identity can live in its own window
		// (mock and params-less panels normalize to null). Copy semantics: the
		// source panel stays put.
		const surface = usePluginUiSurface();
		let windowDescriptor = normalizePanelWindowDescriptor(props.params);
		if (windowDescriptor?.panelType === "plugin") {
			// Copy the resolved panel session, not just the surface's generic host.
			const hostContext = surface?.resolveSessionContext(windowDescriptor);
			if (hostContext) {
				const binding =
					windowDescriptor.binding.kind === "focus-current-narrator" && hostContext.narratorId
						? { kind: "focus-current-narrator" as const, narratorId: hostContext.narratorId }
						: windowDescriptor.binding;
				windowDescriptor = normalizePanelWindowDescriptor({
					...windowDescriptor,
					binding,
					hostContext,
				});
			} else if (!pluginPanelWindowHostContext(windowDescriptor)) {
				windowDescriptor = null;
			}
		}
		const canOpenInWindow = windowDescriptor !== null;
		const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
		const wrapperRef = useRef<HTMLDivElement>(null);

		useEffect(() => {
			const wrapper = wrapperRef.current;
			if (!wrapper) return;
			let host: HTMLElement;
			const onTabKeyDown = (event: KeyboardEvent) => {
				if (
					event.defaultPrevented ||
					!(event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
				)
					return;
				event.preventDefault();
				event.stopPropagation();
				const rect = host.getBoundingClientRect();
				setPosition({ x: rect.left, y: rect.bottom });
			};
			// Dockview reuses this renderer but replaces its focusable parent on moves.
			const bind = () => {
				host?.removeEventListener("keydown", onTabKeyDown);
				host = wrapper.closest<HTMLElement>(".dv-tab") ?? wrapper;
				host.addEventListener("keydown", onTabKeyDown);
			};
			bind();
			const moved = props.containerApi.onDidMovePanel(({ panel }) => {
				if (panel.id === props.api.id) bind();
			});
			return () => {
				moved.dispose();
				host.removeEventListener("keydown", onTabKeyDown);
			};
		}, [props.api.id, props.containerApi]);

		return (
			// The wrapper leaves ordinary click, middle-click and drag handling to the tab.
			<div
				ref={wrapperRef}
				style={{ height: "100%" }}
				onContextMenu={(event) => {
					event.preventDefault();
					event.stopPropagation();
					setPosition({ x: event.clientX, y: event.clientY });
				}}
			>
				<Tab {...props} />
				{position && (
					<Menu
						opened={position !== null}
						onChange={(opened) => {
							if (!opened) setPosition(null);
						}}
						returnFocus={false}
						onDismiss={(reason) => {
							if (reason === "escape-key")
								wrapperRef.current?.closest<HTMLElement>(".dv-tab")?.focus();
						}}
						position="bottom-start"
						withinPortal
					>
						{/* Escape transformed graph ancestors: client coordinates are viewport-relative. */}
						<Portal>
							<Menu.Target>
								<span
									style={{
										position: "fixed",
										left: position?.x ?? 0,
										top: position?.y ?? 0,
										width: 0,
										height: 0,
										pointerEvents: "none",
									}}
								/>
							</Menu.Target>
						</Portal>
						<Menu.Dropdown
							// Dockview 8 closes the tab overflow list on any window pointerdown outside it,
							// which unmounts this tab and its portaled menu before the click lands.
							onPointerDown={(event) => event.stopPropagation()}
							onMouseDown={(event) => event.stopPropagation()}
							onClick={(event) => event.stopPropagation()}
						>
							{canOpenInWindow && (
								<>
									<Menu.Item
										leftSection={<IconWindowMaximize size={14} />}
										onClick={() => {
											setPosition(null);
											openPanelInWindow(windowDescriptor);
										}}
									>
										{t("dockTabs.openInWindow")}
									</Menu.Item>
									<Menu.Divider />
								</>
							)}
							{revealDirectory && (
								<>
									<Menu.Item
										leftSection={<IconFolder size={14} />}
										onClick={() => {
											setPosition(null);
											void api.fsReveal(revealDirectory).catch((error: unknown) => {
												notifications.show({
													color: "red",
													title: t(
														platform === "macos"
															? "dockTabs.revealInFinderFailed"
															: "dockTabs.revealFailed",
													),
													message: error instanceof Error ? error.message : t("unknownError"),
												});
											});
										}}
									>
										{t(
											platform === "macos"
												? "dockTabs.revealInFinder"
												: "dockTabs.revealInExplorer",
										)}
									</Menu.Item>
									<Menu.Divider />
								</>
							)}
							{actions.map((action) => (
								<Menu.Item
									key={action}
									disabled={
										getTabCloseTargets(props.containerApi, props.api.id, action, closeProtected)
											.length === 0
									}
									onClick={() => {
										setPosition(null);
										closeSurfaceTabs(props.containerApi, props.api.id, action, closeProtected);
									}}
								>
									{t(`dockTabs.${action}`)}
								</Menu.Item>
							))}
						</Menu.Dropdown>
					</Menu>
				)}
			</div>
		);
	}
	wrappers.set(Tab, SurfaceTab);
	return SurfaceTab;
}

export const DefaultSurfaceTab = withSurfaceTabMenu(DockviewDefaultTab);
