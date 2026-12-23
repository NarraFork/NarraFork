import "@mantine/core/styles.css";
import "dockview-react/dist/styles/dockview.css";
import "../../dockview/theme.css";
import "../workspace/workspace-resource.css";
import { humanAttentionListKey } from "@frontend/hooks/useHumanAttention";
import { api, type TreeMessage } from "@frontend/lib/api";
import { confirmAuthUser, setToken } from "@frontend/lib/api/client";
import { narratorsApi } from "@frontend/lib/api/narrators";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import common from "@frontend/locales/en/common.json";
import narrator from "@frontend/locales/en/narrator.json";
import narrators from "@frontend/locales/en/narrators.json";
import nav from "@frontend/locales/en/nav.json";
import type { AsyncQuestion } from "@frontend/types/narrator";
import { MantineProvider } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { rowWithElements } from "@shared/narrator-blocks/message-blocks";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { type DockviewApi, DockviewReact } from "dockview-react";
import { createInstance } from "i18next";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { NarratorPanel } from "../NarratorPanel";
import { useSessionAttentionDock } from "../question/useSessionAttentionDock";
import { DEFAULT_DIRECTOR_STATE, serializeWorkspaceLayout } from "../workspace/dockview-layout";
import { workspacePanelComponents } from "../workspace/panels";
import { createWorkspaceDockStore, WorkspaceDockProvider } from "../workspace/workspace-dock";
import { WorkspaceResourceTab } from "../workspace/WorkspaceResourceTab";
import { FocusChatHost } from "./FocusChatHost";
import { saveNarratorDockLayout } from "./narrator-dock-layout";
import { NarratorDock } from "./NarratorDock";
import { NarratorDockProvider, useNarratorDockContext } from "./NarratorDockContext";

const generation = setToken("fixture");
confirmAuthUser(generation, "owner");
const client = new QueryClient({
	defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});
client.setQueryData(["settings"], { agent: {} });
client.setQueryData(["auth", "me"], { id: "owner" });
client.setQueryData(["user-preferences", "ui", "owner", generation], {});
for (const id of ["main", "child"]) client.setQueryData(["narrators", id], { id, title: id });
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const i18n = createInstance();
await i18n.init({ lng: "en", resources: { en: { common, narrator, narrators, nav } } });

const scenario = new URLSearchParams(location.search);
const workspace = scenario.has("workspace");
const transcript = scenario.has("transcript");
const targetSession = scenario.has("child") ? "child" : "main";
// Only one session has pending questions. Other sessions must not inherit them.
const question: AsyncQuestion = {
	id: "q1",
	narratorId: targetSession,
	toolCallId: "call1",
	toolUseId: "use1",
	createdAt: "2026-01-01T00:00:00Z",
	context: "Private context",
	origin: "agent_async",
	status: "open",
	questions: [
		{
			id: "q",
			header: "Review",
			description: "Private question",
			multiSelect: true,
			options: [{ header: "Docs" }, { header: "Design" }],
		},
	],
	answers: null,
	answerMessageId: null,
	decidedBy: null,
	decidedAt: null,
};
const item: HumanAttentionItem = {
	id: "question:q1",
	source: "question",
	kind: "async_question",
	requestId: question.id,
	narratorId: question.narratorId,
	toolName: "AskUserQuestion",
	toolCallId: question.toolCallId,
	toolUseId: question.toolUseId,
	createdAt: question.createdAt,
	narratorTitle: "main",
	parentNarratorId: null,
	rootNarratorId: null,
	summary: "Review",
	canAct: true,
	blocking: false,
};
const questions = [question];
if (scenario.has("multi")) {
	questions.push({ ...question, id: "q2", toolCallId: "call2", toolUseId: "use2" });
}
const decisions = questions.map((entry) => ({
	question: entry,
	item: {
		...item,
		id: `question:${entry.id}`,
		requestId: entry.id,
		toolCallId: entry.toolCallId,
		toolUseId: entry.toolUseId,
		messageId: "m1",
	},
}));
let pending = true;
let listReads = 0;
api.getHumanAttention = async (args) => {
	listReads++;
	return {
		items: args?.narratorId === targetSession && pending ? decisions.map(({ item }) => item) : [],
		nextCursor: null,
	};
};
api.getHumanAttentionDetail = async (id) => decisions.find(({ item }) => item.id === id)!;
api.getAsyncQuestionDetail = async (owner, id) => ({
	question: questions.find((entry) => entry.id === id && entry.narratorId === owner)!,
	supplements: [],
	canAct: true,
	nextCursor: null,
});

