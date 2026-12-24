/** A delegation keeps navigation and approval reachable in its one-line header. */

import { beforeAll, describe, expect, it } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type { BackgroundTaskListItem } from "@shared/background-task-list";
import type { CommunicationBubbleData } from "@shared/pretext-layout/segment-adapter";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { AgentLifecycleProvider } from "../../background/useAgentLifecycle";
import { measureCommunicationBubble } from "../measure/measure-communication-bubble";
import { measureSubagentCard, type SubagentCardData } from "../measure/measure-subagent";
import { installCanvasStub } from "../measure/test-canvas-stub";
import { type AdapterToolItem, adaptSegments } from "../segment-adapter";
import {
	resolveSubagentViewTargets,
	resolveToolDetailModelTargets,
	type VListViewTarget,
} from "../vlist-content-view-target";
import { RenderCommunicationBubble } from "./RenderCommunicationBubble";
import { RenderSubagent } from "./RenderSubagent";

let parse: (html: string) => Element;

beforeAll(() => {
	installCanvasStub();
	parse = (html: string) => {
		const { document } = parseHTML(`<!doctype html><html><body><div id="r">${html}</div></body>`);
		const root = document.getElementById("r");
		if (!root) throw new Error("no root");
		return root as unknown as Element;
	};
});

const WIDTH = 600;
const RECENT_NAMES = ["Read", "Grep", "Bash"];

it.each([false, true])(
	"keeps a live approval entry without a scrolling card (inRun=%s)",
	(inRun) => {
		const data = { agentType: "explore", description: "Inspect", isTerminal: true };
		const opts = { inRun, hasPendingPermission: true };
		const first = measureSubagentCard(data, WIDTH, 1, opts);
		const measured = measureSubagentCard(
			{ ...data, recentCallCount: 3, hasRecentCallsButton: true, nestedTotal: 7 },
			WIDTH,
			1,
			opts,
		);
		expect(measured.effectiveExpanded).toBe(false);
		expect(measured.height).toBe(first.height);
		expect(measured.height).toBe(measureSubagentCard(data, WIDTH, 1, { inRun }).height);
		expect(measured.contentHeight).toBe(measured.viewportHeight);
		const root = parse(
			renderToStaticMarkup(
				<MantineProvider>
					<RenderSubagent
						measured={measured}
						description="Inspect"
						recentCallNames={RECENT_NAMES}
						onOpenSession={() => {}}
						permissionSlot={
							<button type="button" style={{ marginTop: 600 }}>
								Allow
							</button>
						}
					/>
				</MantineProvider>,
			),
		);
		const viewport = root.querySelector<HTMLElement>("[data-vlist-subagent-viewport]");
		const entry = viewport?.querySelector<HTMLButtonElement>("[data-subagent-approval]");
		expect(viewport?.style.height).toBe(`${measured.viewportHeight}px`);
		expect(viewport?.style.overflow).not.toBe("auto");
		expect(viewport?.querySelector("[data-subagent-session]")?.getAttribute("aria-label")).toBe(
			"Open full session",
		);
		expect(viewport?.textContent).not.toContain("Bash");
		expect(entry?.getAttribute("aria-haspopup")).toBe("dialog");
		expect(entry?.disabled).toBe(false);
		expect(entry?.textContent).toBe("Awaiting approval");
	},
);

