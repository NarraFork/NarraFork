import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
	type ContextComposition,
	emptyContextComposition,
	groupContextSegments,
} from "@shared/context-composition";
import type { ContextUsageSnapshot } from "@shared/context-usage";
import { parseHTML } from "linkedom";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module("@frontend/lib/api/context-composition", () => ({
	getContextComposition: () => Promise.resolve(null),
}));
let query: Record<string, unknown>;
let resets = 0;
const client = {
	resetQueries: () => {
		resets++;
		return Promise.resolve();
	},
};
mock.module("@tanstack/react-query", () => ({
	useQuery: () => query,
	useQueryClient: () => client,
}));
function element({
	children,
	component,
	...props
}: {
	children?: ReactNode;
	component?: string;
	[key: string]: unknown;
}) {
	return createElement(component ?? "div", props, children);
}
mock.module("@mantine/core", () => ({
	Box: element,
	Group: element,
	Stack: element,
	Text: element,
	Loader: element,
	NativeSelect: (props: Record<string, unknown>) => element({ ...props, component: "select" }),
	Button: (props: Record<string, unknown>) => element({ ...props, component: "button" }),
	Menu: Object.assign(element, { Target: element, Dropdown: element, Divider: element }),
	Tooltip: ({ children, label }: { children: ReactNode; label: string }) =>
		createElement("div", { "data-tooltip": label }, children),
	SegmentedControl: ({
		data,
		onChange,
	}: {
		data: Array<{ value: string; label: string }>;
		onChange: (value: string) => void;
	}) =>
		createElement(
			"div",
			null,
			data.map((item) =>
				createElement(
					"button",
					{
						type: "button",
						key: item.value,
						"data-mode": item.value,
						onClick: () => onChange(item.value),
					},
					item.label,
				),
			),
		),
}));
const { ContextCompositionView, ContextCompositionPanel, contextTokenShare, formatContextTokens } =
	await import("./ContextCompositionMenu");
let root: Root;
let container: HTMLElement;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();
const segments = [
	{ category: "user" as const, chars: 100 },
	{ category: "assistant" as const, chars: 200 },
	{ category: "user" as const, chars: 100 },
];
const data: ContextComposition = {
	generation: "g",
	segments,
	totals: groupContextSegments(segments),
	totalChars: 400,
	nextCursor: null,
	pending: false,
};
function snapshot(tokens = 160_000, totalChars = 400, generation = "g"): ContextUsageSnapshot {
	return {
		requestId: "request",
		startedAt: "2026-01-01",
		source: "upstream",
		percentage: (tokens / 1_000_000) * 100,
		contextWindow: 1_000_000,
		occupiedTokens: tokens,
		inputCharacters: { totalChars, systemChars: 0, toolsChars: 0 },
		composition: {
			generation,
			revision: "1",
			pageCount: 1,
			totalChars: data.totalChars,
			totals: data.totals,
		},
	};
}
beforeEach(() => {
	const { window } = parseHTML("<html><body><div id='root'></div></body></html>");
	for (const [key, value] of Object.entries({
		window,
		document: window.document,
		HTMLElement: window.HTMLElement,
		IS_REACT_ACT_ENVIRONMENT: true,
	})) {
		savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
	}
	container = window.document.getElementById("root") as unknown as HTMLElement;
	root = createRoot(container);
	query = {
		data,
		isFetching: false,
		isError: false,
		refetch: () => {},
	};
	resets = 0;
});
afterEach(async () => {
	await act(() => root.unmount());
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	savedGlobals.clear();
});
async function render(value = data, usage = snapshot(160_000, value.totalChars)) {
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...value, usage },
				snapshot: usage,
			}),
		),
	);
}
function bar() {
	const node = container.querySelector('[data-testid="context-composition-bar"]');
	if (!node) throw new Error("Missing character bar");
	return node;
}

