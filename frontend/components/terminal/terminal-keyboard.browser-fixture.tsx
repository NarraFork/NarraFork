import { MantineProvider } from "@mantine/core";
import "@mantine/core/styles.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import type { DockviewApi } from "dockview-react";
import { createRef } from "react";
import { createRoot } from "react-dom/client";
import { useRecentTabKeyboardNav } from "../../hooks/useRecentTabKeyboardNav";
import { getTerminalWSManager } from "../../hooks/useTerminalWS";
import { DockviewSurface } from "../dockview/DockviewSurface";
import { useDockviewPanelKeyboardSwitch } from "../narrator/workspace/use-dockview-panel-keyboard-switch";
import { TerminalPanel } from "./TerminalPanel";

export { getPendingTabKey } from "../../hooks/useRecentTabKeyboardNav";
// Keep both real xterms and their input handlers, stopping only at the WS boundary.
export const input: [string, string][] = [];
getTerminalWSManager().sendInput = (id, data) => input.push([id, data]);
const apiRef = createRef<DockviewApi>();
export function mergeTabs() {
	const api = apiRef.current!;
	api.getPanel("terminal")!.api.moveTo({ group: api.getPanel("other")!.group, position: "center" });
}

function Terminals() {
	return (
		<div style={{ display: "grid", height: "100%", gridTemplateRows: "1fr 1fr" }}>
			<TerminalPanel terminalId="first" />
			<div id="second">
				<TerminalPanel terminalId="second" />
			</div>
		</div>
	);
}

function Fixture() {
	useRecentTabKeyboardNav();
	useDockviewPanelKeyboardSwitch(apiRef);
	return (
		<DockviewSurface
			apiRef={apiRef}
			defaultRenderer="always"
			components={{ other: () => null, terminal: Terminals }}
			onReady={(api) => {
				const other = api.addPanel({ id: "other", component: "other" });
				api.addPanel({
					id: "terminal",
					component: "terminal",
					position: { referencePanel: other, direction: "right" },
				});
			}}
		/>
	);
}

const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={client}>
		<MantineProvider>
			<RouterContextProvider router={router}>
				<Fixture />
			</RouterContextProvider>
		</MantineProvider>
	</QueryClientProvider>,
);