describe("delegation lifecycle", () => {
	const child = {
		id: "child",
		type: "agent",
		toolUseId: null,
		subagentNarratorId: "child",
		startedAt: "2026-01-01T00:00:00Z",
		completedAt: "2026-01-01T00:00:23Z",
		status: "completed",
		effectiveStatus: "completed",
		output: "Reviewed successfully",
	} as BackgroundTaskListItem;
	function paint(
		task?: BackgroundTaskListItem,
		overrides: Partial<SubagentCardData> = {},
		opened = true,
	) {
		const data: SubagentCardData = {
			agentType: "explore",
			description: "Inspect",
			toolUseId: "launch",
			sessionId: "child",
			launchStatus: "started",
			isTerminal: true,
			hasRecentCallsButton: true,
			timing: { durationMs: 8000 },
			recentCallCount: 3,
			...overrides,
		};
		const measured = measureSubagentCard(data, WIDTH, 5, { opened });
		return parse(
			renderToStaticMarkup(
				<MantineProvider>
					<AgentLifecycleProvider tasks={task ? [task] : []}>
						<RenderSubagent
							measured={measured}
							{...data}
							status="success"
							recentCallNames={RECENT_NAMES}
							model="test-model"
							reasoningEffort="high"
							isBackground
							onOpenSession={() => {}}
						/>
					</AgentLifecycleProvider>
				</MantineProvider>,
			),
		);
	}
	it("never confuses a receipt or missing page with completion and never shows RPC duration", () => {
		for (const node of [
			paint(),
			paint({ ...child, subagentNarratorId: "other" }),
			paint(undefined, { launchStatus: undefined }),
		]) {
			expect(node.querySelector("[data-subagent-state]")?.textContent).toBe("Started");
			expect(node.querySelector("[data-nf-tool-timing]")).toBeNull();
			expect(node.textContent).not.toContain("Reviewed successfully");
		}
	});
	it("keeps the launch state in the header and the user's prompt in place when activity arrives", () => {
		const idle = paint(undefined, { recentCallCount: 0 });
		expect(idle.querySelector("[data-subagent-preview]")?.textContent).toBe("No tool calls yet");
		expect(idle.textContent?.split("Started")).toHaveLength(2);
		const promptBody = {
			kind: "capped",
			id: "input.prompt",
			source: "input.prompt",
			format: "text",
			cap: "code",
			text: "Review the files",
			live: false,
			followTarget: { kind: "end" },
		} as SubagentCardData["promptBody"];
		const reading = { promptOpen: true, promptBody };
		const heights = [
			paint(undefined, { ...reading, recentCallCount: 0 }),
			paint({ ...child, effectiveStatus: "continued" }, reading),
			paint(child, reading),
		].map((root) => {
			expect(root.querySelector("[data-subagent-summary]")).toBeNull();
			expect(root.querySelector('[data-subagent-detail="prompt"]')?.textContent).toContain(
				"Review the files",
			);
			expect(root.textContent).not.toContain("Reviewed successfully");
			return root.querySelector<HTMLElement>("[data-vlist-subagent-viewport]")!.style.height;
		});
		expect(new Set(heights).size).toBe(1);
	});
	it("replaces the same slots with a terminal preview and a child duration, not tool time", () => {
		const active = paint({ ...child, effectiveStatus: "continued" });
		const completed = paint(child);
		const failed = paint({
			...child,
			status: "failed",
			effectiveStatus: "failed",
			output: "Access denied",
		});
		expect(active.querySelectorAll('[data-testid="subagent-activity"]')).toHaveLength(3);
		expect(active.textContent).not.toContain("Reviewed successfully");
		expect(active.querySelector("[data-nf-tool-timing]")).toBeNull();
		expect(completed.querySelector('[data-testid="subagent-activity"]')).toBeNull();
		expect(completed.querySelector("[data-subagent-preview]")?.textContent).toBe(
			"Reviewed successfully",
		);
		expect(completed.querySelector("[data-nf-tool-timing]")?.textContent).toBe("23s");
		expect(failed.querySelector("[data-subagent-preview]")?.textContent).toBe("Access denied");
		expect(failed.querySelector("[data-subagent-state]")?.textContent).toBe("Failed");
		expect(
			paint({ ...child, completedAt: null }).querySelector("[data-nf-tool-timing]"),
		).toBeNull();
		expect(
			paint(child, { launchStatus: "failed" }).querySelector("[data-subagent-state]")?.textContent,
		).toBe("Launch failed");
		const height = (node: Element) =>
			node.querySelector<HTMLElement>("[data-vlist-subagent-viewport]")?.style.height;
		expect(height(completed)).toBe(height(active));
		expect(height(failed)).toBe(height(active));
	});
	it("keeps child approvals and session navigation accessible while folded", () => {
		const node = paint(undefined, { recentCallTimings: [{ status: "pending" }] }, false);
		expect(node.querySelector("[data-subagent-child-approval]:not(:disabled)")).not.toBeNull();
		expect(node.querySelector("[data-subagent-session]")).not.toBeNull();
		expect(node.querySelector("[data-subagent-meta]")).toBeNull();
		expect(node.querySelector("[data-subagent-summary]")).toBeNull();
		expect(node.textContent).not.toMatch(/test-model|high|Background|Bash/);
	});
});

