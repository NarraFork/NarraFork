/**
 * The team's components (the team panels on the coordinator's session and the project page)
 * rendered with the real Mantine and both locales (the redesign R): 「等你处理」 cards of each
 * kind, folded past three, 合并 (P1a: a merge request to the coordinator); the work list's groups
 * and rows, its starting and wrap-up states, read-only 「等成员处理」; the activity words each
 * event; every `teams` string exists in both languages.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type {
	TeamActivityPage,
	TeamBoardItem,
	TeamMembersResponse,
	TeamPageSummary,
	TeamPendingApproval,
	TeamWorkItemDetail,
} from "@shared/project-teams";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterContextProvider,
} from "@tanstack/react-router";
import { createInstance } from "i18next";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { teamKeys } from "../../hooks/useTeams";
import * as recentTabsOwner from "../../lib/recent-tabs-owner";
import enNarrator from "../../locales/en/narrator.json";
import en from "../../locales/en/projects.json";
import zhNarrator from "../../locales/zh-CN/narrator.json";
import zh from "../../locales/zh-CN/projects.json";
import { ActivityLine, TeamActivity } from "./TeamActivity";
import { TeamAttention } from "./TeamAttention";
import { TeamBaseBranchField } from "./TeamBaseBranchField";
import { TeamMembersPanel } from "./TeamMembers";
import { TeamReadOnlyStart, TeamStart } from "./TeamStart";
import { DependencySections, ReviewFindings, TeamWorkItemView } from "./TeamWorkDrawer";
import { TeamWorkList } from "./TeamWorkList";
import { attentionEntries, teamPageMode } from "./team-page-model";

const router = createRouter({ routeTree: createRootRoute(), history: createMemoryHistory() });
const pinScope = { userId: "team-test-user", authGeneration: 1, accessGeneration: 0 };
let scopeSpy: ReturnType<typeof spyOn<typeof recentTabsOwner, "useRecentTabsScope">>;
beforeAll(() => {
	// Static markup intentionally has no real auth scope; supply one to exercise pin placement.
	scopeSpy = spyOn(recentTabsOwner, "useRecentTabsScope").mockReturnValue(pinScope);
});

const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
	configurable: true,
	value: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
});
afterAll(() => {
	scopeSpy.mockRestore();
	if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
	else Reflect.deleteProperty(globalThis, "localStorage");
});

async function i18nFor(lng: "en" | "zh-CN") {
	const i18n = createInstance();
	await i18n.init({
		lng,
		resources: {
			en: { projects: en, narrator: enNarrator },
			"zh-CN": { projects: zh, narrator: zhNarrator },
		},
		defaultNS: "projects",
		interpolation: { escapeValue: false },
	});
	return i18n;
}

/** A client that has read project "p" (合并 shows only to people who may write to it). */
function projectClient(canWrite = true) {
	const client = new QueryClient();
	client.setQueryData(["projects", "p"], { id: "p", canWrite });
	return client;
}

