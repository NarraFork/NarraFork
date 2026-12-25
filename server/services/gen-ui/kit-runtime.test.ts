import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalBackend } from "@server/lib/agent/execution/local-backend";
import { canvasTool, genUiParameters } from "@server/lib/agent/tools/gen-ui";
import type { ToolContext } from "@server/lib/agent/types";
import { readGenUiKitNotice } from "@shared/gen-ui-kit";
import type { WorkspaceContext } from "@shared/workspace-context";
import { UNRESTRICTED_RUNTIME_POLICY } from "../agent-runtime/policy";
import { answerGenUiForm, isGenUiFormWaiting } from "./form-wait";
import {
	approveKitRequest,
	getKitRequest,
	getSessionKitAttention,
	resetKitRequestsForTest,
} from "./kit-requests";
import { executeKitAction, type KitToolEnvironment } from "./kit-runtime";
import { resetKitSigningKeyForTest } from "./kit-signature";

const KIT = ".narrafork/gen_ui/kit";
const roots: string[] = [];
beforeEach(() => resetKitRequestsForTest());
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

// Builds are signed with a key in the NarraFork home: keep it out of the developer's.
const savedHome = process.env.NARRAFORK_HOME;
let signingHome = "";
beforeAll(async () => {
	signingHome = await mkdtemp(join(tmpdir(), "nf-ui-kit-tool-home-"));
	process.env.NARRAFORK_HOME = signingHome;
	resetKitSigningKeyForTest();
});
afterAll(async () => {
	if (savedHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = savedHome;
	resetKitSigningKeyForTest();
	await rm(signingHome, { recursive: true, force: true });
});

async function fixture(files: Record<string, string> = {}) {
	const root = await mkdtemp(join(tmpdir(), "nf-ui-kit-tool-"));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(root, path)), { recursive: true });
		await writeFile(join(root, path), content);
	}
	const backend = new LocalBackend();
	const workspace: WorkspaceContext = {
		revision: 1,
		deviceId: "local",
		cwd: root,
		pathFlavor: backend.pathFlavor === "windows" ? "windows" : "posix",
		contextKey: "workspace",
		capabilities: { switchDirectory: true },
	};
	const writes: string[] = [];
	const env: KitToolEnvironment = {
		ctx: { narratorId: "n", signal: new AbortController().signal } as ToolContext,
		backend,
		workspace,
		check: async () => {},
		authorizeRead: async () => {},
		authorizeWrite: async (path) => {
			writes.push(path);
		},
	};
	return { root, env, writes };
}
const notice = (result: { metadata?: Record<string, unknown> }) =>
	readGenUiKitNotice(result.metadata?.genUiKit);
/** The workspace-relative bundle path a failed build says it did not produce. */
function bundlePath(output: string): string {
	const match = /dist\/kit-[0-9a-f]{12}\.js/.exec(output);
	if (!match) throw new Error(`no bundle path in: ${output.slice(0, 200)}`);
	return `${KIT}/${match[0]}`;
}
/** Stands in for Vite: counts its runs and writes `js` (unless null) while running. */
function vite(js: string | null) {
	const runs: string[] = [];
	const runCommand: NonNullable<KitToolEnvironment["runCommand"]> = async ({ bundlePath }) => {
		runs.push(bundlePath);
		await mkdir(dirname(bundlePath), { recursive: true });
		if (js !== null) await writeFile(bundlePath, js);
		return { code: 0, log: "" };
	};
	return { runs, runCommand };
}
/** Ask, confirm as the user, and complete a build whose output the stand-in writes. */
async function buildWithApproval(env: KitToolEnvironment) {
	const asked = await executeKitAction({ action: "kit_build" }, env);
	approveKitRequest("n", notice(asked)?.request?.id as string);
	const built = await executeKitAction(
		{ action: "kit_build" },
		{ ...env, runCommand: vite("1").runCommand },
	);
	if (built.isError) throw new Error(built.output);
}
const KIT_JSON = JSON.stringify({ version: 1, components: [{ name: "Pill", from: "./Pill" }] });