function renderCard(opts: { onOpenSession?: () => void; hasButton?: boolean }): Element {
	const measured = measureSubagentCard(
		{
			agentType: "explore",
			description: "Investigate the auth flow",
			isTerminal: true,
			recentCallCount: RECENT_NAMES.length,
			hasRecentCallsButton: opts.hasButton ?? true,
		},
		WIDTH,
		5,
		{ opened: true },
	);
	return parse(
		renderToStaticMarkup(
			<MantineProvider>
				<RenderSubagent
					measured={measured}
					description="Investigate the auth flow"
					agentType="explore"
					recentCallNames={RECENT_NAMES}
					onOpenSession={opts.onOpenSession}
				/>
			</MantineProvider>,
		),
	);
}

it.each([
	{
		outputJson: {
			_metadata: { subagentLaunch: true, subagentNarratorId: "real-child" },
			_text: "<subagent_id>alias</subagent_id>\n\n[Child](nf-agent://open?id=real-child)",
		},
	},
	{ outputJson: "<subagent_id>alias</subagent_id>\n\n[Child](nf-agent://open?id=real-child)" },
	{ _metadata: { subagentNarratorId: "real-child" } },
])(
	"renders an open-session button from the launch receipt with no recent calls or conclusion",
	(receipt) => {
		const [spec] = adaptSegments(
			[
				{
					kind: "tool-run",
					sourceMessages: [],
					items: [
						{
							blockIndex: 0,
							isSubagent: true,
							tc: { toolUseId: "launch", toolName: "Agent", status: "success", ...receipt },
						},
					],
				},
			],
			{ lod: 5 },
		);
		if (!spec) throw new Error("missing launch card");
		const data = spec.data as SubagentCardData;
		expect(data.resultBody).toBeUndefined();
		expect(data.sessionId).toBe("real-child");
		const measured = measureSubagentCard(data, WIDTH, 5);
		const root = parse(
			renderToStaticMarkup(
				<MantineProvider>
					<RenderSubagent description="Inspect" measured={measured} onOpenSession={() => {}} />
				</MantineProvider>,
			),
		);
		expect(root.querySelector("[data-subagent-session]")?.getAttribute("aria-label")).toBe(
			"Open full session",
		);
		expect(root.querySelector("[data-subagent-toggle]")?.getAttribute("aria-expanded")).toBe(
			"false",
		);
		expect(root.querySelector("[data-subagent-launch-status=started]")?.textContent).toBe(
			"Started",
		);
		expect(root.textContent).not.toMatch(/completed|finished/i);
		expect(root.querySelector("button:not([disabled])")).not.toBeNull();
		expect(root.textContent).not.toContain("nf-agent://");
	},
);

it.each([
	{
		status: "fail",
		outputJson: { _text: "Launch denied", _metadata: { subagentLaunch: true } },
		launch: "failed",
		body: "Launch denied",
	},
	{
		status: "fail",
		outputJson: { _text: "Recorded error", _metadata: { subagentNarratorId: "legacy" } },
		launch: null,
		body: "Recorded error",
	},
	{
		status: "success",
		outputJson: [{ type: "text", text: "Recorded result" }],
		launch: null,
		body: "Recorded result",
	},
])(
	"keeps launch failure distinct from a historical terminal result ($body)",
	({ status, outputJson, launch, body }) => {
		const [spec] = adaptSegments(
			[
				{
					kind: "tool-run",
					sourceMessages: [],
					items: [
						{
							blockIndex: 0,
							isSubagent: true,
							tc: { toolUseId: "agent", toolName: "Agent", status, outputJson },
						},
					],
				},
			],
			{ lod: 5 },
		);
		if (!spec) throw new Error("missing agent card");
		const data = spec.data as SubagentCardData;
		expect(data.resultBody?.text).toBe(body);
		const measured = measureSubagentCard(data, WIDTH, 5);
		const root = parse(
			renderToStaticMarkup(
				<MantineProvider>
					<RenderSubagent description="Inspect" status={status} measured={measured} />
				</MantineProvider>,
			),
		);
		expect(
			root
				.querySelector("[data-subagent-launch-status]")
				?.getAttribute("data-subagent-launch-status") ?? null,
		).toBe(launch);
		if (launch) {
			expect(root.textContent).toContain("Launch failed");
			expect(root.querySelector("[data-subagent-session]")).toBeNull();
		} else {
			expect(
				root.querySelector(
					status === "success" ? ".tabler-icon-circle-check" : ".tabler-icon-circle-x",
				),
			).not.toBeNull();
		}
	},
);