async function render(node: ReactNode, client = new QueryClient(), lng: "en" | "zh-CN" = "en") {
	const i18n = await i18nFor(lng);
	return renderToStaticMarkup(
		<I18nextProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<MantineProvider>
					<RouterContextProvider router={router}>{node}</RouterContextProvider>
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
}

const item = (patch: Partial<TeamBoardItem> = {}): TeamBoardItem => ({
	id: "w1",
	title: "Add the board",
	kind: "change",
	state: "in_progress",
	branch: "team/add-the-board-1a2b3c4d",
	baseRef: "main",
	headSha: "0123456789ab",
	worker: { id: "n-worker", title: "Board worker", status: "working" },
	reviewRounds: 0,
	lastReview: null,
	hasWorktree: true,
	createdAt: "2026-11-18T00:00:00.000Z",
	updatedAt: "2026-11-18T00:00:00.000Z",
	...patch,
});

const summary = (patch: Partial<TeamPageSummary> = {}): TeamPageSummary => ({
	teamId: "lead",
	access: "write",
	coordinatorStatus: "idle",
	runningAgents: [],
	runningCount: 0,
	pendingApprovalCount: 0,
	columnCounts: { queued: 1, in_progress: 2, review: 1, done: 3, cancelled: 1 },
	lastEventId: null,
	lastEventAt: null,
	coordinatorMessageCount: 4,
	coordinatorStopReason: null,
	...patch,
});

const call = (patch: Partial<TeamPendingApproval> = {}): TeamPendingApproval => ({
	id: "call-1",
	agent: { id: "n-worker", title: "Board worker", status: "waiting" },
	depth: 1,
	parentId: "lead",
	toolName: "Bash",
	kind: "tool",
	preview: "pnpm --filter web add @acme/pay-sdk@3.2.0",
	questions: [],
	decisionReason: null,
	createdAt: "2026-11-18T00:00:00.000Z",
	...patch,
});

const noop = () => {};

describe("等你处理", () => {
	const items = [
		item({ id: "a" }),
		item({
			id: "r",
			state: "ready",
			lastReview: "clear",
			reviewRounds: 2,
			title: "Fix the CSV time zone",
			branch: "team/csv-tz",
		}),
	];
	const attention = (approvals: TeamPendingApproval[], lng: "en" | "zh-CN" = "en", phone = false) =>
		render(
			<TeamAttention
				entries={attentionEntries({ member: true, approvals, items })}
				phone={phone}
				teamId="lead"
				projectId="p"
				base="main"
				stats={{ r: { added: 42, removed: 11, files: 5, binaryFiles: 0, truncated: false } }}
				onOpenItem={noop}
				onOpenSession={noop}
			/>,
			projectClient(),
			lng,
		);

	test("hidden when nothing waits", async () => {
		const html = await render(
			<TeamAttention
				entries={[]}
				phone={false}
				teamId="lead"
				base="main"
				stats={undefined}
				onOpenItem={noop}
			/>,
		);
		expect(html).not.toContain("team-attention");
	});

	test("a tool call: who, the command, deny / approve; a ready item: +/-, files, verdict, branch, 合并", async () => {
		const html = await attention([call()]);
		expect(html).toContain('data-kind="tool"');
		expect(html).toContain("Add the board");
		expect(html).toContain("the worker asks to run a command");
		expect(html).toContain("pnpm --filter web add @acme/pay-sdk@3.2.0");
		expect(html).toContain('data-testid="team-approval-deny"');
		expect(html).toContain('data-testid="team-approval-approve"');
		expect(html).toContain('data-kind="merge"');
		expect(html).toContain("+42");
		expect(html).toContain("-11");
		expect(html).toContain("5 files");
		expect(html).toContain("Review passed · round 2");
		expect(html).toContain("team/csv-tz → main");
		expect(html).toContain('data-testid="team-merge-view"');
		expect(html).toContain('data-testid="team-merge-revise"');
		expect(html).toContain(">Request changes<");
		// P1a: one 合并 that asks the coordinator: no server merge or pull request button.
		expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*data-testid="team-ask-merge"/);
		expect(html).toContain('data-testid="team-ask-merge"');
		expect(html).toContain(">Merge<");
		expect(html).not.toContain('data-testid="team-merge-button"');
		expect(html).not.toContain("Open a pull request");
		expect(html).toContain('data-testid="team-attention-count"');
	});

	test("a question with options and 自己写…; a plan with 看计划 / 批准; a rule opens its session", async () => {
		const html = await attention(
			[
				call({
					id: "q",
					kind: "question",
					toolName: "AskUserQuestion",
					preview: "",
					questions: ["Which rounding rule?"],
					answerForm: {
						header: "Rounding",
						description: null,
						options: ["Half up", "Banker's"],
						optionDescriptions: [null, null],
						multiSelect: false,
					},
				}),
				call({
					id: "plan",
					kind: "plan",
					toolName: "ExitPlanMode",
					preview: "Release order",
					depth: 0,
					agent: { id: "lead", title: "Lead", status: "waiting" },
					parentId: null,
				}),
			],
			"zh-CN",
		);
		expect(html).toContain("Which rounding rule?");
		expect(html.match(/data-testid="team-question-option"/g)).toHaveLength(2);
		expect(html).toContain("Banker&#x27;s");
		expect(html).toContain("自己写…");
		expect(html).toContain("协调者");
		expect(html).toContain("提交了计划");
		expect(html).toContain("Release order");
		expect(html).toContain("看计划");
		expect(html).toContain('data-testid="team-plan-approve"');
		const several = await attention([
			call({
				kind: "question",
				toolName: "AskUserQuestion",
				questions: ["a", "b"],
				answerForm: null,
			}),
		]);
		expect(several).toContain('data-testid="team-question-answer"');
		const rule = await attention([call({ kind: "rule", toolName: "RequestPermissionRule" })]);
		expect(rule).toContain('data-testid="team-approval-open"');
	});

	test("past three the rest fold into 还有 N 条; on a phone the cards scroll sideways", async () => {
		const calls = ["1", "2", "3", "4"].map((id) => call({ id }));
		const html = await attention(calls, "zh-CN");
		expect(html.match(/data-testid="team-attention-card"/g)).toHaveLength(3);
		expect(html).toContain("还有 2 条");
		const phone = await attention(calls, "zh-CN", true);
		expect(phone).toContain('data-attention-layout="phone"');
		expect(phone).toContain("左右滑动");
		expect(phone).toContain("1 / 5");
	});
});