describe("GenUI tool schema", () => {
	test("the first tool description gates kit_build on a project-specific prototype", () => {
		const description = String(canvasTool.description);
		const introduction = description.slice(0, 512);
		expect(introduction).toContain("Do not suggest a component kit");
		expect(introduction).toContain("explicitly requests a prototype matching this project's UI");
		expect(introduction).toContain("Reuse an existing kit");
	});
	test("simple choices use the native questionnaire rather than a new canvas", () => {
		expect(canvasTool.description).toContain("For simple A/B choices prefer AskUserQuestion");
	});
	test("each action accepts exactly its own fields", () => {
		const ok = [
			{ action: "render", source: "<Stack />" },
			{ action: "render", title: "Plans", size: "lg", source: "<Stack />" },
			{ action: "kit_status" },
			{ action: "kit_build" },
			{ action: "kit_build", skip_build: true },
			{ action: "create", prefix: "demo" },
			{ action: "show", path: "x" },
			{ action: "show", path: "x", title: "Login", display: "panel" },
		];
		for (const input of ok) expect(genUiParameters.safeParse(input).success).toBe(true);
		const bad = [
			{ action: "render" },
			{ action: "render", source: "<a/>", path: "x" },
			{ action: "render", source: "<a/>", size: "xl" },
			{ action: "kit_status", source: "<a/>" },
			{ action: "kit_build", prefix: "x" },
			{ action: "create", prefix: "demo", source: "<a/>" },
			{ action: "show", path: "x", source: "<a/>" },
			{ action: "show", path: "x", display: "modal" },
			{ action: "render", source: "x".repeat(12_001) },
			{ action: "build" },
		];
		for (const input of bad) expect(genUiParameters.safeParse(input).success).toBe(false);
	});

	test("source is declared last so the fields that size the card stream first", () => {
		const keys = Object.keys(genUiParameters.shape);
		expect(keys.at(-1)).toBe("source");
		expect(keys.indexOf("size")).toBeLessThan(keys.indexOf("source"));
		expect(keys.indexOf("title")).toBeLessThan(keys.indexOf("source"));
	});
});