test("比例只按字符数，分类合并且顺序保留", async () => {
	await render();
	expect(bar().querySelectorAll("button").length).toBe(2);
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~160K",
	);
	expect(container.textContent).not.toContain("contextComposition.characters");
	expect(container.textContent?.match(/~/g)?.length).toBe(1);
	await act(() => {
		(container.querySelector('[data-mode="sequence"]') as HTMLElement).click();
	});
	expect(bar().querySelectorAll("button").length).toBe(3);
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:25%");
	await act(() => {
		(bar().querySelector("button") as HTMLElement).click();
	});
	expect(container.querySelector('[role="status"]')?.textContent).toContain("40K · 25.0%");
});
test("旧数据0不会产生虚假区块或说明段落", async () => {
	await render(emptyContextComposition());
	expect(bar().querySelectorAll("button").length).toBe(0);
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~160K",
	);
	expect(container.textContent).not.toContain("contextComposition.characters");
	for (const word of [
		"estimated",
		"estimateHint",
		"incomplete",
		"coverage",
		"remaining",
		"threshold",
		"tokens",
		"unknownWindow",
	])
		expect(container.textContent).not.toContain(word);
	expect(container.querySelector('[data-testid="context-composition-threshold"]')).toBeNull();
	expect(container.querySelector('[data-testid="context-composition-free"]')).toBeNull();
});
test("顺序视图一次展示已返回片段，不再提供翻页", async () => {
	await render({ ...data, segments: [segments[0]], nextCursor: null });
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	await act(() => {
		(container.querySelector('[data-mode="sequence"]') as HTMLElement).click();
	});
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:25%");
	expect(container.querySelector('[data-testid="context-composition-more"]')).toBeNull();
	expect(container.textContent).not.toContain("contextComposition.loadMore");
	expect(container.textContent).toContain("contextComposition.categories.assistant · ≈80K");
});
test("分类分母取自身总字符，不受快照完整输入字符影响", async () => {
	const usage = snapshot(160_000, 4_000);
	await render({ ...data, segments: [segments[0]], nextCursor: null }, usage);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("80K · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	await act(() => {
		(container.querySelector('[data-mode="sequence"]') as HTMLElement).click();
	});
	expect(bar().querySelectorAll("button").length).toBe(1);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("40K · 25.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:25%");
	expect(container.querySelector('[data-testid="context-composition-more"]')).toBeNull();
	await render(data, usage);
	expect(bar().querySelectorAll("button").length).toBe(3);
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:25%");
	expect(container.textContent).not.toContain("contextComposition.loadMore");
});
test("快照完整输入与分类不等时，分类仍按自身总字符铺满且不增加说明", async () => {
	const values = [
		{ category: "system" as const, chars: 80 },
		{ category: "toolDefinition" as const, chars: 20 },
	];
	const partial = {
		...data,
		totalChars: 100,
		segments: values,
		totals: groupContextSegments(values),
	};
	const usage: ContextUsageSnapshot = {
		...snapshot(),
		inputCharacters: { totalChars: 400, systemChars: 80, toolsChars: 20 },
		composition: {
			generation: "g",
			revision: "1",
			pageCount: 1,
			totalChars: partial.totalChars,
			totals: partial.totals,
		},
	};
	await render(partial, usage);
	const buttons = bar().querySelectorAll("button");
	expect(buttons.length).toBe(2);
	expect(buttons[0]?.getAttribute("aria-label")).toContain("system · ≈128K · 80.0%");
	expect(buttons[0]?.getAttribute("style")).toContain("width:80%");
	expect(buttons[1]?.getAttribute("aria-label")).toContain("toolDefinition · ≈32K · 20.0%");
	expect(buttons[1]?.getAttribute("style")).toContain("width:20%");
	expect(bar().getAttribute("style")).toContain("background:var(--mantine-color-default-hover)");
	expect(container.textContent).toContain("contextComposition.categories.system · ≈128K · 80.0%");
	expect(container.textContent).toContain(
		"contextComposition.categories.toolDefinition · ≈32K · 20.0%",
	);
	await act(() => {
		(buttons[0] as HTMLElement).click();
	});
	expect(container.querySelector('[role="status"]')?.textContent).toContain("128K · 80.0%");
	await act(() => {
		(container.querySelector('[data-mode="sequence"]') as HTMLElement).click();
	});
	expect(bar().querySelectorAll("button").length).toBe(2);
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:80%");
	expect(container.querySelector('[data-testid="context-composition-more"]')).toBeNull();
	expect(container.textContent?.match(/~/g)?.length).toBe(1);
	for (const word of [
		"loadMore",
		"characters",
		"incomplete",
		"coverage",
		"remaining",
		"estimateHint",
	])
		expect(container.textContent).not.toContain(word);
});
test("工具定义作为独立分类", async () => {
	const values = [
		{ category: "toolDefinition" as const, chars: 80 },
		{ category: "user" as const, chars: 20 },
	];
	await render({
		...data,
		totalChars: 100,
		segments: values,
		totals: groupContextSegments(values),
	});
	expect(container.textContent).toContain("contextComposition.categories.toolDefinition · ≈128K");
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("80.0%");
	await act(() => legend("toolDefinition").click());
	expect(container.textContent).toContain("contextComposition.tools.unavailable");
	expect(container.textContent).not.toContain("contextComposition.tools.unattributed");
	expect(container.querySelector("table")).toBeNull();
	await act(() => legend("user").click());
	expect(container.textContent).not.toContain("contextComposition.tools.");
	expect(container.querySelector('[role="status"]')?.textContent).toContain("user · ≈32K · 20.0%");
});