describe("work list", () => {
	const list = (props: {
		s?: TeamPageSummary;
		items?: TeamBoardItem[];
		approvals?: TeamPendingApproval[];
		lng?: "en" | "zh-CN";
		highlightId?: string | null;
	}) => {
		const s = props.s ?? summary();
		return render(
			<TeamWorkList
				projectId="p"
				teamId="lead"
				summary={s}
				items={props.items ?? []}
				approvals={props.approvals ?? []}
				stats={{ a: { added: 214, removed: 97, files: 4, binaryFiles: 0, truncated: false } }}
				base="main"
				loading={false}
				failed={false}
				hasMore={false}
				onLoadMore={noop}
				highlightId={props.highlightId ?? null}
				mode={teamPageMode(s)}
				archiving={false}
				onArchive={noop}
				onDisband={noop}
				onOpenItem={noop}
			/>,
			new QueryClient(),
			props.lng ?? "en",
		);
	};

	test("groups in order with counts; each row its line and +/-; finished as counts", async () => {
		const html = await list({
			items: [
				item({ id: "q", state: "queued", worker: null }),
				item({ id: "a", worker: { id: "n-worker", title: null, status: "waiting" } }),
				item({ id: "rev", state: "in_review", reviewRounds: 0 }),
				item({
					id: "p",
					worker: { id: "n-p", title: null, status: "working" },
					activity: { toolName: "Bash", preview: "pnpm test api/auth", at: "x" },
				}),
			],
			s: summary({
				runningAgents: [{ id: "n-p", title: null, status: "working" }],
				runningCount: 1,
			}),
			approvals: [call()],
			highlightId: "a",
			lng: "zh-CN",
		});
		const groups = [...html.matchAll(/data-testid="team-group-([a-zA-Z]+)"/g)].map((m) => m[1]);
		expect(groups).toEqual(["needsYou", "inProgress", "review"]);
		expect(html).toContain("需要你");
		expect(html).toContain("评审 · 就绪");
		expect(html).toContain("等批准运行命令");
		expect(html).toContain("+214");
		expect(html).toContain("运行");
		expect(html).toContain("pnpm test api/auth");
		expect(html).toContain("排队");
		expect(html).toContain('data-item-id="a" data-state="in_progress" data-highlighted="true"');
		expect(html).toContain("已完成");
		expect(html).toContain("已取消");
		expect(html).toContain('data-testid="team-finished-done" data-open="false"');
	});

	test("read-only: the first group is 等成员处理, holding the ready items", async () => {
		const html = await list({
			s: summary({ access: "read", pendingApprovalCount: null }),
			items: [item({ id: "r", state: "ready", reviewRounds: 2, lastReview: "clear" })],
			lng: "zh-CN",
		});
		expect(html).toContain("等成员处理");
		expect(html).not.toContain("需要你");
		expect(html).toContain("可以合并");
	});

	test("no work yet: the dashed explanation, not empty columns", async () => {
		const empty = summary({
			columnCounts: { queued: 0, in_progress: 0, review: 0, done: 0, cancelled: 0 },
		});
		const html = await list({ s: empty, lng: "zh-CN" });
		expect(html).toContain('data-testid="team-work-empty"');
		expect(html).toContain("工作项会出现在这里");
		expect(html).not.toContain("team-group-");
	});

	test("wrap-up: archive or disband, done opened", async () => {
		const done = summary({
			columnCounts: { queued: 0, in_progress: 0, review: 0, done: 7, cancelled: 1 },
		});
		const html = await list({ s: done, lng: "zh-CN" });
		expect(html).toContain('data-testid="team-wrap-up"');
		expect(html).toContain("没有进行中的工作项");
		expect(html).toContain("7 个分支都已合并到 main");
		expect(html).toContain('data-testid="team-wrap-up-archive"');
		expect(html).toContain('data-testid="team-wrap-up-disband"');
		expect(html).toContain('data-testid="team-finished-done" data-open="true"');
		// Onlookers get the explanation without the buttons.
		const reader = await list({ s: { ...done, access: "read", pendingApprovalCount: null } });
		expect(reader).toContain("team-wrap-up");
		expect(reader).not.toContain("team-wrap-up-archive");
	});
});

describe("starting state", () => {
	test("tells what to do, with three examples", async () => {
		const html = await render(<TeamStart teamId="lead" />, new QueryClient(), "zh-CN");
		expect(html).toContain("告诉协调者这个团队要完成什么");
		expect(html.match(/data-testid="team-start-example"/g)).toHaveLength(3);
	});
});

describe("members (M1)", () => {
	const members: TeamMembersResponse = {
		members: [
			{
				userId: "u-owner",
				username: "olivia",
				avatarColor: null,
				avatarImageId: null,
				role: "member",
				owner: true,
				lastSpokeAt: "2026-11-18T09:31:00.000Z",
			},
			{
				userId: "u-bob",
				username: "bob",
				avatarColor: null,
				avatarImageId: null,
				role: "member",
				owner: false,
				lastSpokeAt: null,
			},
			{
				userId: "u-carol",
				username: "carol",
				avatarColor: null,
				avatarImageId: null,
				role: "onlooker",
				owner: false,
				lastSpokeAt: null,
			},
		],
		more: false,
		visibility: "project",
		writeAudience: "project",
		canManage: false,
	};

	test("members and onlookers with their role, owner and last message; who manages", async () => {
		const client = new QueryClient();
		client.setQueryData(teamKeys.members("lead"), members);
		const html = await render(<TeamMembersPanel projectId="p" teamId="lead" />, client);
		const rows = [...html.matchAll(/data-user-id="([^"]+)" data-role="([a-z]+)"/g)].map((match) => [
			match[1],
			match[2],
		]);
		expect(rows).toEqual([
			["u-owner", "member"],
			["u-bob", "member"],
			["u-carol", "onlooker"],
		]);
		expect(html).toContain("2 members");
		expect(html).toContain("1 onlooker");
		expect(html).toContain("Owner");
		expect(html).toContain("Last spoke");
		expect(html).toContain("No recent message");
		expect(html).toContain("Everyone with write access to the project is a member too.");
		expect(html).toContain("Everyone in the project can look on.");
		// Not the owner: no sharing controls, only who can change it.
		expect(html).toContain("team-members-manage-hint");
		expect(html).not.toContain('data-testid="team-members-manage"');

		const zhHtml = await render(<TeamMembersPanel projectId="p" teamId="lead" />, client, "zh-CN");
		expect(zhHtml).toContain("2 位成员");
		expect(zhHtml).toContain("旁观者");
		expect(zhHtml).toContain("所有者");
		expect(zhHtml).toContain("最近没有发言");
	});
});

