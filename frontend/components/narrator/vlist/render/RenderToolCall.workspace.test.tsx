import { beforeAll, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { classifyToolDetail } from "@shared/pretext-layout/tool-detail";
import { parseHTML } from "linkedom";
import { renderToStaticMarkup } from "react-dom/server";
import { getCategory, getSummary } from "../../tool-call/tool-display";
import { installCanvasStub } from "../measure/test-canvas-stub";

let measureToolCall: typeof import("../measure/measure-tool-call").measureToolCall;
let RenderToolCall: typeof import("./RenderToolCall").RenderToolCall;
beforeAll(async () => {
	installCanvasStub();
	measureToolCall = (await import("../measure/measure-tool-call")).measureToolCall;
	RenderToolCall = (await import("./RenderToolCall")).RenderToolCall;
});

test("a pending removal wraps the complete target above the approval form even at L1", async () => {
	const { predictInlinePermission } = await import("../vlist-permission-prediction");
	const { toolCardInnerWidth } = await import("../measure/measure-tool-call");
	const toolName = "RemoveWorktree";
	const path = `/repo/${"nested/".repeat(15)}.worktrees/feature`;
	const inputJson = { path };
	const labels = { workspaceRemove: "删除工作树" };
	const category = getCategory(toolName);
	if (category !== "workspace") throw new Error("Workspace category missing");
	const data = {
		toolName,
		summary: getSummary(toolName, inputJson, undefined, labels),
		category,
		status: "pending",
		detail: classifyToolDetail({
			previewId: toolName,
			toolName,
			category,
			status: "pending",
			hasPendingPermission: true,
			inputJson,
			labels,
		}),
	} as const;
	const measure = (width: number) => {
		const prediction = predictInlinePermission(
			{ id: "r", toolName, inputJson, decisionReason: `删除工作树 "${path}"，保留分支。` },
			{ innerWidth: toolCardInnerWidth(width, false), canDecide: true },
		);
		if (!prediction) throw new Error("Missing removal approval form");
		return measureToolCall({ ...data, permissionForm: { prediction } }, width, 1, {
			hasPendingPermission: true,
			opened: false,
		});
	};
	const narrow = measure(240);
	const wide = measure(1200);
	expect(narrow.effectiveOpened).toBe(true);
	expect(narrow.permissionTop).toBeGreaterThan(wide.permissionTop);
	expect(narrow.permissionFormHeight).toBeGreaterThan(wide.permissionFormHeight);
	const html = renderToStaticMarkup(
		<MantineProvider forceColorScheme="dark">
			<RenderToolCall measured={narrow} />
		</MantineProvider>,
	);
	const { document } = parseHTML(html);
	const text = [...document.querySelectorAll(".vlist-tc-meta-row")].map((el) => el.textContent);
	expect(text.join("")).toBe(`${labels.workspaceRemove}${path}`);
});

for (const toolName of [
	"Worktree",
	"CreateWorktree",
	"AttachWorktree",
	"GetWorktreeOperation",
	"SwitchWorkingDirectory",
]) {
	test(`${toolName} paints plain custom rows through the real measure/render chain`, () => {
		const inputJson =
			toolName !== "SwitchWorkingDirectory"
				? { action: "create", destinationPath: "/repo/new", branch: { name: "fix/new" } }
				: { target: { cwd: "/repo/new" } };
		const outputJson =
			toolName !== "SwitchWorkingDirectory"
				? {
						_text: JSON.stringify({
							outcome: "created",
							worktree: { path: "/repo/new", branch: "refs/heads/fix/new" },
						}),
					}
				: {
						_text: JSON.stringify({
							changed: true,
							previous: { cwd: "/repo/old" },
							current: { cwd: "/repo/new", workspaceKey: "private-key" },
						}),
					};
		const category = getCategory(toolName);
		expect(category).toBe("workspace");
		if (category !== "workspace") throw new Error("Workspace category missing");
		const measured = measureToolCall(
			{
				toolName,
				summary: getSummary(toolName, inputJson),
				category,
				status: "success",
				detail: classifyToolDetail({
					previewId: toolName,
					toolName,
					category,
					inputJson,
					outputJson,
				}),
			},
			600,
			5,
		);
		const html = renderToStaticMarkup(
			<MantineProvider forceColorScheme="dark">
				<RenderToolCall measured={measured} />
			</MantineProvider>,
		);
		const { document } = parseHTML(html);
		expect(document.textContent ?? html).toContain("/repo/new");
		expect(html).not.toContain("private-key");
		expect(document.querySelectorAll(".mantine-Badge-root")).toHaveLength(0);
		expect(measured.detail?.height).toBeGreaterThan(0);
	});
}