describe("render", () => {
	test("accepts built-in components and HTML, and reports which kit drew it", async () => {
		const { env } = await fixture();
		const result = await executeKitAction(
			{
				action: "render",
				title: "Plans",
				source: '<Stack gap="sm"><Title order={4}>Plans</Title><p>ok</p><Tabs.List /></Stack>',
			},
			env,
		);
		expect(result.isError).toBeFalsy();
		expect(result.title).toBe("Plans");
		expect(result.output).toContain("built-in Mantine component kit (4 elements)");
		expect(result.metadata?.genUiInline).toEqual({ version: 1, kit: "builtin" });
		expect(result.metadata?.genUiKit).toBeUndefined();
	});

	test("unknown tags become placeholders and the model is told what it probably meant", async () => {
		const { env } = await fixture();
		const result = await executeKitAction(
			{
				action: "render",
				source: "<Stack><TextImput /><Acordion /><AcmeWidget /><script>x</script></Stack>",
			},
			env,
		);
		expect(result.isError).toBeFalsy();
		expect(result.metadata?.genUiInline).toEqual({ version: 1, kit: "builtin" });
		expect(result.output).toContain("drawn as dashed placeholders");
		expect(result.output).toContain("<TextImput>: did you mean <TextInput>");
		expect(result.output).toContain("<Acordion>: did you mean <Accordion>");
		expect(result.output).toContain("<AcmeWidget>: no similar component");
		expect(result.output).toContain("<script>: not an allowed HTML tag");
	});

	test("state read but never bound is pointed out", async () => {
		const { env } = await fixture();
		const result = await executeKitAction(
			{
				action: "render",
				source:
					'<Stack><Slider bind="radius" /><Card radius={$radius}>{$radius} {$size}</Card></Stack>',
			},
			env,
		);
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain('Nothing binds $size, so it shows nothing: add bind="size"');
		expect(result.output).not.toContain("$radius,");
	});

	test("a bind on an element inside a list prop counts", async () => {
		const { env } = await fixture();
		const result = await executeKitAction(
			{
				action: "render",
				source: '<Stack><Group items={[<TextInput bind="q" />]} /><Text>{$q}</Text></Stack>',
			},
			env,
		);
		expect(result.output).not.toContain("Nothing binds");
	});

	test("wait holds the call until the user answers the form", async () => {
		const { env } = await fixture();
		const toolCallId = "form-row";
		env.ctx = {
			...env.ctx,
			currentToolUseId: "form-1",
			toolCallBinding: { toolCallId, attempt: 1 },
		} as ToolContext;
		const source =
			'<Stack><TextInput bind="name" defaultValue="Ada" /><Button onClick={submit("Done")}>Send</Button></Stack>';
		const pending = executeKitAction({ action: "render", source, wait: true }, env);
		// The wait registers once the markup has been checked.
		for (let i = 0; i < 50 && !isGenUiFormWaiting("n", "form-1", toolCallId); i++)
			await Bun.sleep(10);
		expect(answerGenUiForm("n", "form-1", { status: "closed" }, "")).toBe(false);
		expect(
			answerGenUiForm(
				"n",
				"form-1",
				{
					status: "submitted",
					message: "Done",
					fields: { name: "Ada L" },
				},
				toolCallId,
			),
		).toBe(true);
		const result = await pending;
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain('The user submitted the form ("Done").');
		expect(result.output).toContain('"name": "Ada L"');
		expect(result.metadata?.genUiForm).toEqual({ version: 1, status: "submitted" });
		expect(result.metadata?.genUiInline).toBeDefined();
	});

	test("wait needs a submit control, and a session someone can answer in", async () => {
		const { env } = await fixture();
		env.ctx = { ...env.ctx, currentToolUseId: "form-2" } as ToolContext;
		const noSubmit = await executeKitAction(
			{ action: "render", source: '<Stack><TextInput bind="name" /></Stack>', wait: true },
			env,
		);
		expect(noSubmit.isError).toBe(true);
		expect(noSubmit.output).toContain("wait: true needs a submit() control");
		const form = {
			action: "render",
			source: "<Button onClick={submit()}>Go</Button>",
			wait: true,
		} as const;
		const unbound = await executeKitAction(form, env);
		expect(unbound.isError).toBe(true);
		expect(unbound.output).toContain("cannot wait for a form");
		// A delegated session's policy ceiling disables questions; that is what forbids waiting.
		env.ctx = {
			...env.ctx,
			toolCallBinding: { toolCallId: "form-row", attempt: 1 },
			runtimePolicy: {
				...UNRESTRICTED_RUNTIME_POLICY,
				capabilities: { ...UNRESTRICTED_RUNTIME_POLICY.capabilities, askUserQuestion: "disabled" },
			},
		} as ToolContext;
		const subagent = await executeKitAction(form, env);
		expect(subagent.isError).toBe(true);
		expect(subagent.output).toContain("wait: true is unavailable");
	});

	test("markup with nothing renderable is rejected", async () => {
		const { env } = await fixture();
		for (const source of ["   ", "just some prose", "<Stack"])
			await expect(executeKitAction({ action: "render", source }, env)).rejects.toThrow(
				"no elements to render",
			);
	});

	test("no build prompts for frontend workspaces, unbuilt kits or stale bundles", async () => {
		const { env, root } = await fixture({ "package.json": "{}" });
		const render = async (runtime: string) => {
			const result = await executeKitAction({ action: "render", source: "<div />" }, env);
			expect(result.metadata?.genUiInline).toEqual({ version: 1, kit: runtime });
			expect(result.metadata?.genUiKit).toBeUndefined();
			expect(result.output).not.toMatch(/confirm|kit_build|has been asked/);
			expect(getKitRequest("n", "workspace")).toBeNull();
		};
		await render("builtin");
		await mkdir(join(root, KIT), { recursive: true });
		const manifest = join(root, KIT, "kit.json");
		await writeFile(manifest, KIT_JSON);
		await render("builtin");
		await buildWithApproval(env);
		await writeFile(manifest, `${KIT_JSON}\n`);
		expect(notice(await executeKitAction({ action: "kit_status" }, env))?.state).toBe("stale");
		await render("project");
	});

	test("renders never repeat an explicit build request or its approval", async () => {
		const { env } = await fixture({ [`${KIT}/kit.json`]: KIT_JSON });
		const request = notice(await executeKitAction({ action: "kit_build" }, env))?.request;
		if (!request) throw new Error("Expected a build request");
		for (const state of ["pending", "approved"]) {
			if (state === "approved") approveKitRequest("n", request.id);
			const result = await executeKitAction({ action: "render", source: "<Stack />" }, env);
			expect(result.metadata?.genUiKit).toBeUndefined();
			expect(result.output).not.toMatch(/confirm|approved|kit_build/);
			expect(getKitRequest("n", "workspace")).toMatchObject({ id: request.id, state });
		}
	});

	test("a built project kit replaces the built-in component set", async () => {
		const { env } = await fixture({ [`${KIT}/kit.json`]: KIT_JSON });
		await buildWithApproval(env);
		const own = await executeKitAction({ action: "render", source: "<Pill>new</Pill>" }, env);
		expect(own.isError).toBeFalsy();
		expect(own.metadata?.genUiInline).toEqual({ version: 1, kit: "project" });
		// Mantine is no longer what this workspace renders with.
		const foreign = await executeKitAction({ action: "render", source: "<Stack />" }, env);
		expect(foreign.isError).toBe(true);
		expect(foreign.output).toContain("project kit provides: Pill");
	});
});