describe("activity", () => {
	test("events worded with item, note and actor", async () => {
		const client = new QueryClient();
		const page: TeamActivityPage = {
			events: [
				{
					id: "e2",
					kind: "team.decision",
					workItemId: null,
					workItemTitle: null,
					actorKind: "agent",
					actorId: "lead",
					actorName: "Release crew",
					detail: { summary: "Merge order: board first" },
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:02.000Z",
				},
				{
					id: "e1",
					kind: "work.review",
					workItemId: "w1",
					workItemTitle: "Add the board",
					actorKind: "person",
					actorId: "u1",
					actorName: null,
					detail: { round: 1, verdict: "clear", findings: 0 },
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:01.000Z",
				},
				{
					id: "e4",
					kind: "approval.denied",
					workItemId: null,
					workItemTitle: null,
					actorKind: "person",
					actorId: "u2",
					actorName: "bob",
					detail: { tool: "Bash", agentTitle: "Parser worker", depth: 1 },
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:04.000Z",
				},
				{
					id: "e5",
					kind: "approval.allowed",
					workItemId: null,
					workItemTitle: null,
					actorKind: "person",
					actorId: "u5",
					actorName: "erin",
					detail: {
						tool: "ExitPlanMode",
						approvalKind: "plan",
						agentTitle: "Parser worker",
						depth: 1,
					},
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:05.000Z",
				},
				{
					id: "e3",
					kind: "question.answered",
					workItemId: null,
					workItemTitle: null,
					actorKind: "person",
					actorId: "u3",
					actorName: "carol",
					detail: { tool: "AskUserQuestion", agentTitle: "Release crew", depth: 0 },
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:03.000Z",
				},
				// P6a: no longer written, still worded (old rows).
				{
					id: "e6",
					kind: "work.returned",
					workItemId: "w1",
					workItemTitle: "Add the board",
					actorKind: "person",
					actorId: "u6",
					actorName: "dave",
					detail: { round: 2, verdict: "blocker", reason: "Use the team zone" },
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:06.000Z",
				},
				{
					id: "e7",
					kind: "work.sync",
					workItemId: "w1",
					workItemTitle: "Add the board",
					actorKind: "agent",
					actorId: "lead",
					actorName: "Release crew",
					detail: { outcome: "handed_off", delivered: true },
					detailOmitted: false,
					createdAt: "2026-11-18T00:00:07.000Z",
				},
				{
					id: "e0",
					kind: "team.brief",
					workItemId: null,
					workItemTitle: null,
					actorKind: "system",
					actorId: null,
					actorName: null,
					detail: null,
					detailOmitted: true,
					createdAt: "2026-11-18T00:00:00.000Z",
				},
			],
			nextCursor: null,
		};
		client.setQueryData(teamKeys.activity("lead"), { pages: [page], pageParams: [undefined] });
		const html = await render(<TeamActivity projectId="p" teamId="lead" />, client);
		// Old team.decision, work.returned and work.sync rows (P6a stopped writing them) still read.
		expect(html).toContain("Decided on people&#x27;s behalf");
		expect(html).toContain("Merge order: board first");
		expect(html).toContain("Returned to the worker");
		expect(html).toContain("Use the team zone");
		expect(html).toContain("Base sync");
		expect(html).toContain("Handed to the worker");
		expect(html).toContain("Review recorded");
		expect(html).toContain("Round 1: clear, 0 findings");
		expect(html).toContain("Someone");
		expect(html).toContain("Details too long to list");
		expect(html).toContain("System");
		// M1: who decided, on what, in which session.
		expect(html).toContain("Denied");
		expect(html).toContain("Bash · Parser worker");
		expect(html).toContain("bob");
		expect(html).toContain("Answered a question");
		expect(html).toContain("AskUserQuestion · coordinator");
		// A plan decision names the plan, never its tool.
		expect(html).toContain("A plan · Parser worker");
		expect(html).not.toContain("ExitPlanMode");
		expect(html).toContain("carol");
	});
});

describe("strings", () => {
	test("every teams string exists in English and Chinese", () => {
		const keys = (value: unknown, prefix = ""): string[] =>
			value && typeof value === "object"
				? Object.entries(value).flatMap(([key, child]) => keys(child, `${prefix}${key}.`))
				: [prefix.slice(0, -1)];
		expect(keys(zh.teams).sort()).toEqual(keys(en.teams).sort());
	});
});

