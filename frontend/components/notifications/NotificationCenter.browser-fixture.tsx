import "@mantine/core/styles.css";
import type { HumanAttentionDetail } from "@frontend/types/narrator";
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
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { humanAttentionQueryKey } from "../../hooks/useHumanAttention";
import { api } from "../../lib/api";
import { confirmAuthUser, setToken } from "../../lib/api/client";
import commonEn from "../../locales/en/common.json";
import narratorEn from "../../locales/en/narrator.json";
import navEn from "../../locales/en/nav.json";
import narratorZh from "../../locales/zh-CN/narrator.json";
import navZh from "../../locales/zh-CN/nav.json";
import { SessionQuestionInbox } from "../narrator/question/SessionQuestionInbox";
import { NotificationCenterDrawer } from "./NotificationCenterDrawer";

const item: HumanAttentionItem = {
	id: "question:browser-question",
	kind: "async_question",
	source: "question",
	requestId: "browser-question",
	toolCallId: "browser-call",
	toolName: "AskUserQuestion",
	narratorId: "browser-owner",
	narratorTitle: "Browser owner",
	projectId: "browser-project",
	projectName: "Browser project",
	parentNarratorId: null,
	rootNarratorId: null,
	createdAt: new Date().toISOString(),
	blocking: false,
	canAct: true,
	summary: "Browser question",
};
const detail: HumanAttentionDetail = {
	item,
	question: {
		id: item.requestId,
		narratorId: item.narratorId,
		toolCallId: item.toolCallId,
		toolUseId: "browser-use",
		questions: [{ id: "choice", header: "Choose", options: [{ header: "A" }, { header: "B" }] }],
		answers: null,
		status: "open",
		origin: "user_deferred",
		answerMessageId: null,
		decidedBy: null,
		decidedAt: null,
		createdAt: item.createdAt,
	},
};
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
client.setQueryData(["settings"], { agent: {} });
let refreshing = false;
let finishRefresh: (() => void) | undefined;
const permissions: HumanAttentionItem[] = ["first", "second"].map((id) => ({
	...item,
	id: `permission:${id}`,
	kind: "permission",
	source: "permission",
	requestId: id,
	toolCallId: `call-${id}`,
	toolName: "Bash",
	narratorTitle: "Approver",
	projectId: "approvals",
	projectName: "Approvals",
	blocking: true,
	summary: `Review ${id}`,
}));
const approvals: string[] = [];
api.approvePermission = async (id) => {
	approvals.push(id);
	return { ok: true };
};
// The database-backed browser test retains the real transport for the list and form.
if (location.pathname === "/request-inbox") {
	confirmAuthUser(setToken("test-input-owner"), "owner");
} else {
	const zh = new URL(location.href).searchParams.get("lang") === "zh-CN";
	const canvas: HumanAttentionItem = {
		...item,
		id: "question:canvas",
		requestId: "canvas",
		assignmentVersion: 3,
		summary: zh ? "确定登录页配色" : "Choose a login page palette",
		projectName: zh ? "产品设计" : "Design",
		projectId: "design",
		narratorId: "parent",
		narratorTitle: zh ? "登录页原型" : "Login prototype",
		toolName: "GenUI",
		canvas: { narratorId: "designer", toolUseId: "design-use", toolCallId: "design-call" },
	};
	confirmAuthUser(setToken("fixture"), "owner");
	const visibleQuestion = zh
		? {
				...item,
				summary: "确认发布版本",
				projectName: "NarraFork",
				narratorTitle: "准备下一版本发布",
			}
		: item;
	const visiblePermissions = zh
		? permissions.map((p, i) => ({
				...p,
				projectName: "服务端",
				narratorTitle: "数据库优化",
				summary: i ? "检查迁移脚本" : "查看数据库索引",
			}))
		: permissions;
	const extra = location.search.includes("long")
		? Array.from({ length: 26 }, (_, i) => ({
				...visibleQuestion,
				id: `question:extra-${i}`,
				requestId: `extra-${i}`,
				summary: `Extra question ${i}`,
			}))
		: [];
	const single = location.search.includes("single");
	api.getHumanAttention = async () => ({
		items: single
			? [
					...(location.search.includes("canvas") ? [canvas] : []),
					...visiblePermissions.slice(0, 1).filter((row) => !approvals.includes(row.requestId)),
				]
			: [
					canvas,
					visibleQuestion,
					...extra,
					...visiblePermissions.filter(
						(row) => location.pathname !== "/session" && !approvals.includes(row.requestId),
					),
				],
		nextCursor: null,
	});
	api.getHumanAttentionDetail = async (id) => {
		const row = permissions.find((value) => value.id === id);
		if (row)
			return {
				item: row,
				permission: {
					id: row.requestId,
					toolName: row.toolName,
					inputJson: { command: "git status" },
					ownerNarratorId: row.narratorId,
				},
			};
		const extraRow = extra.find((row) => row.id === id);
		if (extraRow && detail.question)
			return { item: extraRow, question: { ...detail.question, id: extraRow.requestId } };
		if (!refreshing) return detail;
		return new Promise((resolve) => {
			finishRefresh = () => {
				refreshing = false;
				resolve(detail);
			};
		});
	};
}
api.getGlobalQuestionPage = async () => ({ items: [], nextCursor: null });

declare global {
	interface Window {
		__notificationFixture: {
			refresh: () => void;
			finish: () => void;
			fetching: () => boolean;
			back: () => void;
			closed: number;
			approvals: string[];
		};
	}
}
window.__notificationFixture = {
	back: () => router.history.back(),
	closed: 0,
	approvals,
	refresh: () => {
		refreshing = true;
		void client.invalidateQueries({ queryKey: humanAttentionQueryKey });
	},
	finish: () => finishRefresh?.(),
	fetching: () => client.isFetching({ queryKey: [...humanAttentionQueryKey, "detail"] }) > 0,
};
const i18n = createInstance();
await i18n.init({
	lng: new URL(location.href).searchParams.get("lang") ?? "en",
	resources: {
		en: { common: commonEn, narrator: narratorEn, nav: navEn },
		"zh-CN": { common: commonEn, narrator: narratorZh, nav: navZh },
	},
	interpolation: { escapeValue: false },
});
const router = createRouter({
	routeTree: createRootRoute(),
	history: createMemoryHistory(),
});
const root = document.getElementById("root");
if (!root) throw new Error("Missing notification fixture root");
createRoot(root).render(
	<QueryClientProvider client={client}>
		<I18nextProvider i18n={i18n}>
			<RouterContextProvider router={router}>
				<MantineProvider>
					{location.pathname === "/session" ? (
						<SessionQuestionInbox
							narratorId={location.search.includes("ordinary") ? item.narratorId : "parent"}
							mobile
						/>
					) : (
						<NotificationCenterDrawer
							opened
							initialTab="attention"
							onClose={() => {
								window.__notificationFixture.closed++;
							}}
						/>
					)}
				</MantineProvider>
			</RouterContextProvider>
		</I18nextProvider>
	</QueryClientProvider>,
);
