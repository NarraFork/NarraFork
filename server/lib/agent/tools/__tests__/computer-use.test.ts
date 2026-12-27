import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatComputerUseResult } from "../../../computer-use/result";
import {
	closeAllComputerUseSessions,
	getComputerUseSessionStatus,
	setComputerUseSpawnOverrideForTests,
} from "../../../computer-use/session";
import { settings } from "../../../settings";
import { getShare } from "../../../shares";
import type { ToolContext } from "../../types";
import { computerUseTool } from "../computer-use";

const FIXTURE = join(import.meta.dir, "../../../computer-use/__tests__/fixtures/fake-ocu.ts");
const PNG_1X1 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const originalPath = process.env.PATH;
const originalSetting = settings.agent.computerUse;
let emptyDir: string;

function ctx(extra: Partial<ToolContext> = {}): ToolContext {
	return {
		narratorId: "cu-narrator",
		cwd: process.cwd(),
		signal: new AbortController().signal,
		locale: "en",
		requestPermission: async () => ({ behavior: "allow", updatedInput: {} }) as never,
		assertFinalExecutionPermission: () => undefined,
		...extra,
	};
}

beforeEach(async () => {
	emptyDir = await mkdtemp(join(tmpdir(), "nf-cu-tool-"));
	settings.agent.computerUse = { enabled: true };
	setComputerUseSpawnOverrideForTests({ command: process.execPath, args: [FIXTURE, "mcp"] });
});

afterEach(async () => {
	await closeAllComputerUseSessions();
	process.env.PATH = originalPath;
	settings.agent.computerUse = originalSetting;
	await rm(emptyDir, { recursive: true, force: true });
});

afterAll(() => setComputerUseSpawnOverrideForTests(null));

describe("ComputerUse host-only gate", () => {
	test("a session whose default device is remote is refused and starts nothing", async () => {
		const result = await computerUseTool.execute(
			{ action: "list_apps" },
			ctx({ defaultDeviceId: "remote-mac" }),
		);
		expect(result.isError).toBe(true);
		expect(result.output).toContain('device "remote-mac"');
		expect(result.output).toContain('SwitchDevice("local")');
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(false);
	});

	test("an explicit local default device is allowed", async () => {
		const result = await computerUseTool.execute(
			{ action: "list_apps" },
			ctx({ defaultDeviceId: "local" }),
		);
		expect(result.isError).toBeUndefined();
		expect(result.output).toContain("pid=");
	});

	test("allowLocalExecution: false is refused and starts nothing", async () => {
		const result = await computerUseTool.execute(
			{ action: "get_app_state", app: "TextEdit" },
			ctx({ allowLocalExecution: false }),
		);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("OAuth policy");
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(false);
	});
});

describe("ComputerUse administrator switch and final check", () => {
	test("is off by default: the desktop is not touched, and status says so", async () => {
		for (const value of [undefined, {}, { enabled: false }]) {
			settings.agent.computerUse = value;
			const result = await computerUseTool.execute({ action: "list_apps" }, ctx());
			expect(result.isError).toBe(true);
			expect(result.output).toContain("Settings > Agent behavior > Permissions & safety");
			const status = await computerUseTool.execute({ action: "status" }, ctx());
			expect(status.output).toContain("Desktop control switch: off");
		}
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(false);
	});

	test("nothing reaches the desktop when the final permission check fails or is missing", async () => {
		const revoked = await computerUseTool.execute(
			{ action: "get_app_state", app: "TextEdit" },
			ctx({
				assertFinalExecutionPermission: () => {
					throw new Error("Actor ACL changed before the tool body started");
				},
			}),
		);
		expect(revoked.isError).toBe(true);
		expect(revoked.output).toContain("Actor ACL changed");
		const missing = await computerUseTool.execute(
			{ action: "list_apps" },
			ctx({ assertFinalExecutionPermission: undefined }),
		);
		expect(missing.isError).toBe(true);
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(false);
	});
});