describe("review fixes", () => {
	test("等你处理: the asker opens its session, a reason shows, more than listed is said", async () => {
		const items = [item({ id: "a" })];
		const html = await render(
			<TeamAttention
				entries={attentionEntries({
					member: true,
					approvals: [call({ decisionReason: "Writes outside the worktree" })],
					items,
				})}
				phone={false}
				teamId="lead"
				base="main"
				stats={undefined}
				more
				onOpenItem={noop}
				onOpenSession={noop}
				onOpenCoordinatorSession={noop}
			/>,
		);
		expect(html).toContain('data-testid="team-approval-asker"');
		expect(html).toContain("Writes outside the worktree");
		expect(html).toContain('data-testid="team-attention-beyond"');
		expect(html).toContain("More are waiting than listed here");
		expect(html).toContain(">1+<");
		const unscanned = await render(
			<TeamAttention
				entries={attentionEntries({ member: true, approvals: [call()], items })}
				phone={false}
				teamId="lead"
				base="main"
				stats={undefined}
				unscanned
				onOpenItem={noop}
			/>,
		);
		expect(unscanned).toContain("may not be listed here");
	});

	test("a long option is answered with its whole title, only its label clipped", async () => {
		const long = `Read the team's default time zone ${"x".repeat(100)}`;
		const html = await render(
			<TeamAttention
				entries={attentionEntries({
					member: true,
					approvals: [
						call({
							kind: "question",
							toolName: "AskUserQuestion",
							questions: ["Which?"],
							answerForm: {
								header: "Zone",
								description: null,
								options: [long, "UTC"],
								optionDescriptions: [null, null],
								multiSelect: false,
							},
						}),
					],
					items: [],
				})}
				phone={false}
				teamId="lead"
				base="main"
				stats={undefined}
				onOpenItem={noop}
			/>,
		);
		expect(html).toContain(
			`data-value="Read the team&#x27;s default time zone ${"x".repeat(100)}"`,
		);
	});

	test("no lock mark on rows; no +0 -0; the wrap-up never offers disband while worktrees are held", async () => {
		const s = summary({
			columnCounts: { queued: 1, in_progress: 1, review: 0, done: 2, cancelled: 0 },
		});
		const html = await render(
			<TeamWorkList
				projectId="p"
				teamId="lead"
				summary={s}
				items={[
					item({ id: "w", state: "in_progress" }),
					item({ id: "q", state: "queued", worker: null }),
				]}
				approvals={[]}
				stats={{ q: { added: 0, removed: 0, files: 0, binaryFiles: 0, truncated: false } }}
				base="main"
				loading={false}
				failed={false}
				hasMore={false}
				onLoadMore={noop}
				highlightId={null}
				mode={teamPageMode(s)}
				archiving={false}
				onOpenItem={noop}
			/>,
		);
		// Exclusive paths are write-time locks held by agents, not a mark on work items.
		expect(html).toContain('data-item-id="w"');
		expect(html).not.toContain('data-mark="exclusive"');
		expect(html).not.toContain("diff-count");
		const held = summary({
			columnCounts: { queued: 0, in_progress: 0, review: 0, done: 2, cancelled: 1 },
			heldWorktreeCount: 2,
		});
		const wrap = await render(
			<TeamWorkList
				projectId="p"
				teamId="lead"
				summary={held}
				items={[]}
				approvals={[]}
				stats={undefined}
				base="main"
				loading={false}
				failed={false}
				hasMore={false}
				onLoadMore={noop}
				highlightId={null}
				mode={teamPageMode(held)}
				archiving={false}
				onArchive={noop}
				onDisband={noop}
				onOpenItem={noop}
			/>,
			new QueryClient(),
			"zh-CN",
		);
		expect(wrap).toContain('data-testid="team-wrap-up-held"');
		expect(wrap).toContain("还有 2 个已结束的工作项保留着 worktree");
		expect(wrap).toContain("team-wrap-up-archive");
		expect(wrap).not.toContain("team-wrap-up-disband");
	});

	test("the coordinator signs its events as 协调者; read-only members get a plain start line", async () => {
		const event = {
			id: "e",
			kind: "work.created",
			workItemId: "w",
			workItemTitle: "Fix",
			actorKind: "agent" as const,
			actorId: "lead",
			actorName: "发布小组",
			detail: null,
			detailOmitted: false,
			createdAt: "2026-11-18T00:00:00.000Z",
		};
		const html = await render(
			<ActivityLine event={event} coordinatorId="lead" />,
			new QueryClient(),
			"zh-CN",
		);
		expect(html).toContain("协调者");
		expect(html).not.toContain("发布小组");
		const start = await render(<TeamReadOnlyStart />, new QueryClient(), "zh-CN");
		expect(start).toContain("还没有人给协调者布置任务");
		expect(start).not.toContain("team-start-example");
	});
});