it("hides background protocol output without a notice row", () => {
	const measured = measureSubagentCard(
		{
			agentType: "general",
			description: "Background work",
			isBackground: true,
			resultBody: {
				kind: "capped",
				id: "background-result",
				source: "output.main",
				cap: "agent-result",
				text: "<background_task_id>child</background_task_id>\nUse Await to get results.",
				format: "markdown",
				live: false,
				followTarget: { kind: "end" },
			},
		},
		WIDTH,
		5,
		{ opened: true },
	);
	const root = parse(
		renderToStaticMarkup(
			<MantineProvider>
				<RenderSubagent
					measured={measured}
					description="Background work"
					isBackground
					onOpenSession={() => {}}
				/>
			</MantineProvider>,
		),
	);
	expect(root.querySelector('[data-testid="subagent-background-notice"]')).toBeNull();
	expect(root.textContent).not.toContain("background_task_id");
	expect(root.textContent).not.toContain("Use Await");
});

const activityRows = (root: Element) =>
	Array.from(root.querySelectorAll("[data-subagent-activity-open]"));

function actualToolSpec(toolName: "Agent" | "Send", streaming: boolean, message = "hello") {
	const field = toolName === "Send" ? "message" : "prompt";
	const inputJson = streaming
		? {
				_streamingChars: 5,
				_streamingFieldName: field,
				_streamingFieldValue: message,
				description: "inspect",
				template: "explore",
			}
		: { [field]: message, description: "inspect" };
	const item: AdapterToolItem = {
		blockIndex: 0,
		isSubagent: true,
		tc: {
			toolUseId: "actual-call",
			toolName,
			status: "running",
			inputJson,
			outputJson: "# result",
		},
	};
	const specs = adaptSegments([{ kind: "tool-run", items: [item], sourceMessages: [] }], {
		lod: 5,
		isPromptOpen: () => true,
		isTextExpanded: (_key, part) => part === "output.main",
	});
	expect(specs).toHaveLength(1);
	const spec = specs[0];
	if (!spec) throw new Error("actual tool route not found");
	return spec;
}

function actualSubagent(streaming: boolean) {
	const spec = actualToolSpec("Agent", streaming);
	expect(spec.kind).toBe("subagent-card");
	const data = spec.data as SubagentCardData;
	const measured = measureSubagentCard(data, WIDTH, 5, { opened: true });
	const targets = resolveSubagentViewTargets(spec.key, measured);
	const seen: VListViewTarget[] = [];
	const html = renderToStaticMarkup(
		<MantineProvider>
			<RenderSubagent
				measured={measured}
				description={data.description}
				agentType={data.agentType}
				isActive
				viewTargets={targets}
				viewControls={{
					isWrapped: (target) => {
						seen.push(target);
						return true;
					},
					isSourceShown: () => false,
					toggleWrap() {},
					toggleSource() {},
					openFullscreen() {},
				}}
			/>
		</MantineProvider>,
	);
	return { data, measured, seen, root: parse(html) };
}

