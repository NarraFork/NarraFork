import "@mantine/core/styles.css";
import { attentionEntries } from "@frontend/components/teams/team-page-model";
import { TeamAttention } from "@frontend/components/teams/TeamAttention";
import { humanAttentionQueryKey } from "@frontend/hooks/useHumanAttention";
import { api } from "@frontend/lib/api";
import { ApiError, clearToken, confirmAuthUser, setToken } from "@frontend/lib/api/client";
import { businessTransport } from "@frontend/lib/business-transport";
import { narratorWSManager } from "@frontend/lib/narrator-ws-manager";
import { flush } from "@frontend/lib/session-store";
import commonEn from "@frontend/locales/en/common.json";
import narratorEn from "@frontend/locales/en/narrator.json";
import navEn from "@frontend/locales/en/nav.json";
import projects from "@frontend/locales/en/projects.json";
import commonZh from "@frontend/locales/zh-CN/common.json";
import narratorZh from "@frontend/locales/zh-CN/narrator.json";
import navZh from "@frontend/locales/zh-CN/nav.json";
import type { AsyncQuestion, AsyncQuestionDefinition } from "@frontend/types/narrator";
import { MantineProvider } from "@mantine/core";
import type { HumanAttentionItem } from "@shared/human-attention";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { buildPermissionNode } from "../vlist/vlist-permission-bridge";
import { AsyncQuestionDetail } from "./AsyncQuestionDetail";
import { SessionAttentionPanel } from "./SessionAttentionPanel";
import { SessionQuestionInbox } from "./SessionQuestionInbox";

// Exercise the real question surfaces together. Only the transport, surrounding history/composer
// and the panel mount are fixtures: this does not instantiate Virtual List or a Dockview host.
const params = new URL(location.href).searchParams;
const scenario = params.get("case");
const outcome = params.get("outcome");
const zh = params.get("lang") === "zh-CN";
let narratorId = "review-session";
const userId = "owner";
confirmAuthUser(setToken(params.get("login") ?? "fixture"), userId);
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
client.setQueryData(["settings"], { agent: {} });
const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const i18n = createInstance();
await i18n.init({
	lng: zh ? "zh-CN" : "en",
	resources: {
		en: { common: commonEn, narrator: narratorEn, nav: navEn, projects },
		"zh-CN": { common: commonZh, narrator: narratorZh, nav: navZh },
	},
	interpolation: { escapeValue: false },
});

function definition(index: number): AsyncQuestionDefinition {
	// The short header, summary, request id and frozen answer key deliberately differ.
	const id = `decision-${index}`;
	if (scenario === "queue" && index === 2)
		return { id, header: "Reason", description: "What needs to change?", options: [] };
	if (scenario === "shared")
		return {
			id,
			header: "Reviews",
			description: "Which reviews are missing?",
			multiSelect: true,
			options: [{ header: "Docs" }, { header: "Design" }],
		};
	if (scenario === "long")
		return {
			id,
			header: "Migration",
			description: zh
				? "下次上线前，是否要把旧版本的兼容性校验保留到所有用户都升级完成之后？"
				: "Should the release keep the compatibility check until every client has upgraded?",
			options: (zh
				? ["先完成最后一批客户端升级再移除兼容性校验", "继续保留校验并通知仍在使用旧版本的用户"]
				: [
						"Keep the CompatibilityVerificationForUnmigratedClients check",
						"Delay removal and notify everyone still using the previous release",
					]
			).map((header) => ({ header })),
		};
	return {
		id,
		header: "PR",
		description: zh ? "是否合并 PR #1056？" : "Should we merge PR #1056?",
		options: (zh ? ["合并", "暂不"] : ["Merge", "Not yet"]).map((header) => ({ header })),
	};
}