describe("questions keep their context", () => {
	const card = (form: TeamPendingApproval["answerForm"], questions: string[] = []) =>
		render(
			<TeamAttention
				entries={attentionEntries({
					member: true,
					approvals: [
						call({ kind: "question", toolName: "AskUserQuestion", questions, answerForm: form }),
					],
					items: [],
				})}
				phone={false}
				teamId="lead"
				base="main"
				stats={undefined}
				onOpenItem={noop}
			/>,
		);

	test("the title, the whole prompt and each option's explanation; the answer is the title", async () => {
		const html = await card({
			header: "Rounding rule",
			description: "Discounts split across lines leave a 0.005 remainder. Which rule rounds it?",
			options: ["Half up", "Banker's rounding"],
			optionDescriptions: ["Rounds 0.5 away from zero", null],
			multiSelect: false,
		});
		expect(html).toContain("Rounding rule");
		expect(html).toContain("leave a 0.005 remainder. Which rule rounds it?");
		expect(html.match(/data-testid="team-question-option-description"/g)).toHaveLength(1);
		expect(html).toContain("Rounds 0.5 away from zero");
		expect(html).toContain('data-value="Banker&#x27;s rounding"');
	});

	test("context too long for a card: the full form, no one-click answers", async () => {
		const html = await card(
			{
				header: "Plan",
				description: "x".repeat(700),
				options: ["A", "B"],
				optionDescriptions: [null, null],
				multiSelect: false,
			},
			["Long"],
		);
		expect(html).not.toContain("team-question-option");
		expect(html).toContain('data-testid="team-question-answer"');
	});

	test("a refused base branch has its own words in both languages", async () => {
		const { settingsErrorKey } = await import("./TeamSettingsModal");
		const key = settingsErrorKey({ data: { code: "TEAM_BASE_BRANCH_UNRESOLVED" } });
		expect(key).toBe("teams.page.settings.errors.TEAM_BASE_BRANCH_UNRESOLVED");
		expect(settingsErrorKey({ data: { code: "OTHER" } })).toBeNull();
		for (const lng of ["en", "zh-CN"] as const) {
			const i18n = await i18nFor(lng);
			const text = i18n.t(key ?? "", { branch: "mian" });
			expect(text).toContain("mian");
			expect(text).not.toContain("teams.page");
		}
	});
});

describe("dependencies (D)", () => {
	const dep = (id: string, title: string, state: TeamBoardItem["state"]) => ({ id, title, state });
	const rows = (items: TeamBoardItem[], lng: "en" | "zh-CN") =>
		render(
			<TeamWorkList
				projectId="p"
				teamId="lead"
				summary={summary()}
				items={items}
				approvals={[]}
				stats={{}}
				base="main"
				loading={false}
				failed={false}
				hasMore={false}
				onLoadMore={noop}
				highlightId={null}
				mode={teamPageMode(summary())}
				archiving={false}
				onArchive={noop}
				onDisband={noop}
				onOpenItem={noop}
			/>,
			new QueryClient(),
			lng,
		);

	test("a waiting queued row names what it waits for, or how many; a cancelled one is not waited for", async () => {
		const queued = (id: string, dependsOn: TeamBoardItem["dependsOn"]) =>
			item({ id, state: "queued", worker: null, dependsOn });
		const zhHtml = await rows(
			[
				queued("one", [dep("a", "数据表", "in_progress")]),
				queued("two", [dep("a", "数据表", "ready"), dep("b", "接口", "queued")]),
				queued("many", [
					dep("a", "A", "queued"),
					dep("b", "B", "queued"),
					dep("c", "C", "queued"),
					dep("d", "D", "merged"),
				]),
				queued("gone", [dep("x", "旧方案", "cancelled")]),
				queued("free", [dep("d", "D", "merged")]),
			],
			"zh-CN",
		);
		expect(zhHtml).toContain("排队 · 等「数据表」合并");
		expect(zhHtml).toContain("排队 · 等「数据表」「接口」合并");
		expect(zhHtml).toContain("排队 · 等 3 项合并");
		// The row with only a cancelled dependency reads plain 「排队」.
		expect(zhHtml).toMatch(/data-item-id="gone"[\s\S]*?data-line="queued"/);
		expect(zhHtml).not.toContain("旧方案");
		const enHtml = await rows(
			[queued("two", [dep("a", "Schema", "queued"), dep("b", "API", "queued")])],
			"en",
		);
		expect(enHtml).toContain("Queued · waiting for “Schema” and “API” to merge");
	});

	const detail = (patch: Partial<TeamWorkItemDetail> = {}): TeamWorkItemDetail => ({
		item: item({
			id: "w2",
			state: "queued",
			worker: null,
			dependsOn: [dep("a", "数据表", "merged"), dep("b", "旧方案", "cancelled")],
		}),
		base: "main",
		aheadBy: 0,
		stat: null,
		files: [],
		filesMore: false,
		diffAvailable: false,
		reviews: [],
		events: [],
		eventsMore: false,
		canMessageCoordinator: false,
		dependents: [dep("c", "页面", "queued")],
		dependentsMore: true,
		...patch,
	});

	test("the drawer lists dependencies with their state, a cancelled one struck through, and dependents", async () => {
		const opened: string[] = [];
		const html = await render(
			<DependencySections detail={detail()} onOpenItem={(id) => opened.push(id)} />,
			new QueryClient(),
			"zh-CN",
		);
		expect(html).toContain('data-testid="team-drawer-dependencies"');
		expect(html).toContain("依赖");
		expect(html).toContain('data-state="merged"');
		expect(html).toContain("已合并");
		// Cancelled: struck through, no warning, and nothing left to wait for.
		expect(html).toContain('data-state="cancelled"');
		expect(html).toContain("line-through");
		expect(html).not.toContain("永远不会合并");
		expect(html).not.toContain('data-testid="team-dependency-note"');
		expect(html).toContain('data-testid="team-drawer-dependents"');
		expect(html).toContain("被依赖");
		expect(html).toContain("页面");
		expect(html).toContain("依赖它的工作项比这里列出的多");
		// Titles are buttons that open the item in the drawer.
		expect(html.match(/<button/g)?.length).toBe(3);

		const waiting = await render(
			<DependencySections
				detail={detail({
					item: item({ state: "queued", worker: null, dependsOn: [dep("a", "Schema", "ready")] }),
					dependents: [],
					dependentsMore: false,
				})}
			/>,
			new QueryClient(),
			"en",
		);
		expect(waiting).toContain("Ready to merge");
		expect(waiting).toContain('data-testid="team-dependency-note"');
		expect(waiting).toContain("A reminder only: this item can start before that");
		expect(waiting).not.toContain("cannot start");
		expect(waiting).not.toContain("team-drawer-dependents");
		// Already started: no "can start before that"; merging them reminds to sync instead.
		const started = await render(
			<DependencySections
				detail={detail({
					item: item({
						state: "in_progress",
						worker: { id: "n-worker", title: null, status: "working" },
						dependsOn: [dep("a", "Schema", "ready")],
					}),
					dependents: [],
					dependentsMore: false,
				})}
			/>,
			new QueryClient(),
			"en",
		);
		expect(started).toContain('data-testid="team-dependency-note"');
		expect(started).toContain("Merging these sends the coordinator a reminder");
		expect(started).not.toContain("can start before that");
		const none = await render(
			<DependencySections detail={detail({ item: item(), dependents: [] })} />,
		);
		expect(none).not.toContain("data-testid");
	});

	test("the activity words dependency changes and unblocks", async () => {
		const event = (kind: string, detailValue: Record<string, unknown>) => ({
			id: kind,
			kind,
			workItemId: "w2",
			workItemTitle: "API",
			actorKind: "agent" as const,
			actorId: "lead",
			actorName: "Release crew",
			detail: detailValue,
			detailOmitted: false,
			createdAt: "2026-11-18T00:00:01.000Z",
		});
		const html = await render(
			<>
				<ActivityLine event={event("work.dependencies_changed", { dependsOn: ["a", "b"] })} />
				<ActivityLine event={event("work.unblocked", { mergedItem: "a", dependsOn: ["a"] })} />
			</>,
			new QueryClient(),
			"zh-CN",
		);
		expect(html).toContain("修改依赖");
		// The event keeps only ids, not which were merged then: the count is worded neutrally.
		expect(html).toContain("依赖 2 项");
		expect(html).not.toContain("项合并");
		expect(html).toContain("不再等待依赖");
		expect(html).toContain("依赖都已合并或取消");
	});
});

