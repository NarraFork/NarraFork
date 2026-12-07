/**
 * 作画指南的契约测试。
 *
 * 指南是模型唯一的「画布常识」来源，两件事必须守住：精简版足够短（它进每一次
 * 工具描述），以及两版都覆盖关键动作名（否则模型不知道可以截图自查）。
 */

import { describe, expect, test } from "bun:test";
import { DRAWIO_TOOL_GUIDE_FULL, DRAWIO_TOOL_GUIDE_SHORT, getDrawioGuide } from "../guide";

describe("drawio guide", () => {
	test("both guides are non-empty", () => {
		expect(DRAWIO_TOOL_GUIDE_SHORT.trim().length).toBeGreaterThan(0);
		expect(DRAWIO_TOOL_GUIDE_FULL.trim().length).toBeGreaterThan(0);
	});

	test("the short guide stays within the tool-description budget", () => {
		// 工具描述每次请求都要发送；超过这个量级就该把内容挪进完整版。
		expect(DRAWIO_TOOL_GUIDE_SHORT.length).toBeLessThanOrEqual(2000);
	});

	test("the short guide covers the actions a model must discover on its own", () => {
		expect(DRAWIO_TOOL_GUIDE_SHORT).toContain("apply");
		expect(DRAWIO_TOOL_GUIDE_SHORT).toContain("screenshot");
	});

	test("the full guide also names both actions", () => {
		expect(DRAWIO_TOOL_GUIDE_FULL).toContain("apply");
		expect(DRAWIO_TOOL_GUIDE_FULL).toContain("screenshot");
	});

	test("the full guide expands on the short one and adds operation syntax", () => {
		expect(DRAWIO_TOOL_GUIDE_FULL.length).toBeGreaterThan(DRAWIO_TOOL_GUIDE_SHORT.length);
		// 四种操作名是 apply 的全部词汇表，缺一个模型就会猜格式。
		for (const op of ["add", "update", "delete", "connect"]) {
			expect(DRAWIO_TOOL_GUIDE_FULL).toContain(`"op": "${op}"`);
		}
		expect(DRAWIO_TOOL_GUIDE_FULL).toContain("base_revision");
		expect(DRAWIO_TOOL_GUIDE_FULL).toContain("max_width");
	});

	test("getDrawioGuide returns the full guide", () => {
		expect(getDrawioGuide()).toBe(DRAWIO_TOOL_GUIDE_FULL);
	});
});
