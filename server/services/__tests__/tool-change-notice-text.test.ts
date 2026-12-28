import { describe, expect, test } from "bun:test";

// narrator-service first: loading narrator-epochs on its own hits their import cycle.
await import("../narrator-service");
const { optionalToolDescription, toolChangeNoticeText } = await import("../narrator-epochs");

const MCP = ["mcp__gitnexus__check", "mcp__gitnexus__query", "mcp__gitnexus__trace"];

describe("toolChangeNoticeText", () => {
	test("one tool reads as an explicit load or unload does", () => {
		expect(toolChangeNoticeText("tool_unloaded", [MCP[0]], "zh-CN")).toBe(
			'[可选工具 "mcp__gitnexus__check" 刚刚从本次会话中卸载。除非它再次被加载，否则不要使用这个工具。]',
		);
		expect(toolChangeNoticeText("tool_loaded", ["Recall"], "en")).toBe(
			`[The optional tool "Recall" has just been loaded into this session. ${optionalToolDescription("Recall", "en")}. You can now use this tool when appropriate.]`,
		);
	});

	test("several unloaded tools are one sentence naming each", () => {
		expect(toolChangeNoticeText("tool_unloaded", MCP, "zh-CN")).toBe(
			`[刚刚有 3 个可选工具从本次会话中卸载。除非它们再次被加载，否则不要使用：${MCP.join("、")}]`,
		);
		expect(toolChangeNoticeText("tool_unloaded", MCP, "en")).toBe(
			`[3 optional tools have just been unloaded from this session. Do not use them unless they are loaded again: ${MCP.join(", ")}]`,
		);
	});

	test("several loaded tools keep each description, once per routine", () => {
		for (const locale of ["zh-CN", "en"] as const) {
			const recall = optionalToolDescription("Recall", locale);
			const text = toolChangeNoticeText("tool_loaded", [...MCP, "Recall"], locale);
			const colon = locale === "zh-CN" ? "：" : ": ";
			expect(text.split("\n").slice(1)).toEqual([
				`- ${MCP.join(locale === "zh-CN" ? "、" : ", ")}`,
				`- Recall${colon}${recall}]`,
			]);
			expect(text).toContain("4");
			expect(text).not.toContain("{");
		}
	});
});
