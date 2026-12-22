import "@mantine/core/styles.css";
import { MantineProvider } from "@mantine/core";
import type { AskInPassingSession } from "@shared/ask-in-passing-sessions";
import type { BackgroundTaskListItem } from "@shared/background-task-list";
import { formatWatchTarget, WATCH_COMMAND_PREFIX } from "@shared/watch-command";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18next from "i18next";
import { createRoot } from "react-dom/client";
import { I18nextProvider, initReactI18next } from "react-i18next";
import enNarrator from "../../../locales/en/narrator.json";
import zhNarrator from "../../../locales/zh-CN/narrator.json";
import type { ActivityToolRow } from "../../dashboard/dashboard-activity";
import { BrowserPanel } from "../browser/BrowserPanel";
import { BackgroundTasksPanel } from "./BackgroundTasksDrawer";
import classes from "./BackgroundTasksDrawer.module.css";

export const output = "Build output remains selectable and copyable.\nSecond output line.";
export const command = `bun run build --filter frontend --output-directory /workspace/${"long-path-segment/".repeat(12)}`;
export const commandDescription = "Build the frontend bundle";
export const unbrokenCommand = `./${"unbroken-command".repeat(40)}`;

declare global {
	interface Window {
		backgroundTaskFixture: {
			tasks: BackgroundTaskListItem[];
			cancelled: string[];
			opened: string[];
			copied: string[];
			refreshes: number;
			beforeOpen: number;
			canCreate: boolean;
			creates: { type: "task" | "browser"; narratorId: string; data: unknown }[];
			pendingCreate: ((failure?: string) => void) | null;
			browserReads: number;
			activity: Record<string, ActivityToolRow[]>;
			/** Mutated by the stubbed session hook so archive/restore re-renders. */
			askActive: AskInPassingSession[];
			askArchived: AskInPassingSession[];
			askActiveTruncated: boolean;
			askArchivedTruncated: boolean;
			archivedAsk: string[];
			restoredAsk: string[];
		};
	}
}

function task(id: string, overrides: Partial<BackgroundTaskListItem>): BackgroundTaskListItem {
	return {
		id,
		type: "bash",
		backgroundKind: "task",
		status: "running",
		effectiveStatus: "running",
		currentNarratorStatus: null,
		activeChildTaskCount: 0,
		canCancelActiveWork: true,
		command,
		exitCode: null,
		toolUseId: `tool-${id}`,
		subagentNarratorId: null,
		subagentType: null,
		alias: null,
		title: null,
		output,
		outputBytes: output.length,
		outputTruncated: false,
		outputPreviewTruncated: false,
		startedAt: "2026-01-01T00:00:00Z",
		completedAt: null,
		createdAt: "2026-01-01T00:00:00Z",
		legacy: false,
		...overrides,
	};
}

// One clock read for the whole fixture: rows given the same offset must get the same stamp,
// or a millisecond tick between two calls reorders them in the finished list.
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

/** A watched agent and bash row, their watches, and finished rows from before the panel opened. */
function watchScenarioTasks(): BackgroundTaskListItem[] {
	const watch = (id: string, command: string, title: string, overrides = {}) =>
		task(id, {
			command: `${WATCH_COMMAND_PREFIX} ${command}`,
			title,
			toolUseId: null,
			output: null,
			startedAt: ago(150_000),
			...overrides,
		});
	return [
		task("agent", {
			type: "agent",
			command: null,
			title: "Fix the login token refresh",
			subagentNarratorId: "child",
			output: null,
		}),
		task("server", { command: "bun run dev", backgroundKind: "service", output: null }),
		watch(
			"watch-agent",
			formatWatchTarget({ type: "agent", id: "child", runId: "run-1", timeoutMs: 600_000 }),
			"watch agent Fix the login token refresh",
		),
		watch(
			"watch-bash",
			formatWatchTarget({
				type: "bash",
				id: "server",
				runId: null,
				pattern: "ready on",
				timeoutMs: 300_000,
			}),
			"watch bash server",
		),
		watch(
			"watch-terminal",
			formatWatchTarget({ type: "terminal", id: "term-1", pattern: "PASS", timeoutMs: 1_800_000 }),
			"watch tests: PASS",
			{
				status: "completed",
				effectiveStatus: "completed",
				canCancelActiveWork: false,
				// Distinct from `old-build` below on purpose: two rows finishing in the
				// same millisecond leave their order to the tie-break, and the assertion
				// at "running and finished sections…" compares an exact list. Whichever
				// way the tie broke, the suite only passed by luck.
				completedAt: ago(59_000_000),
				output: 'Terminal watch timed out: "PASS" did not appear',
			},
		),
		task("old-build", {
			command: "bun run build",
			status: "completed",
			effectiveStatus: "completed",
			canCancelActiveWork: false,
			exitCode: 0,
			completedAt: ago(60_000_000),
		}),
	];
}