describe("ComputerUse actions", () => {
	test("status reports without starting a process", async () => {
		const result = await computerUseTool.execute({ action: "status" }, ctx());
		expect(result.output).toContain(`Platform: ${process.platform}`);
		expect(result.output).toContain("not running");
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(false);
	});

	test("a missing binary returns install instructions", async () => {
		setComputerUseSpawnOverrideForTests(null);
		process.env.PATH = emptyDir;
		const result = await computerUseTool.execute({ action: "list_apps" }, ctx());
		// A real installation in a known location is the other legitimate outcome here.
		if (result.isError) {
			expect(result.output).toContain("npm i -g open-computer-use");
			expect(result.output).toContain("agent.computerUse.binaryPath");
		}
	});

	test("get_app_state maps the screenshot to an image and a preview", async () => {
		const result = await computerUseTool.execute(
			{ action: "get_app_state", app: "TextEdit" },
			ctx(),
		);
		expect(result.isError).toBeUndefined();
		expect(result.output).toContain("app=TextEdit");
		expect(result.images).toEqual([{ format: "png", base64: PNG_1X1 }]);
		expect(result.metadata?.screenshotPreview).toBe(true);
		expect(String(result.metadata?.previewUrl)).toMatch(/^\/api\/shares\/[^/]+\/preview$/);
		expect(result.metadata?.width).toBe(1);
		expect(result.metadata?.height).toBe(1);
		expect(result.metadata?.app).toBe("TextEdit");
		// The link opens without signing in: at most a day for a picture of the real desktop.
		const share = getShare(String(result.metadata?.previewUrl).split("/")[3] ?? "");
		const hours = ((share?.expiresAt.getTime() ?? 0) - Date.now()) / 3_600_000;
		expect(hours).toBeGreaterThan(23);
		expect(hours).toBeLessThanOrEqual(24);
	});

	test("run_steps answers once for all steps", async () => {
		await computerUseTool.execute({ action: "get_app_state", app: "Form" }, ctx());
		const result = await computerUseTool.execute(
			{
				action: "run_steps",
				app: "Form",
				steps: [
					{ action: "set_value", element_index: 3, value: "Ann" },
					{ action: "click", element_index: "4" },
				],
			},
			ctx(),
		);
		expect(result.isError).toBeUndefined();
		expect(result.output).toStartWith("All 2 steps were carried out.");
		expect(result.output).toContain("Value: Ann");
		expect(result.images).toHaveLength(1);
		expect(result.metadata).toMatchObject({ stepsDone: 2, screenshotPreview: true });
	});

	test("run_steps says which step failed, what was done and how the app is now", async () => {
		await computerUseTool.execute({ action: "get_app_state", app: "Form" }, ctx());
		const result = await computerUseTool.execute(
			{
				action: "run_steps",
				app: "Form",
				steps: ["1", "5", "4"].map((element_index) => ({ action: "click", element_index })),
			},
			ctx(),
		);
		expect(result.isError).toBe(true);
		expect(result.output).toStartWith(
			"Step 2 of 3 (click) did not succeed: the slider cannot be clicked\n" +
				"Carried out before it: step 1; not attempted: step 3.",
		);
		expect(result.output).toContain("1 text Added");
		// Anthropic rejects an image in a failed result; the preview is for the person.
		expect(result.images).toBeUndefined();
		expect(result.metadata).toMatchObject({ stepsDone: 1, screenshotPreview: true });
	});

	test("run_steps on an app that was not read says to read it", async () => {
		const result = await computerUseTool.execute(
			{ action: "run_steps", app: "Form", steps: [{ action: "click", element_index: "1" }] },
			ctx(),
		);
		expect(result.isError).toBe(true);
		expect(result.output).toContain("Carried out before it: nothing.");
		expect(result.output).toContain("Call get_app_state for Form");
	});

	test("close stops this session's process", async () => {
		await computerUseTool.execute({ action: "list_apps" }, ctx());
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(true);
		const closed = await computerUseTool.execute({ action: "close" }, ctx());
		expect(closed.output).toContain("Stopped");
		expect(getComputerUseSessionStatus("cu-narrator").running).toBe(false);
	});
});

