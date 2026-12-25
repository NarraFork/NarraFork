import { describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type {
	KnowledgeFile,
	KnowledgeListedFile,
	KnowledgePageResponse,
} from "@shared/project-knowledge";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import en from "../../locales/en/projects.json";
import zh from "../../locales/zh-CN/projects.json";
import {
	buildKnowledgeTree,
	firstKnowledgeFile,
	knowledgeAncestors,
	knowledgeFileAt,
	knowledgeNodeId,
} from "./knowledge-tree-model";

mock.module("@tanstack/react-router", () => ({
	useNavigate: () => () => {},
	useRouter: () => null,
}));

const { ProjectKnowledgePage } = await import("./ProjectKnowledgePage");
type KnowledgeView = NonNullable<Parameters<typeof ProjectKnowledgePage>[0]["view"]>;

const file = (
	path: string,
	title: string,
	kind: KnowledgeFile["kind"] = "text",
	summary = "",
): KnowledgeListedFile => ({ path, title, kind, summary });
const page = (path: string, title: string, content: string): KnowledgePageResponse => ({
	...file(path, title),
	content,
	code: [],
	backlinks: [],
});
const files = [
	file("knowledge/README.md", "约定"),
	file("knowledge/git/graph/App.tsx", "graph", "canvas"),
	file("knowledge/git/index.md", "Git", "text", "分支与合并"),
	file("knowledge/git/worktrees.md", "工作树"),
	file("knowledge/index.md", "总览"),
	file("knowledge/loose/notes.md", "笔记"),
];

const LINKS = [{ from: "knowledge/git/index.md", to: "knowledge/loose/notes.md" }];

async function app(
	pages: KnowledgePageResponse[],
	{
		path,
		view,
		list = files,
		onOpen = () => {},
	}: {
		path?: string;
		view?: KnowledgeView;
		list?: KnowledgeListedFile[];
		onOpen?: (path: string | null, view: KnowledgeView) => void;
	} = {},
) {
	const i18n = createInstance();
	await i18n.init({
		lng: "zh-CN",
		resources: { "zh-CN": { projects: zh } },
		defaultNS: "projects",
		interpolation: { escapeValue: false },
	});
	const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
	client.setQueryData(["project-knowledge", "p", "list"], { files: list, truncated: false });
	client.setQueryData(["project-knowledge", "p", "links"], { links: LINKS });
	for (const page of pages)
		client.setQueryData(["project-knowledge", "p", "page", page.path], page);
	return (
		<I18nextProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<MantineProvider>
					<ProjectKnowledgePage projectId="p" path={path} view={view} onOpen={onOpen} />
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>
	);
}
const render = async (...args: Parameters<typeof app>) => renderToStaticMarkup(await app(...args));

describe("knowledge tree", () => {
	test("directories make the hierarchy; an index or a canvas stands for its directory", () => {
		const shape = (nodes: ReturnType<typeof buildKnowledgeTree>): unknown[] =>
			nodes.map((node) => (node.children.length ? [node.title, shape(node.children)] : node.title));
		expect(shape(buildKnowledgeTree(files))).toEqual([
			"总览",
			"约定",
			["Git", ["graph", "工作树"]],
			["loose", ["笔记"]],
		]);
		expect(buildKnowledgeTree([])).toEqual([]);
		expect(knowledgeNodeId(files[1])).toBe("knowledge/git/graph");
		expect(knowledgeAncestors("knowledge/git/graph")).toEqual(["knowledge/git"]);
		expect(firstKnowledgeFile(files)?.path).toBe("knowledge/index.md");
	});

	test("a link names a file, a directory's index or a canvas", () => {
		expect(knowledgeFileAt(files, "/knowledge/git/worktrees.md")?.title).toBe("工作树");
		expect(knowledgeFileAt(files, "/knowledge/git/")?.title).toBe("Git");
		expect(knowledgeFileAt(files, "/knowledge/git/graph/App.tsx")?.title).toBe("graph");
		expect(knowledgeFileAt(files, "/server/git.ts")).toBeNull();
	});
});

describe("knowledge page", () => {
	test("shows the tree, and under a text what links to it and the code it describes", async () => {
		const html = await render(
			[
				{
					...page("knowledge/index.md", "总览", "# 总览"),
					code: ["server/git.ts"],
					backlinks: [file("knowledge/git/index.md", "Git")],
				},
			],
			{ view: "document" },
		);
		expect(html).toContain('data-testid="knowledge-tree"');
		expect(html).toContain("链接到这里的");
		expect(html).toContain("server/git.ts");
		// Closed folders keep their rows out of the page.
		expect(html).not.toContain("工作树");
	});

	test("a web page runs in a sandbox without the app's origin", async () => {
		const html = await render(
			[
				{
					...file("knowledge/report.html", "周报", "html"),
					summary: "",
					content: "<p>hi</p>",
					code: [],
					backlinks: [],
				},
			],
			{ path: "knowledge/report.html", view: "document" },
		);
		expect(html).toContain('sandbox="allow-scripts"');
		expect(html).toContain("周报");
	});

	test("a project without knowledge/ says how to start; both languages have every string", async () => {
		expect(await render([], { list: [] })).toContain("knowledge/index.md");
		expect(Object.keys(en.knowledgeFiles)).toEqual(Object.keys(zh.knowledgeFiles));
	});
});

const TOP = page("knowledge/index.md", "总览", "# 总览\n\n入口\n\n## 分区\n- 第一条\n");
const GIT = page("knowledge/git/index.md", "Git", "# Git\n\n## 规则\n- 先看工作树\n");

class Observer {
	observe() {}
	unobserve() {}
	disconnect() {}
}

describe("knowledge outline and map", () => {
	test("the outline starts at the root: its text's blocks, then the closed places in it", async () => {
		const html = await render([TOP]);
		expect(html).toContain('data-testid="knowledge-outline"');
		for (const text of ["入口", "分区", "Git", "分支与合并", "约定"]) expect(html).toContain(text);
		// Neither a file inside a directory nor the inside of a directory's own headings.
		expect(html).not.toContain("工作树");
		expect(html).not.toContain("第一条");
		const one = await render([page("knowledge/README.md", "约定", "## 规则\n- 先看\n")], {
			path: "knowledge/README.md",
		});
		expect(one).toContain('data-node="knowledge/README.md#0.0" data-depth="1"');
	});

	test("the map draws the tree's lines and the links between places", async () => {
		const html = await render([TOP], { view: "map" });
		expect(html).toContain('data-testid="knowledge-map"');
		const nodes = [...html.matchAll(/data-node="([^"]+)"/g)].map((match) => match[1]);
		expect(nodes).toContain("knowledge");
		expect(nodes).toContain("knowledge/git");
		// Headings are there, closed.
		expect(nodes).toContain("knowledge/index.md#1");
		expect(nodes).not.toContain("knowledge/index.md#1.0");
		expect(html.match(/<path[^>]*class="[^"]*branch/g)).toHaveLength(nodes.length - 1);
		expect(html.match(/<path[^>]*class="[^"]*connection/g)).toHaveLength(1);
	});

	test("unfolds in place, goes to a place, and keeps the place across views", async () => {
		const { window } = parseHTML("<!doctype html><html><body><div></div></body></html>");
		const dom: Record<string, unknown> = {
			window,
			document: window.document,
			IS_REACT_ACT_ENVIRONMENT: true,
			requestAnimationFrame: () => 0,
			cancelAnimationFrame: () => {},
			getComputedStyle: () => ({ getPropertyValue: () => "" }),
			matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
			MutationObserver: Observer,
			ResizeObserver: Observer,
		};
		for (const key of ["navigator", "HTMLElement", "Element", "Node", "Document", "Event"])
			dom[key] = window[key as keyof typeof window];
		const before = Object.keys(dom).map(
			(key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
		);
		for (const [key, value] of Object.entries(dom))
			Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
		const box = window.document.querySelector("div") as unknown as HTMLElement;
		const root = createRoot(box);
		try {
			const opened: unknown[] = [];
			const onOpen = (path: string | null, view: KnowledgeView) => opened.push([path, view]);
			const click = async (selector: string) => {
				const target = box.querySelector(selector);
				if (!target) throw new Error(`No ${selector}`);
				await act(async () => {
					target.dispatchEvent(new window.Event("click", { bubbles: true }) as unknown as Event);
				});
			};
			const outline = await app([TOP, GIT], { onOpen });
			await act(async () => root.render(outline));
			const git = '[data-node="knowledge/git"]';
			await click(`${git} [aria-expanded="false"]`);
			await click('[data-node="knowledge/git/index.md#0"] [aria-expanded="false"]');
			expect(box.textContent).toContain("先看工作树");
			expect(box.querySelector('[data-node="knowledge/git/worktrees.md"]')).toBeTruthy();
			await click(`${git} [aria-expanded="true"]`);
			expect(box.textContent).not.toContain("先看工作树");
			await click(`${git} button:not([aria-expanded])`);
			expect(opened).toEqual([["knowledge/git/index.md", "outline"]]);

			const map = await app([TOP, GIT], { onOpen, view: "map" });
			await act(async () => root.render(map));
			await click(`button${git}`);
			const card = box.querySelector('[data-testid="knowledge-picked"]');
			expect(card?.textContent).toContain("分支与合并");
			// What it is linked with, also where the map does not show it.
			expect(card?.textContent).toContain("笔记");
			expect(box.querySelectorAll('path[data-lit="true"]')).toHaveLength(1);
			await click('[data-testid="knowledge-picked"] button');
			expect(opened.at(-1)).toEqual(["knowledge/git/index.md", "document"]);
			await click(`button${git} + [aria-expanded="false"]`);
			expect(box.querySelector('[data-node="knowledge/git/worktrees.md"]')).toBeTruthy();
		} finally {
			await act(async () => root.unmount());
			for (const [key, descriptor] of before) {
				if (descriptor) Object.defineProperty(globalThis, key, descriptor);
				else delete (globalThis as Record<string, unknown>)[key];
			}
		}
	});
});
