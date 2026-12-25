import { describe, expect, mock, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type { KnowledgeFile, KnowledgePageResponse } from "@shared/project-knowledge";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createInstance } from "i18next";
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

const file = (
	path: string,
	title: string,
	kind: KnowledgeFile["kind"] = "text",
): KnowledgeFile => ({
	path,
	title,
	kind,
});
const files = [
	file("knowledge/README.md", "约定"),
	file("knowledge/git/graph/App.tsx", "graph", "canvas"),
	file("knowledge/git/index.md", "Git"),
	file("knowledge/git/worktrees.md", "工作树"),
	file("knowledge/index.md", "总览"),
	file("knowledge/loose/notes.md", "笔记"),
];

async function render(pages: KnowledgePageResponse[], path?: string, list = files) {
	const i18n = createInstance();
	await i18n.init({
		lng: "zh-CN",
		resources: { "zh-CN": { projects: zh } },
		defaultNS: "projects",
	});
	const client = new QueryClient();
	client.setQueryData(["project-knowledge", "p", "list"], { files: list, truncated: false });
	for (const page of pages)
		client.setQueryData(["project-knowledge", "p", "page", page.path], page);
	return renderToStaticMarkup(
		<I18nextProvider i18n={i18n}>
			<QueryClientProvider client={client}>
				<MantineProvider>
					<ProjectKnowledgePage projectId="p" path={path} onOpen={() => {}} />
				</MantineProvider>
			</QueryClientProvider>
		</I18nextProvider>,
	);
}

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
		const html = await render([
			{
				...file("knowledge/index.md", "总览"),
				summary: "",
				content: "# 总览",
				code: ["server/git.ts"],
				backlinks: [file("knowledge/git/index.md", "Git")],
			},
		]);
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
			"knowledge/report.html",
		);
		expect(html).toContain('sandbox="allow-scripts"');
		expect(html).toContain("周报");
	});

	test("a project without knowledge/ says how to start; both languages have every string", async () => {
		expect(await render([], undefined, [])).toContain("knowledge/index.md");
		expect(Object.keys(en.knowledgeFiles)).toEqual(Object.keys(zh.knowledgeFiles));
	});
});