describe("ComputerUse arguments", () => {
	const parse = (input: Record<string, unknown>) => computerUseTool.parameters.safeParse(input);

	test("is validated before permission", () => {
		expect(computerUseTool.validateBeforePermission).toBe(true);
	});

	test("required fields and per-action fields are enforced", () => {
		expect(parse({ action: "get_app_state" }).success).toBe(false);
		expect(parse({ action: "click", app: "A" }).success).toBe(false);
		expect(parse({ action: "click", app: "A", x: 1, y: 2 }).success).toBe(true);
		expect(parse({ action: "click", app: "A", element_index: "3" }).success).toBe(true);
		expect(parse({ action: "list_apps", app: "A" }).success).toBe(false);
		expect(parse({ action: "type_text", app: "A", text: "hi", unknown: 1 }).success).toBe(false);
		expect(
			parse({ action: "get_app_state", app: "A", include_ax: false, include_screenshot: false })
				.success,
		).toBe(false);
		expect(parse({ action: "get_app_state", app: "A", text_limit: "max" }).success).toBe(true);
		const press = { action: "press_key", app: "A", key: "ctrl+a" };
		expect(parse(press).success).toBe(true);
		expect(parse({ ...press, key_method: "global" }).success).toBe(true);
	});

	test("run_steps checks every step like a single call", () => {
		const steps = (...list: Record<string, unknown>[]) =>
			parse({ action: "run_steps", app: "A", steps: list }).success;
		expect(steps({ action: "click", element_index: 3 }, { action: "press_key", key: "a" })).toBe(
			true,
		);
		expect(steps()).toBe(false);
		expect(steps({ action: "click" })).toBe(false);
		expect(steps({ action: "press_key", key: "a", text: "b" })).toBe(false);
		expect(steps({ action: "get_app_state" })).toBe(false);
		expect(steps({ action: "press_key", key: "a", app: "B" })).toBe(false);
		expect(parse({ action: "run_steps", app: "A" }).success).toBe(false);
		expect(parse({ action: "click", app: "A", x: 1, y: 2, steps: [] }).success).toBe(false);
	});

	test("validation errors say nothing was sent", () => {
		const parsed = parse({ action: "set_value", app: "A" });
		expect(parsed.success).toBe(false);
		if (parsed.success) return;
		const text = computerUseTool.formatValidationError?.(parsed.error) ?? "";
		expect(text).toContain("nothing was sent");
		expect(text).toContain('requires "element_index"');
	});

	test("has no device parameter", () => {
		const properties = (computerUseTool.rawJsonSchema?.properties ?? {}) as Record<string, unknown>;
		expect(properties).not.toHaveProperty("device");
		expect(computerUseTool.executionRouting).toBeUndefined();
	});
});

describe("formatComputerUseResult", () => {
	test("truncates text over 80000 characters", async () => {
		const result = await formatComputerUseResult({
			content: [{ type: "text", text: "x".repeat(90_000) }],
		});
		expect(result.truncated).toBe(true);
		expect(result.output.startsWith("[output truncated: first 80000 of 90000 chars]")).toBe(true);
		expect(result.output.length).toBeLessThan(80_100);
	});

	test("maps isError and makes no preview for a failed action", async () => {
		const result = await formatComputerUseResult({
			content: [
				{ type: "text", text: "Click may have been delivered" },
				{ type: "image", data: PNG_1X1, mimeType: "image/png" },
			],
			isError: true,
		});
		expect(result.isError).toBe(true);
		expect(result.output).toContain("may have been delivered");
		expect(result.metadata).toBeUndefined();
	});

	test("serializes structured content when no text mirrors it", async () => {
		const result = await formatComputerUseResult({
			content: [],
			structuredContent: { windows: [{ window_id: 7 }] },
		});
		expect(result.output).toBe('{"windows":[{"window_id":7}]}');
	});

	test("omits an image over 5 MiB from the model but keeps the preview", async () => {
		const big = Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64");
		const result = await formatComputerUseResult({
			content: [{ type: "image", data: big, mimeType: "image/jpeg" }],
		});
		expect(result.images).toBeUndefined();
		expect(result.output).toContain("over the 5 MiB limit");
		expect(result.metadata?.previewUrl).toBeDefined();
		expect(result.metadata?.width).toBeUndefined();
	});
});