describe("review findings", () => {
	test("muted text clamped to three lines, 展开 when long, a note when cut", async () => {
		const short = await render(
			<ReviewFindings text="缺少跨日边界用例" clipped={false} />,
			undefined,
			"zh-CN",
		);
		expect(short).toContain("缺少跨日边界用例");
		expect(short).toContain("--text-line-clamp:3");
		expect(short).not.toContain("team-review-findings-toggle");
		const long = await render(
			<ReviewFindings text={"x".repeat(300)} clipped />,
			undefined,
			"zh-CN",
		);
		expect(long).toContain("team-review-findings-toggle");
		expect(long).toContain("展开");
		expect(long).toContain("评审意见合计太长");
		const gone = await render(<ReviewFindings text={null} clipped />);
		expect(gone).toContain("The findings are too long in all");
	});
});

describe("merge request (P1a)", () => {
	const ready = item({
		id: "r",
		state: "ready",
		lastReview: "clear",
		reviewRounds: 1,
		title: "Ship it",
		branch: "team/ship",
		worker: null,
	});

	test("the ready card: 合并 only, no outcome badge, no 去快进 or server merge button", async () => {
		for (const [lng, label] of [
			["zh-CN", ">合并<"],
			["en", ">Merge<"],
		] as const) {
			const html = await render(
				<TeamAttention
					entries={attentionEntries({ member: true, approvals: [], items: [ready] })}
					phone={false}
					teamId="lead"
					projectId="p"
					base="main"
					stats={undefined}
					onOpenItem={noop}
				/>,
				projectClient(),
				lng,
			);
			expect(html).toContain('data-testid="team-ask-merge"');
			expect(html).toContain(label);
			for (const gone of [
				"team-merge-button",
				"team-merge-outcome",
				"team-merge-open-prepared",
				"team-pr-merge",
			])
				expect(html).not.toContain(`data-testid="${gone}"`);
		}
		// Read-only people get no card at all, so no 合并 either.
		expect(attentionEntries({ member: false, approvals: [], items: [ready] })).toEqual([]);
	});

	const detail = (patch: Partial<TeamWorkItemDetail> = {}): TeamWorkItemDetail => ({
		item: ready,
		base: "main",
		aheadBy: 1,
		stat: null,
		files: [],
		filesMore: false,
		diffAvailable: false,
		reviews: [],
		events: [],
		eventsMore: false,
		canMessageCoordinator: true,
		...patch,
	});
	const drawer = (data: TeamWorkItemDetail, canWriteProject = true) => {
		const client = projectClient(canWriteProject);
		client.setQueryData(teamKeys.workItem("lead", "r"), data);
		return render(
			<TeamWorkItemView projectId="p" teamId="lead" itemId="r" enabled={false} />,
			client,
			"zh-CN",
		);
	};

	test("the drawer's bar: 要求修改 and 合并 for a member; nothing for a reader", async () => {
		const member = await drawer(detail());
		expect(member).toContain('data-testid="team-drawer-bar"');
		expect(member).toContain('data-testid="team-drawer-revise"');
		expect(member).toContain(">要求修改<");
		expect(member).not.toContain("退回");
		expect(member).toContain('data-testid="team-ask-merge"');
		expect(member).toContain("把这一项合并到 main 并记录");
		expect(member).not.toContain('data-testid="team-merge-button"');
		expect(member).not.toContain('data-testid="team-merge-fast-forward"');
		const reader = await drawer(detail({ canMessageCoordinator: false }));
		expect(reader).not.toContain('data-testid="team-drawer-bar"');
		expect(reader).not.toContain('data-testid="team-ask-merge"');
	});

	test("合并 needs project write, as the server merge did: a team member who only reads the project gets 要求修改 only", async () => {
		const drawerHtml = await drawer(detail(), false);
		expect(drawerHtml).toContain('data-testid="team-drawer-revise"');
		expect(drawerHtml).not.toContain('data-testid="team-ask-merge"');
		const card = (client: QueryClient, projectId: string | undefined) =>
			render(
				<TeamAttention
					entries={attentionEntries({ member: true, approvals: [], items: [ready] })}
					phone={false}
					teamId="lead"
					projectId={projectId}
					base="main"
					stats={undefined}
					onOpenItem={noop}
				/>,
				client,
			);
		const readOnly = await card(projectClient(false), "p");
		expect(readOnly).toContain('data-testid="team-merge-revise"');
		expect(readOnly).not.toContain('data-testid="team-ask-merge"');
		// Not read yet (or no project known): hidden too, never offered on a guess.
		expect(await card(new QueryClient(), "p")).not.toContain('data-testid="team-ask-merge"');
		expect(await card(projectClient(), undefined)).not.toContain('data-testid="team-ask-merge"');
		expect(await card(projectClient(), "p")).toContain('data-testid="team-ask-merge"');
	});

	test("both locales word the request, the button and its results", () => {
		for (const locale of [en, zh]) {
			const ask = locale.teams.page.askMerge;
			for (const key of ["button", "hint", "message", "messageNoBranch", "sent", "failed"] as const)
				expect(typeof ask[key]).toBe("string");
			for (const value of ["{{title}}", "{{itemId}}", "{{branch}}", "{{base}}"])
				expect(ask.message).toContain(value);
			expect(ask.messageNoBranch).not.toContain("{{branch}}");
			expect(typeof locale.teams.eventNote.mergedAgent).toBe("string");
		}
		expect(zh.teams.page.askMerge.message).toBe(
			"请把「{{title}}」（{{itemId}}，分支 {{branch}}）合并到 {{base}}。",
		);
		for (const locale of [en, zh]) {
			const ask = locale.teams.page.askRevise;
			for (const key of ["message", "messageNoBranch", "sent", "failed"] as const)
				expect(typeof ask[key]).toBe("string");
			for (const value of ["{{title}}", "{{itemId}}", "{{branch}}", "{{reason}}"])
				expect(ask.message).toContain(value);
			expect(ask.messageNoBranch).not.toContain("{{branch}}");
		}
		expect(en.teams.page.askRevise.message).toBe(
			"Please revise “{{title}}” ({{itemId}}, {{branch}}): {{reason}}",
		);
		expect(zh.teams.page.askRevise.message).toBe(
			"请修改「{{title}}」（{{itemId}}，{{branch}}）：{{reason}}",
		);
	});
});