/** One ask-in-passing child, with the fields its row renders. */
function askSession(id: string, overrides: Partial<AskInPassingSession> = {}): AskInPassingSession {
	return {
		id,
		title: `Question ${id}`,
		status: "idle",
		substatus: [],
		parentNarratorId: "parent",
		createdAt: ago(300_000),
		updatedAt: ago(120_000),
		traits: ["ask-in-passing"],
		permissionMode: "readOnly",
		canWrite: true,
		...overrides,
	};
}

/**
 * One running task, one finished task, two live asides (one title-less and
 * unread) and one archived aside. Enough to prove the two lists stay separate
 * and that finished work interleaves by end time: the archived aside stopped
 * 60 s ago, the build 200 s ago.
 */
function askScenario() {
	return {
		tasks: [
			task("running-agent", {
				type: "agent",
				command: null,
				title: "Refactor the queue",
				output: null,
			}),
			task("finished-build", {
				command: "bun run build",
				status: "completed",
				effectiveStatus: "completed",
				canCancelActiveWork: false,
				exitCode: 0,
				completedAt: ago(200_000),
			}),
		],
		active: [
			askSession("ask-live", { title: "Why does the queue retry?", status: "working" }),
			askSession("ask-unread", { title: null, substatus: ["unread"], updatedAt: ago(140_000) }),
		],
		archived: [
			askSession("ask-archived", {
				title: "What did the migration order change?",
				status: "archived",
				updatedAt: ago(60_000),
			}),
		],
	};
}