if (transcript) {
	const message = rowWithElements(
		{
			id: "m1",
			narratorId: targetSession,
			parentToolUseId: null,
			role: "assistant",
			contentText: "",
			toolCalls: [],
			createdAt: question.createdAt,
			seq: 1,
		},
		questions.map((entry) => ({
			type: "tool_use" as const,
			name: "AskUserQuestion",
			id: entry.toolUseId,
			tcId: entry.toolCallId,
			status: "success" as const,
			inputJson: { async: true, questions: entry.questions },
			outputJson: { _text: "Submitted" },
		})),
	) as TreeMessage;
	narratorsApi.getPretextWindowManifest = async () => null;
	narratorsApi.getPretextDocumentPage = async () => {
		if (scenario.has("cold")) await new Promise((resolve) => setTimeout(resolve, 150));
		return {
			messages: [message],
			minSeq: 1,
			maxSeq: 1,
			hasPrev: false,
			hasNext: false,
			messageVersion: 1,
		};
	};
	api.getAsyncQuestions = async (owner, params) => {
		if (owner !== targetSession || !params?.toolCallIds?.length)
			throw new Error("Wrong transcript lookup");
		return {
			items: questions
				.filter((q) => params.toolCallIds?.includes(q.toolCallId))
				.map((q) => ({
					...q,
					canAct: true,
					questions: [],
					context: null,
				})),
			openCount: questions.length,
			nextCursor: null,
		};
	};
}
const store = createWorkspaceDockStore({ current: null });
let ref = store.apiRef;
let openChild: (() => void) | undefined;
function Focus() {
	const dock = useNarratorDockContext()!;
	ref = dock.apiRef;
	openChild = () => dock.openSubagentPanel?.("child");
	return (
		<FocusChatHost
			narratorId="main"
			isMobile={false}
			renderChat={() => <NarratorPanel narratorId="main" />}
		>
			<NarratorDock device="desktop" />
		</FocusChatHost>
	);
}
function Workspace() {
	return (
		<WorkspaceDockProvider workspaceId="test" store={store}>
			<div
				className="workspace-resource-surface dockview-theme-narrafork"
				style={{ height: "100%" }}
			>
				<DockviewReact
					components={workspacePanelComponents}
					tabComponents={{ "workspace-resource": WorkspaceResourceTab }}
					defaultRenderer="always"
					onReady={({ api }) => {
						ref.current = api;
						openChild = () => store.openSubagentPanel("main", "child");
						store.onRevealGrid = () => store.setDirectorActive(false);
						api.onDidLayoutChange(() => store.reconcileTemporaryResources());
						api.onDidRemovePanel((panel) => store.forgetResource(panel.id));
						api.addPanel({
							id: "main",
							component: "narrator",
							params: { panelType: "narrator", narratorId: "main" },
						});
					}}
				/>
			</div>
		</WorkspaceDockProvider>
	);
}
function Outside() {
	const dock = useSessionAttentionDock("main");
	return <output hidden data-no-dock={!dock.open && !dock.visible} />;
}
const dock = (): DockviewApi => ref.current!;
const harness = {
	child: () => openChild?.(),
	primaryTarget: () => dock().getPanel("main")?.params?.highlightToolCallId,
	async readsDuringRecheck() {
		const before = listReads;
		await new Promise<void>((resolve) =>
			requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
		);
		await client.invalidateQueries({ queryKey: humanAttentionListKey });
		return listReads - before;
	},
	showConversation(active: boolean) {
		const api = dock();
		const chat = api.getPanel("ndock-chat")!;
		const attention = api.getPanel("ndock-attention-main:main")!;
		if (active) chat.api.setActive();
		else {
			attention.api.moveTo({ group: chat.group, position: "center" });
			attention.api.setActive();
		}
	},
	panels: () =>
		dock()
			.panels.filter((p) => p.params?.panelType === "attention")
			.map((p) => ({ id: p.id, location: p.api.location.type, title: p.api.title })),
	save() {
		if (workspace)
			return serializeWorkspaceLayout(dock(), DEFAULT_DIRECTOR_STATE, store.getTemporaryPanelIds());
		saveNarratorDockLayout(dock(), "main", "desktop");
		return localStorage.getItem("narrafork_ndock_main_desktop")!;
	},
	finish() {
		pending = false;
		return client.invalidateQueries({ queryKey: humanAttentionListKey });
	},
	director(active: boolean) {
		store.setDirectorActive(active);
	},
	revoke() {
		narratorWSManager.dispatchLocalFrame({ type: "narrator_access_changed", narratorId: "main" });
	},
	changeAccount() {
		confirmAuthUser(setToken("another-fixture"), "other");
	},
};
declare global {
	interface Window {
		attentionDock: typeof harness;
	}
}
window.attentionDock = harness;
createRoot(document.getElementById("root")!).render(
	<QueryClientProvider client={client}>
		<I18nextProvider i18n={i18n}>
			<RouterContextProvider router={router}>
				<MantineProvider>
					<Outside />
					{workspace ? (
						<Workspace />
					) : (
						<NarratorDockProvider narratorId="main">
							<Focus />
						</NarratorDockProvider>
					)}
				</MantineProvider>
			</RouterContextProvider>
		</I18nextProvider>
	</QueryClientProvider>,
);