const count = scenario === "queue" ? 8 : scenario === "repeat" ? 3 : 1;
const questions = new Map<string, AsyncQuestion>();
const items: HumanAttentionItem[] = Array.from({ length: count }, (_, i) => {
	const id = `q${i + 1}`;
	const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString();
	const toolCallId = `call-${id}`;
	const toolUseId = `use-${id}`;
	questions.set(id, {
		id,
		narratorId,
		toolCallId,
		toolUseId,
		createdAt,
		questions: [definition(i + 1)],
		context: `Background for review ${i + 1}`,
		origin: "agent_async",
		status: "open",
		answers: null,
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
	});
	return {
		id: `question:${id}`,
		kind: "async_question",
		source: "question",
		requestId: id,
		narratorId,
		toolCallId,
		toolUseId,
		createdAt,
		toolName: "AskUserQuestion",
		narratorTitle: "Reviews",
		parentNarratorId: null,
		rootNarratorId: null,
		blocking: false,
		canAct: true,
		summary: `Review ${i + 1}`,
	};
});
const blocker: HumanAttentionItem = {
	...items[0],
	id: "permission:gate",
	requestId: "gate",
	source: "permission",
	kind:
		scenario === "team"
			? "blocking_question"
			: scenario === "plan"
				? "plan_approval"
				: "permission",
	toolName: scenario === "team" ? "AskUserQuestion" : scenario === "plan" ? "ExitPlanMode" : "Bash",
	toolCallId: "gate",
	toolUseId: "use-gate",
	summary: scenario === "team" ? "Review choice" : "Review command",
	blocking: true,
	createdAt: "2026-01-01T00:01:00.000Z",
};
let published = !params.has("late");
let blocking = scenario === "permission" || scenario === "team" || scenario === "plan";
const permission = {
	id: blocker.requestId,
	ownerNarratorId: narratorId,
	toolName: blocker.toolName,
	toolUseId: blocker.toolUseId,
	inputJson:
		scenario === "team"
			? { questions: [definition(1)] }
			: scenario === "plan"
				? { plan: "Original plan" }
				: { command: "pwd" },
};
let offline = false;
const receipt = Promise.withResolvers<void>();
let switchSession: (id: string) => void;
const fixture = {
	question: definition(1),
	loadInitialContext: () => {
		client.setQueryData(["workspaceContext", narratorId], {
			deviceId: "local",
			contextKey: "first",
			revision: 1,
		});
	},
	logout: () => {
		flush();
		clearToken();
	},
	flush,
	kitPosts: 0,
	remove: () => {
		published = false;
		narratorWSManager.dispatchLocalFrame({ type: "human_attention_changed" });
	},
	answers: [] as Parameters<typeof api.answerAsyncQuestion>[],
	approvals: [] as Parameters<typeof api.approvePermission>[],
	details: [] as string[],
	reads: [] as string[],
	unexpected: [] as string[],
	publish: (addBlocker = false) => {
		published = true;
		blocking = addBlocker;
		return client.invalidateQueries({ queryKey: humanAttentionQueryKey });
	},
	switchScope: (change: "account" | "session" | "workspace") => {
		if (change === "account") confirmAuthUser(setToken("new-fixture-token"), "another-user");
		if (change === "workspace")
			narratorWSManager.dispatchLocalFrame({
				type: "workspace_context_changed",
				narratorId,
				current: { contextKey: "new-worktree", revision: 2, deviceId: "local" },
			});
		if (change === "session") {
			narratorId = "other-session";
			// Keep every other identifier the same: never rely on titles or provider IDs.
			for (const row of items) row.narratorId = narratorId;
			for (const question of questions.values()) question.narratorId = narratorId;
			switchSession(narratorId);
		}
	},
	release: () => receipt.resolve(),
};
declare global {
	interface Window {
		__sessionAttention: typeof fixture;
	}
}
window.__sessionAttention = fixture;

function checkConnection() {
	if (offline) throw new TypeError("Failed to fetch");
}
function readQuestion(owner: string, id: string) {
	const question = questions.get(id);
	if (!question || owner !== narratorId) throw new ApiError("Unknown question", 404);
	return question;
}
api.getHumanAttention = async (args) => {
	checkConnection();
	if (args?.narratorId !== narratorId) throw new Error("Expected a session-scoped query");
	if (scenario === "kit")
		return {
			items: published ? [{ ...blocker, id: "kit:gate", toolName: "GenUI" }] : [],
			nextCursor: null,
		};
	const open = items.filter((item) => questions.get(item.requestId)?.status === "open");
	return { items: !published ? [] : blocking ? [blocker, ...open] : open, nextCursor: null };
};
api.getHumanAttentionDetail = async (id) => {
	fixture.details.push(id);
	checkConnection();
	if (blocking && id === blocker.id) return { item: blocker, permission };
	const item = items.find((row) => row.id === id);
	if (!item) throw new ApiError("Unknown item", 404);
	const question = readQuestion(item.narratorId, item.requestId);
	if (question.status !== "open") throw new ApiError("Already decided", 404);
	return { item, question };
};
api.getAsyncQuestionDetail = async (owner, id) => {
	fixture.reads.push(id);
	checkConnection();
	return { question: readQuestion(owner, id), supplements: [], canAct: true, nextCursor: null };
};
api.answerAsyncQuestion = async (owner, id, payload) => {
	fixture.answers.push([owner, id, structuredClone(payload)]);
	const current = readQuestion(owner, id);
	if (outcome === "hold") await receipt.promise;
	if (outcome === "offline") offline = true;
	checkConnection();
	const other = outcome === "other";
	const question: AsyncQuestion = {
		...current,
		status: "answered",
		decidedBy: other ? "teammate" : userId,
		answers: other ? { "decision-1": "Not yet" } : payload.answers,
		answerMessageId: `answer-${id}`,
		decidedAt: new Date().toISOString(),
	};
	questions.set(id, question);
	if (other) throw new ApiError("Answered by another reviewer", 409);
	if (outcome === "lost") throw new TypeError("Failed to fetch");
	return { ok: true, question };
};
for (const action of [
	"approvePermission",
	"denyPermission",
	"dismissAsyncQuestion",
	"ignoreAsyncQuestion",
	"sendNarratorMessage",
] as const) {
	api[action] = async () => {
		fixture.unexpected.push(action);
		throw new Error(`Unexpected decision: ${action}`);
	};
}
if (scenario === "team") {
	api.approvePermission = async (...args) => {
		fixture.approvals.push(structuredClone(args));
		if (fixture.approvals.length === 1) throw new ApiError("Rejected by fixture", 422);
		return { ok: true };
	};
}