describe("RenderSubagent — canonical prompt and result wiring", () => {
	it("shows a read-only identity above literal creation text, without execution UI", () => {
		const { data, measured, root, seen } = actualSubagent(true);
		expect(data.promptBody?.source).toBe("input.prompt");
		expect(data.promptBody?.live).toBe(true);
		expect(measured.streamingPrompt?.lines).toEqual(["hello"]);
		const header = root.querySelector("[data-subagent-streaming-header]");
		expect(header?.textContent).toBe("exploreinspect");
		expect(header?.nextElementSibling?.hasAttribute("data-subagent-streaming-prompt")).toBe(true);
		expect(root.querySelector("[data-subagent-streaming-prompt]")?.textContent).toBe("hello");
		expect(root.querySelector("[data-vlist-subagent-viewport]")?.textContent).toBe(
			"exploreinspecthello",
		);
		expect(
			root.querySelector(
				"[data-content-scrollport],button,[data-subagent-summary],[data-subagent-state],[data-nf-tool-timing],[data-subagent-meta]",
			),
		).toBeNull();
		expect(seen).toHaveLength(0);
	});
	it("once the reader opens both details, preserves the two source viewers and controls", () => {
		const { measured, root, seen } = actualSubagent(false);
		expect(measured.promptMeasured?.model.source).toBe("input.prompt");
		expect(measured.promptMeasured?.model.live).toBe(false);
		expect(seen.some((target) => target.slot === "input.prompt")).toBe(true);
		const ports = [...root.querySelectorAll("[data-content-scrollport]")];
		expect(ports).toHaveLength(2);
		expect(ports[0]?.getAttribute("data-content-scrollport")).toBe(
			measured.promptMeasured?.model.id ?? null,
		);
		expect(ports[0]?.textContent).toContain("hello");
		expect(ports[1]?.querySelector("[data-tool-markdown]")).not.toBeNull();
	});
	it("Agent does not treat child execution as prompt streaming", () => {
		const { measured, root } = actualSubagent(false);
		expect(measured.promptMeasured?.model.live).toBe(false);
		expect(root.querySelector("[data-content-scrollport]")?.getAttribute("data-following")).toBe(
			"false",
		);
	});
});

// Send is communication, even when legacy records incorrectly mark it isSubagent.
// Its bounded inline markdown is not a prompt/result pair, while the full-message
// viewer must retain input.message identity and its real input-stream lifecycle.
describe("Send — communication body and full-message target", () => {
	for (const streaming of [true, false]) {
		it(`keeps the message source and live=${streaming} without rendering a child result`, () => {
			const spec = actualToolSpec("Send", streaming, "**hello**");
			expect(spec.kind).toBe("communication-bubble");
			const data = spec.data as CommunicationBubbleData;
			expect(data.message).toBe("**hello**");
			expect(data.messageBody?.source).toBe("input.message");
			expect(data.messageBody?.live).toBe(streaming);
			if (!data.messageBody) throw new Error("missing full-message body");
			const targets = resolveToolDetailModelTargets(spec.key, {
				kind: "sections",
				sections: [{ key: "input.message", label: "message", body: data.messageBody }],
			});
			expect(targets).toHaveLength(1);
			expect(targets[0]?.slot).toBe("input.message");
			expect(targets[0]?.model).toBe(data.messageBody);
			expect(targets[0]?.text).toBe("**hello**");
			const measured = measureCommunicationBubble(data, WIDTH, 5);
			const root = parse(
				renderToStaticMarkup(
					<MantineProvider>
						<RenderCommunicationBubble measured={measured} data={data} />
					</MantineProvider>,
				),
			);
			expect(root.querySelector("[data-vlist-communication-body]")?.textContent).toBe("hello");
			expect(root.querySelector("[data-content-scrollport]")).toBeNull();
			expect(root.textContent).not.toContain("# result");
			expect(root.querySelector("[data-testid='subagent-activity']")).toBeNull();
		});
	}
});

describe("RenderSubagent — recent-call rows open the child session", () => {
	it("renders one interactive row per recent call when a handler is supplied", () => {
		const root = renderCard({ onOpenSession: () => {} });
		const rows = activityRows(root);
		expect(rows).toHaveLength(RECENT_NAMES.length);
		// Buttons, not bare divs — that is what made them unclickable.
		for (const row of rows) {
			expect(row.tagName.toLowerCase()).toBe("button");
			expect(row.hasAttribute("disabled")).toBe(false);
		}
	});

	it("disables the rows when no child session can be opened", () => {
		const root = renderCard({});
		const rows = activityRows(root);
		expect(rows).toHaveLength(RECENT_NAMES.length);
		for (const row of rows) expect(row.hasAttribute("disabled")).toBe(true);
	});

	it("still draws the header open-session button (measure gate)", () => {
		const withButton = renderCard({ onOpenSession: () => {} });
		expect(withButton.querySelector("[data-subagent-session]")?.getAttribute("aria-label")).toBe(
			"Open full session",
		);
		const withoutButton = renderCard({ onOpenSession: () => {}, hasButton: false });
		expect(withoutButton.querySelector("[data-subagent-session]")).toBeNull();
	});
});