describe("kit_build confirmation", () => {
	test("a missing or malformed manifest never prompts the user to build", async () => {
		const { env, root } = await fixture();
		await mkdir(join(root, KIT), { recursive: true });
		for (const content of [undefined, "{"]) {
			if (content) await writeFile(join(root, KIT, "kit.json"), content);
			const result = await executeKitAction({ action: "kit_build" }, env);
			expect(result.isError).toBe(true);
			expect(result.output).toContain("No build requested");
			expect(getKitRequest("n", "workspace")).toBeNull();
		}
	});
	test("a manifest broken after the approval keeps it and says what to fix", async () => {
		const { env, root } = await fixture({ [`${KIT}/kit.json`]: KIT_JSON });
		const asked = await executeKitAction({ action: "kit_build" }, env);
		const id = notice(asked)?.request?.id as string;
		approveKitRequest("n", id);
		await writeFile(join(root, KIT, "kit.json"), "{");
		const { runs, runCommand } = vite("1");
		const broken = await executeKitAction({ action: "kit_build" }, { ...env, runCommand });
		expect(broken.isError).toBe(true);
		expect(broken.output).toContain("approval still stands");
		expect(broken.output).not.toMatch(/No build requested|Do not suggest/);
		expect(notice(broken)?.request).toMatchObject({ id, state: "approved" });
		await writeFile(join(root, KIT, "kit.json"), KIT_JSON);
		expect(runs).toEqual([]);
		const built = await executeKitAction({ action: "kit_build" }, { ...env, runCommand });
		expect(built.isError).toBeFalsy();
		expect(runs).toHaveLength(1);
	});
	test("a manifest referencing files outside the workspace fails before asking for approval", async () => {
		const { root, env, writes } = await fixture({ [`${KIT}/kit.json`]: KIT_JSON });
		for (const fields of [
			{ components: [{ name: "Pill", from: "../../../../outside/Pill" }] },
			{ components: [{ name: "Pill", from: "C:\\outside\\Pill" }] },
			{ styles: ["../../../../external.css"] },
			{ setup: "..\\..\\..\\..\\outside\\setup.tsx" },
		]) {
			await writeFile(
				join(root, KIT, "kit.json"),
				JSON.stringify({ ...JSON.parse(KIT_JSON), ...fields }),
			);
			const result = await executeKitAction({ action: "kit_build" }, env);
			expect(result.isError).toBe(true);
			expect(result.output).toContain("outside the workspace");
			expect(notice(result)?.request).toBeUndefined();
			expect(getKitRequest("n", "workspace")).toBeNull();
		}
		expect(writes).toEqual([]);
	});
	test("without the user's confirmation nothing is generated or run", async () => {
		const { env, root, writes } = await fixture({ [`${KIT}/kit.json`]: KIT_JSON });
		env.ctx.currentToolUseId = "use";
		env.ctx.toolCallBinding = { toolCallId: "row", attempt: 1 };
		const result = await executeKitAction({ action: "kit_build" }, env);
		const item = await getSessionKitAttention("n", async () => env.workspace);
		expect(item).toMatchObject({
			id: `kit:${notice(result)?.request?.id}`,
			toolName: "Canvas",
			toolCallId: "row",
			toolUseId: "use",
			blocking: false,
		});
		expect(item?.messageId).toBeUndefined();
		expect(result.isError).toBeFalsy();
		expect(result.output).toContain("waiting for the user's confirmation");
		expect(notice(result)?.request).toMatchObject({ kind: "build", state: "pending" });
		expect(writes).toEqual([]);
		expect(existsSync(join(root, KIT, "entry.generated.ts"))).toBe(false);
		// Calling again does not stack requests or slip through.
		const again = await executeKitAction({ action: "kit_build" }, env);
		expect(notice(again)?.request?.id).toBe(notice(result)?.request?.id as string);
		expect(writes).toEqual([]);
	});

	test("after confirmation it builds once; a failure keeps the approval, a success spends it", async () => {
		const { env, root } = await fixture({ [`${KIT}/kit.json`]: KIT_JSON });
		// skip_build still parses, and before approval it only asks, as any kit_build does.
		const asked = await executeKitAction({ action: "kit_build", skip_build: true }, env);
		expect(asked.isError).toBeFalsy();
		expect(asked.output).toContain("waiting for the user's confirmation");
		approveKitRequest("n", notice(asked)?.request?.id as string);
		// The build writes nothing: it fails, and the agent may retry without re-asking.
		const empty = vite(null);
		const failed = await executeKitAction(
			{ action: "kit_build" },
			{ ...env, runCommand: empty.runCommand },
		);
		expect(empty.runs).toHaveLength(1);
		expect(failed.isError).toBe(true);
		expect(failed.output).toContain("approval still stands");
		// No route to a bundle the agent built itself is offered.
		expect(failed.output).not.toContain("skip_build");
		expect(getKitRequest("n", "workspace")?.state).toBe("approved");

		// The agent puts a bundle where the build writes and asks for it to be recorded.
		const planted = join(root, bundlePath(failed.output));
		await writeFile(planted, "globalThis.__nfKit = { planted: true };");
		const spy = vite("never");
		const refused = await executeKitAction(
			{ action: "kit_build", skip_build: true },
			{ ...env, runCommand: spy.runCommand },
		);
		expect(refused.isError).toBe(true);
		expect(refused.output).toContain("without skip_build");
		expect(refused.output).toContain("signs the result");
		expect(spy.runs).toEqual([]);
		expect(getKitRequest("n", "workspace")?.state).toBe("approved");
		expect(existsSync(join(root, KIT, "dist/kit.meta.json"))).toBe(false);
		expect((await executeKitAction({ action: "kit_status" }, env)).output).toContain(
			"Project component kit: unbuilt",
		);
		// Nor does a real build that leaves the planted file alone adopt it.
		await writeFile(planted, "globalThis.__nfKit = { planted: true };");
		const untouched = await executeKitAction(
			{ action: "kit_build" },
			{ ...env, runCommand: vite(null).runCommand },
		);
		expect(untouched.isError).toBe(true);
		expect(notice(untouched)?.state).toBe("unbuilt");
		expect(getKitRequest("n", "workspace")?.state).toBe("approved");

		const built = await executeKitAction(
			{ action: "kit_build" },
			{ ...env, runCommand: vite("1").runCommand },
		);
		expect(built.isError).toBeFalsy();
		expect(built.output).toContain("Built the component kit: 1 components");
		expect(notice(built)).toEqual({ state: "ready" });
		expect(getKitRequest("n", "workspace")).toBeNull();
		// The next build is a new decision for the user.
		const next = await executeKitAction({ action: "kit_build" }, env);
		expect(next.output).toContain("waiting for the user's confirmation");
		expect(notice(next)?.request).toMatchObject({ kind: "update", state: "pending" });
	});
});

describe("kit_status", () => {
	test("explains how to author a kit when there is none", async () => {
		const { env } = await fixture();
		const result = await executeKitAction({ action: "kit_status" }, env);
		expect(result.output).toContain("No project component kit");
		expect(result.output).toContain("explicitly requests a prototype");
		expect(getKitRequest("n", "workspace")).toBeNull();
		expect(result.output).toContain("kit.json");
		expect(result.output).toContain('{action:"kit_build"}');
	});

	test("lists the catalog and whether a build is pending", async () => {
		const { env } = await fixture({
			[`${KIT}/kit.json`]: JSON.stringify({
				version: 1,
				components: [{ name: "Pill", from: "./Pill", description: "Rounded label" }],
			}),
		});
		await executeKitAction({ action: "kit_build" }, env);
		const result = await executeKitAction({ action: "kit_status" }, env);
		expect(result.output).toContain("Project component kit: unbuilt");
		expect(result.output).toContain("File apps run offline, including with a project kit");
		expect(result.output).toContain("<Pill> — Rounded label");
		expect(result.output).toContain("Do not build until they confirm");
		expect(notice(result)?.request).toBeUndefined();
		expect(getKitRequest("n", "workspace")?.state).toBe("pending");
	});
});