const toolSegments: ContextComposition["segments"] = [
	{
		category: "toolDefinition",
		chars: 100,
		tools: [
			{ name: "Glob", chars: 40 },
			{ name: "Read", chars: 60 },
		],
	},
	{ category: "toolCall", chars: 100, tools: [{ name: "Read", chars: 100 }] },
	{ category: "toolDefinition", chars: 100, tools: [{ name: "Read", chars: 100 }] },
	{ category: "toolResult", chars: 50, tools: [{ name: "Read", chars: 30 }] },
	{ category: "toolResult", chars: 50 },
];
const toolData = { ...data, segments: toolSegments, totals: groupContextSegments(toolSegments) };

function legend(category: string) {
	const button = [...container.querySelectorAll("button")].find((item) =>
		item.textContent?.startsWith(`contextComposition.categories.${category} ·`),
	);
	if (!button) throw new Error(`Missing legend: ${category}`);
	return button;
}

function toolRows() {
	return [...container.querySelectorAll("tbody tr")].map((row) =>
		[...row.children].map((cell) => cell.textContent),
	);
}

test("图例与分类柱合并同类别的同名工具，按占用排序，再次点击收起", async () => {
	await render(toolData, snapshot(160_000, 4_000));
	const definitions = legend("toolDefinition");
	expect(definitions.getAttribute("aria-expanded")).toBe("false");
	expect(container.querySelector("table")).toBeNull();
	await act(() => definitions.click());
	expect(definitions.getAttribute("aria-expanded")).toBe("true");
	expect(container.querySelector('[role="region"]')?.getAttribute("tabindex")).toBe("0");
	expect(container.querySelector("thead")?.textContent).toContain(
		"contextComposition.tools.categoryShare",
	);
	expect(container.querySelector("thead")?.textContent).toContain(
		"contextComposition.tools.contextShare",
	);
	expect(toolRows()).toEqual([
		["Read", "≈64K", "80.0%", "40.0%"],
		["Glob", "≈16K", "20.0%", "10.0%"],
	]);
	await act(() => definitions.click());
	expect(container.querySelector("table")).toBeNull();
	const button = bar().querySelectorAll("button")[0];
	await act(() => button.click());
	expect(toolRows()[0]).toEqual(["Read", "≈64K", "80.0%", "40.0%"]);
	await render(toolData, snapshot(80_000));
	expect(toolRows()[0]).toEqual(["Read", "≈32K", "80.0%", "40.0%"]);
	await render({ ...toolData, generation: "next" });
	expect(container.querySelector("table")).toBeNull();
	expect(container.querySelector('[role="status"]')).toBeNull();
});