const root = createRoot(document.getElementById("root") as HTMLElement);
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const instance = i18next.createInstance();
await instance.use(initReactI18next).init({
	lng: "en",
	resources: { en: { narrator: enNarrator }, "zh-CN": { narrator: zhNarrator } },
	react: { useSuspense: false },
});
let generation = 0;
export async function start(
	language: string,
	panelWidth: number,
	chromeless: boolean,
	canCreate = false,
	panel: "tasks" | "browser" = "tasks",
	scenario: "layout" | "watch" | "ask" = "layout",
) {
	await instance.changeLanguage(language);
	generation++;
	queryClient.clear();
	const ask = scenario === "ask" ? askScenario() : undefined;
	window.backgroundTaskFixture = {
		tasks:
			ask?.tasks ??
			(scenario === "watch"
				? watchScenarioTasks()
				: [
						task("command", { title: commandDescription }),
						// No description: the server stores the command's own first 80 characters.
						task("unbroken", { command: unbrokenCommand, title: unbrokenCommand.slice(0, 80) }),
						task("agent", {
							type: "agent",
							command: null,
							title: `Investigate ${"LongUnbrokenSubagentTitle".repeat(12)}`,
							effectiveStatus: "child_running",
							activeChildTaskCount: 12,
							subagentNarratorId: "child",
						}),
						task("transfer", {
							type: "transfer",
							command: null,
							title: `/workspace/${"long-transfer-path/".repeat(16)}`,
							effectiveStatus: "paused",
							output: "PausedTransferReason".repeat(30),
							canCancelActiveWork: false,
						}),
						task("service", { command: "bun run dev", backgroundKind: "service" }),
					]),
		cancelled: [],
		opened: [],
		copied: [],
		refreshes: 0,
		beforeOpen: 0,
		canCreate,
		creates: [],
		pendingCreate: null,
		browserReads: 0,
		askActive: ask?.active ?? [],
		askArchived: ask?.archived ?? [],
		askActiveTruncated: false,
		askArchivedTruncated: false,
		archivedAsk: [],
		restoredAsk: [],
		activity: {
			child: [
				{
					toolUseId: "t1",
					toolName: "Read",
					status: "completed",
					inputSummary: { file_path: "/workspace/src/login.ts" },
				},
				{
					toolUseId: "t2",
					toolName: "Grep",
					status: "completed",
					inputSummary: { pattern: "refreshToken" },
				},
				{
					toolUseId: "t3",
					toolName: "Bash",
					status: "running",
					inputSummary: { command: "bun test --isolate auth" },
				},
			],
		},
	};
	root.render(
		<I18nextProvider i18n={instance}>
			<MantineProvider forceColorScheme="dark">
				<QueryClientProvider client={queryClient}>
					<div id="surface" style={{ width: panelWidth, maxWidth: "100%" }}>
						{panel === "browser" ? (
							<BrowserPanel key={generation} narratorId="parent" chromeless />
						) : (
							<BackgroundTasksPanel
								key={generation}
								narratorId="parent"
								chromeless={chromeless}
								onOpenSubagent={() => window.backgroundTaskFixture.beforeOpen++}
							/>
						)}
					</div>
				</QueryClientProvider>
			</MantineProvider>
		</I18nextProvider>,
	);
}

export const selectors = { header: `.${classes.header}`, summary: `.${classes.summary}` };
export function snapshot() {
	const surface = document.getElementById("surface");
	if (!surface) throw new Error("Missing task surface");
	return {
		surfaceWidth: surface.clientWidth,
		surfaceScrollWidth: surface.scrollWidth,
		documentWidth: document.documentElement.clientWidth,
		documentScrollWidth: document.documentElement.scrollWidth,
		rows: [...surface.querySelectorAll<HTMLElement>(selectors.header)].map((header) => {
			const identity = header.querySelector<HTMLElement>(`.${classes.identity}`);
			const status = header.querySelector<HTMLElement>(`.${classes.status}`);
			const actions = header.querySelector<HTMLElement>(`.${classes.actions}`);
			const summary = header.querySelector<HTMLElement>(selectors.summary);
			const row = header.parentElement;
			if (!row || !identity || !status || !actions || !summary)
				throw new Error("Incomplete task header");
			const rect = summary.getBoundingClientRect();
			return {
				text: summary.textContent,
				width: rect.width,
				height: rect.height,
				lineHeight: Number.parseFloat(getComputedStyle(summary).lineHeight),
				clientWidth: summary.clientWidth,
				scrollWidth: summary.scrollWidth,
				summaryTop: rect.top,
				summaryBottom: rect.bottom,
				summarySize: getComputedStyle(summary).fontSize,
				separator: getComputedStyle(row).borderTopWidth,
				identityTop: identity.getBoundingClientRect().top,
				identityRight: identity.getBoundingClientRect().right,
				statusTop: status.getBoundingClientRect().top,
				statusLeft: status.getBoundingClientRect().left,
				actionsTop: actions.getBoundingClientRect().top,
				actionsRight: actions.getBoundingClientRect().right,
				headerRight: header.getBoundingClientRect().right,
				icons: [...identity.querySelectorAll("svg")].map((icon) => ({
					width: icon.getBoundingClientRect().width,
					expected: Number(icon.getAttribute("width")),
				})),
				buttons: [...actions.querySelectorAll("button")].map(
					(button) => button.getBoundingClientRect().width,
				),
			};
		}),
	};
}