if (scenario === "plan") {
	api.approvePermission = async (...args) => {
		fixture.approvals.push(structuredClone(args));
		await receipt.promise;
		blocking = false;
		return { ok: true };
	};
}
if (scenario === "kit") {
	businessTransport.request = async (path, init) => {
		const approve = path.endsWith("/gen-ui/kit/approve") && init?.method === "POST";
		if (approve) {
			fixture.kitPosts++;
			await receipt.promise;
		} else if (!path.endsWith("/gen-ui/kit")) throw new Error(`Unexpected fixture route ${path}`);
		return Response.json({
			status: { state: "builtin", components: [] },
			request: {
				id: "gate",
				kind: "build",
				state: approve ? "approved" : "pending",
				reason: "fixture",
				createdAt: blocker.createdAt,
			},
		});
	};
}
function Fixture() {
	const [panel, setPanel] = useState(false);
	const [session, setSession] = useState(narratorId);
	switchSession = setSession;
	if (scenario === "plan")
		return (
			<>
				<div id="transcript">
					{buildPermissionNode(permission, {
						onPermissionDecision: async (_id, decision) => {
							fixture.unexpected.push(`competing ${decision}`);
							return { ok: true };
						},
					})}
				</div>
				<SessionAttentionPanel narratorId={session} />
			</>
		);
	if (scenario === "permission") return <SessionAttentionPanel narratorId={session} />;
	if (scenario === "team") {
		const entries = attentionEntries({
			member: true,
			items: [],
			approvals: [
				{
					id: blocker.requestId,
					agent: { id: narratorId, title: "Reviewer", status: "waiting" },
					depth: 1,
					parentId: "lead",
					toolName: blocker.toolName,
					kind: "question",
					preview: "",
					questions: [blocker.summary],
					answerForm: null,
					decisionReason: null,
					createdAt: blocker.createdAt,
				},
			],
		});
		return (
			<TeamAttention
				entries={entries}
				phone={false}
				teamId="lead"
				projectId="p"
				base="main"
				stats={{}}
				onOpenItem={() => {}}
			/>
		);
	}
	return (
		<div style={{ display: "flex" }}>
			<main
				data-narrator-panel={narratorId}
				style={{
					width: scenario === "long" ? 284 : 680,
					display: "flex",
					flexDirection: "column",
					height: 680,
				}}
			>
				<div id="history" style={{ flex: 1, overflow: "auto" }}>
					{params.has("inline") && <AsyncQuestionDetail narratorId={narratorId} questionId="q1" />}
					<div style={{ height: 2000 }}>Earlier activity</div>
				</div>
				<SessionQuestionInbox narratorId={session} mobile={false} />
				<input id="composer" aria-label="Composer" />
				<button type="button" id="toggle-panel" onClick={() => setPanel(!panel)}>
					Toggle panel
				</button>
			</main>
			{panel && (
				<aside style={{ width: 480, height: 680 }}>
					<SessionAttentionPanel narratorId={narratorId} />
				</aside>
			)}
		</div>
	);
}
const root = document.getElementById("root");
if (!root) throw new Error("Missing session fixture root");
createRoot(root).render(
	<QueryClientProvider client={client}>
		<I18nextProvider i18n={i18n}>
			<RouterContextProvider router={router}>
				<MantineProvider>
					<Fixture />
				</MantineProvider>
			</RouterContextProvider>
		</I18nextProvider>
	</QueryClientProvider>,
);