test("顺序柱仅统计所选片段，等长片段可独立切换，图例仍汇总整个类别", async () => {
	await render(toolData);
	expect(container.querySelector("select")).toBeNull();
	await act(() => legend("toolDefinition").click());
	await act(() => (container.querySelector('[data-mode="sequence"]') as HTMLElement).click());
	expect(container.querySelector("table")).toBeNull();
	expect(container.querySelector('option[value="0"]')?.textContent).toContain("Glob +1");
	expect(container.querySelector('option[value="2"]')?.textContent).toContain("Read");
	const buttons = bar().querySelectorAll("button");
	await act(() => buttons[0].click());
	expect(container.querySelector("thead")?.textContent).toContain(
		"contextComposition.tools.segmentShare",
	);
	expect(toolRows()).toEqual([
		["Read", "≈24K", "60.0%", "15.0%"],
		["Glob", "≈16K", "40.0%", "10.0%"],
	]);
	await act(() => buttons[2].click());
	expect(toolRows()).toEqual([["Read", "≈40K", "100.0%", "25.0%"]]);
	await act(() => buttons[2].click());
	expect(container.querySelector("table")).toBeNull();
	await act(() => legend("toolDefinition").click());
	expect(container.querySelector("thead")?.textContent).toContain(
		"contextComposition.tools.categoryShare",
	);
	expect(toolRows()[0]).toEqual(["Read", "≈64K", "80.0%", "40.0%"]);
});

test("调用和结果分别汇总，部分工具明细缺失时保留未归属占比", async () => {
	await render(toolData);
	await act(() => legend("toolCall").click());
	expect(toolRows()).toEqual([["Read", "≈40K", "100.0%", "25.0%"]]);
	await act(() => legend("toolResult").click());
	expect(toolRows()).toEqual([
		["contextComposition.tools.unattributed", "≈28K", "70.0%", "17.5%"],
		["Read", "≈12K", "30.0%", "7.5%"],
	]);
});

test("长工具名与微小占比不截断为零，未知 token 不从字符数推断", async () => {
	const name = `mcp__${"long_name_".repeat(12)}`;
	const values: ContextComposition["segments"] = [
		{ category: "toolCall", chars: 10_000, tools: [{ name, chars: 1 }] },
		{ category: "user", chars: 90_000 },
	];
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: {
					...data,
					segments: values,
					totals: groupContextSegments(values),
					totalChars: 100_000,
				},
			}),
		),
	);
	await act(() => legend("toolCall").click());
	expect(toolRows()[1]).toEqual([name, "—", "0.01%", "<0.01%"]);
});

test("思考作为独立分类，使用专属颜色与标签", async () => {
	const values = [
		{ category: "reasoning" as const, chars: 60 },
		{ category: "assistant" as const, chars: 40 },
	];
	await render({
		...data,
		totalChars: 100,
		segments: values,
		totals: groupContextSegments(values),
	});
	const reasoning = [...bar().querySelectorAll("button")].find((button) =>
		button.getAttribute("aria-label")?.includes("contextComposition.categories.reasoning"),
	);
	expect(reasoning?.getAttribute("aria-label")).toContain("≈96K · 60.0%");
	expect(reasoning?.getAttribute("style")).toContain("width:60%");
	expect(reasoning?.getAttribute("style")).toContain("var(--mantine-color-cyan-6)");
	expect(container.textContent).toContain("contextComposition.categories.reasoning · ≈96K · 60.0%");
	expect(container.textContent).toContain("contextComposition.categories.assistant · ≈64K · 40.0%");
});
test("一次响应直接展示全部分类", async () => {
	query = { ...query, data };
	await act(() =>
		root.render(
			createElement(ContextCompositionPanel, {
				opened: true,
				narratorId: "test",
			}),
		),
	);
	expect(resets).toBe(0);
	expect(container.querySelector('[data-testid="context-composition-bar"]')).not.toBeNull();
	expect(container.querySelector('[data-testid="context-composition-more"]')).toBeNull();
});
test("加载失败只显示简短状态与重试", async () => {
	query = { isFetching: false, isError: true, refetch: () => {} };
	await act(() =>
		root.render(
			createElement(ContextCompositionPanel, {
				opened: true,
				narratorId: "test",
			}),
		),
	);
	expect(container.textContent).toContain("contextComposition.error");
	expect(container.textContent).toContain("contextComposition.retry");
	expect(container.querySelectorAll("p").length).toBe(0);
});

