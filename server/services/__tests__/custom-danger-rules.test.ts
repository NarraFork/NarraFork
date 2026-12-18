import { afterEach, describe, expect, test } from "bun:test";
import type { BashAnalysis } from "../../lib/agent/bash-analyze";
import { buildDangerReflectionPrompt } from "../../lib/agent/loop";
import { settings } from "../../lib/settings";
import { classifyBuiltinDanger, classifyDanger } from "../narrator-permission";

const originalRules = settings.agent.dangerReflectionRules;

afterEach(() => {
	settings.agent.dangerReflectionRules = originalRules;
});

/** 只填判定用得到的字段：自定义规则读 `commands[].text`/`fullText`，内置判定读其余字段。 */
function analysis(texts: string[], dangerousPatterns: string[] = []): BashAnalysis {
	return {
		commands: texts.map((text) => ({ tokens: text.split(" "), text, fullText: text })),
		filePaths: [],
		allWhitelisted: true,
		nonWhitelisted: [],
		dangerousPatterns,
		hasEnvInjection: false,
		hasWriteOperation: false,
	} as unknown as BashAnalysis;
}

/** 命令节点与其含重定向的完整文本不同的那种分析结果（`echo hi > /tmp/x` 的真实形态）。 */
function redirectedAnalysis(text: string, fullText: string): BashAnalysis {
	return {
		...analysis([text]),
		commands: [{ tokens: text.split(" "), text, fullText }],
	} as BashAnalysis;
}

function setRules(rules: Array<Record<string, unknown>>) {
	settings.agent.dangerReflectionRules = rules as unknown as typeof originalRules;
}

describe("自定义危险反思规则接入 classifyDanger", () => {
	test("正则只用于匹配，反思保留等级、提示和命中的子命令", () => {
		const pattern = "^git (commit|push).*$";
		setRules([
			{
				id: "r1",
				pattern,
				severity: "medium",
				prompt: "反思当前分支是否合理",
				enabled: true,
			},
		]);

		const input = { command: "git status && git push" };
		const danger = classifyDanger("Bash", input, "/tmp", analysis(["git status", "git push"]));
		if (!danger) throw new Error("未命中自定义规则");
		expect(danger.severity).toBe("medium");
		expect(danger.summary).toBe("反思当前分支是否合理");
		expect(danger.details).toEqual(["命中: git push"]);

		const prompt = buildDangerReflectionPrompt(
			{
				behavior: "dangerReflection",
				requestId: "test-request",
				fingerprint: "test-fingerprint",
				danger,
				input,
				decision: new Promise(() => {}),
			},
			"Bash",
			input,
			"zh-CN",
		);
		expect(prompt).not.toContain(pattern);
		expect(prompt).toContain(input.command);
		expect(prompt).toContain(danger.summary);
		expect(prompt).toContain("命中: git push");
	});

	test("内置判定更严重时保留内置结论", () => {
		setRules([
			{ id: "r1", pattern: "^rm ", severity: "low", prompt: "确认删除范围", enabled: true },
		]);

		const danger = classifyDanger(
			"Bash",
			{ command: "rm -rf build" },
			"/tmp",
			analysis(["rm -rf build"]),
		);

		expect(danger?.severity).toBe("high");
		expect(danger?.summary).not.toBe("确认删除范围");
	});

	test("规则等级更高时覆盖内置结论", () => {
		setRules([
			{ id: "r1", pattern: "^rm ", severity: "critical", prompt: "确认删除范围", enabled: true },
		]);

		const danger = classifyDanger(
			"Bash",
			{ command: "rm -rf build" },
			"/tmp",
			analysis(["rm -rf build"]),
		);

		expect(danger?.severity).toBe("critical");
		expect(danger?.summary).toBe("确认删除范围");
	});

	test("停用的规则不生效", () => {
		setRules([
			{ id: "r1", pattern: "^git push$", severity: "high", prompt: "确认", enabled: false },
		]);

		expect(
			classifyDanger("Bash", { command: "git push" }, "/tmp", analysis(["git push"])),
		).toBeNull();
	});

	test("非法正则被跳过，其它规则照常生效", () => {
		setRules([
			{ id: "bad", pattern: "(", severity: "critical", prompt: "坏的", enabled: true },
			{ id: "good", pattern: "^git push$", severity: "medium", prompt: "好的", enabled: true },
		]);

		const danger = classifyDanger("Bash", { command: "git push" }, "/tmp", analysis(["git push"]));

		expect(danger?.severity).toBe("medium");
		expect(danger?.summary).toBe("好的");
	});

	test("非 Bash 工具按工具名匹配", () => {
		setRules([
			{ id: "r1", pattern: "^Write$", severity: "high", prompt: "确认写入目标", enabled: true },
		]);

		const danger = classifyDanger("Write", { file_path: "/tmp/x.txt", content: "x" }, "/tmp");

		expect(danger?.severity).toBe("high");
		expect(danger?.summary).toBe("确认写入目标");
	});

	test("没有配置规则时行为与之前一致", () => {
		setRules([]);
		expect(
			classifyDanger("Bash", { command: "git status" }, "/tmp", analysis(["git status"])),
		).toBeNull();
	});

	test("写重定向目标的规则按含重定向的文本匹配", () => {
		setRules([
			{
				id: "redirect",
				pattern: ">\\s*/tmp/report\\.txt",
				severity: "high",
				prompt: "确认重定向目标",
				enabled: true,
			},
		]);

		const danger = classifyDanger(
			"Bash",
			{ command: "echo hi > /tmp/report.txt" },
			"/tmp",
			redirectedAnalysis("echo hi", "echo hi > /tmp/report.txt"),
		);

		expect(danger?.severity).toBe("high");
		expect(danger?.summary).toBe("确认重定向目标");
	});

	test("只做内置判定时自定义规则不参与", () => {
		setRules([{ id: "r1", pattern: "^Read$", severity: "low", prompt: "确认读取", enabled: true }]);

		expect(classifyBuiltinDanger("Read", { file_path: "/tmp/x" }, "/tmp")).toBeNull();
		expect(classifyDanger("Read", { file_path: "/tmp/x" }, "/tmp")?.summary).toBe("确认读取");
	});
	test("作用在命令组上的重定向按完整命令匹配", () => {
		setRules([
			{
				id: "group-redirect",
				pattern: ">\\s*report\\.txt",
				severity: "high",
				prompt: "确认重定向目标",
				enabled: true,
			},
		]);

		const danger = classifyDanger(
			"Bash",
			{ command: "{ echo hello; } > report.txt" },
			"/tmp",
			analysis(["echo hello"]),
		);

		expect(danger?.severity).toBe("high");
		expect(danger?.summary).toBe("确认重定向目标");
	});

	test("规则胜出时保留内置的 Git 内部写入说明", () => {
		setRules([
			{ id: "r1", pattern: "^Write$", severity: "critical", prompt: "确认写入目标", enabled: true },
		]);
		const input = { file_path: "/tmp/repo/.git/refs/heads/main", content: "0".repeat(40) };

		const builtin = classifyBuiltinDanger("Write", input, "/tmp/repo");
		const danger = classifyDanger("Write", input, "/tmp/repo");

		expect(builtin?.severity).toBe("high");
		expect(danger?.severity).toBe("critical");
		expect(danger?.summary).toBe("确认写入目标");
		expect(danger?.details).toEqual(["命中: Write", ...(builtin?.details ?? [])]);
		for (const line of builtin?.consequences ?? []) expect(danger?.consequences).toContain(line);
		for (const line of builtin?.saferAlternatives ?? [])
			expect(danger?.saferAlternatives).toContain(line);
	});
});