describe("P3a: the base branch field", () => {
	test("one and the same input whatever the listing does; a failed listing adds the note", async () => {
		const listing = {
			branch: "main",
			local: [{ name: "main" }],
			remote: [{ name: "origin/main" }],
		};
		const states = [
			{ status: "none", listing: null },
			{ status: "loading", listing: null },
			{ status: "listed", listing },
			{ status: "unlisted", listing: null },
		] as const;
		const inputs: string[] = [];
		for (const branches of states) {
			const html = await render(
				<TeamBaseBranchField
					value="main"
					onChange={() => {}}
					branches={branches}
					label="Base"
					description="Where work merges back."
					testId="base"
				/>,
			);
			const input = html.match(/<input[^>]*data-testid="base"[^>]*>/)?.[0] ?? "";
			expect(input).toContain(`data-branches="${branches.status}"`);
			inputs.push(input.replace(/ data-branches="[^"]*"/, "").replace(/ id="[^"]*"/g, ""));
			expect(html.includes(en.teams.create.baseBranchUnlisted)).toBe(
				branches.status === "unlisted",
			);
		}
		// The same element (the picker) in every state: nothing is swapped while someone types.
		expect(new Set(inputs).size).toBe(1);
		expect(inputs[0]).toContain("<input");
	});
});