test("缓存换代后保留用户选择的顺序模式", async () => {
	const props = { opened: true, narratorId: "test" };
	await act(() => root.render(createElement(ContextCompositionPanel, props)));
	await act(() => {
		(container.querySelector('[data-mode="sequence"]') as HTMLElement).click();
	});
	expect(bar().querySelectorAll("button").length).toBe(3);
	query = { ...query, data: { ...data, generation: "new" } };
	await act(() => root.render(createElement(ContextCompositionPanel, props)));
	expect(bar().querySelectorAll("button").length).toBe(3);
});

test("实时快照占用更新总量，分类分母仍取自身总字符", async () => {
	const usage = snapshot(926_000, 4_000);
	await act(() =>
		root.render(
			createElement(ContextCompositionView, { data: { ...data, usage }, snapshot: usage }),
		),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("463K · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~926K",
	);
	expect(container.textContent?.match(/~/g)?.length).toBe(1);
	const fresher = {
		...usage,
		occupiedTokens: 510_800,
		percentage: 51.08,
		source: "usage" as const,
	};
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...data, usage },
				snapshot: fresher,
			}),
		),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("255.4K · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~510.8K",
	);
});

test("实时快照占用优先于API记录", async () => {
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...data, usage: snapshot(160_000, 4_000) },
				snapshot: snapshot(926_000, 8_000),
			}),
		),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("≈463K · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~926K",
	);
	expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
		"contextComposition.categories.user · ≈463K · 50.0%",
	);
});

test("API记录缺少分类与完整输入时仍用其占用估算，且不追加提示", async () => {
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: {
					...data,
					usage: { ...snapshot(926_000), inputCharacters: null, composition: null },
				},
			}),
		),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("≈463K · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
		"contextComposition.categories.user · ≈463K · 50.0%",
	);
	await act(() => (bar().querySelector("button") as HTMLElement).click());
	expect(container.querySelector('[role="status"]')?.textContent).toBe(
		"contextComposition.categories.user · ≈463K · 50.0%",
	);
});

test("无API记录时用实时快照占用，分类按自身字符分母", async () => {
	await act(() =>
		root.render(
			createElement(ContextCompositionView, { data, snapshot: snapshot(926_000, 4_000) }),
		),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain(" · ≈463K · 50.0%");
	expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
		"contextComposition.categories.user · ≈463K · 50.0%",
	);
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~926K",
	);
});

test("遗留只有总量时按历史分类字符占比回退", async () => {
	await act(() =>
		root.render(createElement(ContextCompositionView, { data, totalTokens: 160_000 })),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain(" · ≈80K · 50.0%");
	expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
		"contextComposition.categories.user · ≈80K · 50.0%",
	);
});

test("用当前上游总量乘字符占比，并统一显示K/M/B", () => {
	expect(contextTokenShare(100, 400, 425_814)).toBe(106453.5);
	expect(formatContextTokens(contextTokenShare(100, 400, 425_814))).toBe("106.5K");
	expect(formatContextTokens(1_600_000)).toBe("1.6M");
	expect(formatContextTokens(2_500_000_000)).toBe("2.5B");
	expect(formatContextTokens(12)).toBe("12");
	expect(formatContextTokens(0)).toBe("0");
	expect(contextTokenShare(0, 0, 1_000)).toBeNull();
	expect(contextTokenShare(100, 400, 0)).toBe(0);
});
test("NaN或缺少总量时分类未知，不用字符数伪造token", async () => {
	for (const totalTokens of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
		await act(() => root.render(createElement(ContextCompositionView, { data, totalTokens })));
		expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain(" · — · 50.0%");
		expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
			"contextComposition.categories.user · — · 50.0%",
		);
		expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
			"—",
		);
	}
});

test("零占用仍是有效总量，分类估算为零", async () => {
	await act(() => root.render(createElement(ContextCompositionView, { data, totalTokens: 0 })));
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~0",
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("≈0 · 50.0%");
});

test("API占用缺失时依次回退实时快照与总量参数", async () => {
	const api = { ...snapshot(160_000, 4_000), occupiedTokens: null };
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...data, usage: api },
				snapshot: snapshot(926_000, 4_000),
			}),
		),
	);
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~926K",
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("≈463K · 50.0%");
	expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
		"contextComposition.categories.user · ≈463K · 50.0%",
	);
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...data, usage: api },
				totalTokens: 160_000,
			}),
		),
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("≈80K · 50.0%");
});

test("无有效分类字符分母时保留总量但分类未知", async () => {
	for (const totalChars of [0, Number.NaN]) {
		await act(() =>
			root.render(
				createElement(ContextCompositionView, {
					data: { ...data, totalChars },
					totalTokens: 160_000,
				}),
			),
		);
		expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain(" · — · 0.0%");
		expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
			"~160K",
		);
	}
});

test("分类提示只含分类与数值，不再附带估算说明", async () => {
	await render();
	expect(container.querySelector("[data-tooltip]")?.getAttribute("data-tooltip")).toBe(
		"contextComposition.categories.user · ≈80K · 50.0%",
	);
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("≈80K");
});

test("没有上游token时只显示横杠，不回退显示字符数", async () => {
	await act(() => root.render(createElement(ContextCompositionView, { data, totalTokens: null })));
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"—",
	);
	expect(container.textContent).not.toContain("contextComposition.characters");
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain(" · — · 50.0%");
	for (const invalid of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
		expect(formatContextTokens(invalid)).toBe("—");
		expect(contextTokenShare(100, 400, invalid)).toBeNull();
	}
});
test("实时快照占用立即更新面板，分类分母不受快照字符数影响", async () => {
	await render(data, snapshot(160_000, 4_000));
	await act(() => {
		(bar().querySelector("button") as HTMLElement).click();
	});
	expect(container.querySelector('[role="status"]')?.textContent).toContain("80K · 50.0%");
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...data, usage: snapshot(160_000, 4_000) },
				snapshot: snapshot(2_000_000, 4_000),
			}),
		),
	);
	expect(container.querySelector('[role="status"]')?.textContent).toContain("1M · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	await act(() =>
		root.render(
			createElement(ContextCompositionView, {
				data: { ...data, usage: snapshot(160_000, 4_000) },
				snapshot: snapshot(2_000_000, 8_000),
			}),
		),
	);
	expect(container.querySelector('[role="status"]')?.textContent).toContain("1M · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("aria-label")).toContain("1M · 50.0%");
	expect(bar().querySelector("button")?.getAttribute("style")).toContain("width:50%");
	expect(container.textContent).toContain("contextComposition.categories.assistant · ≈1M · 50.0%");
	expect(container.querySelector('[data-testid="context-composition-total"]')?.textContent).toBe(
		"~2M",
	);
	expect(container.textContent?.match(/~/g)?.length).toBe(1);
	for (const word of [
		"contextComposition.characters",
		"估算",
		"近似",
		"不准确",
		"estimated",
		"approximate",
	])
		expect(container.textContent).not.toContain(word);
});
