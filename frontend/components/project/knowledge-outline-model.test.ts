import { describe, expect, test } from "bun:test";
import {
	knowledgeBlocks,
	knowledgeConnections,
	knowledgeOutline,
	type KnowledgeOutlineNode,
	knowledgeTrail,
	openKnowledgeTexts,
} from "./knowledge-outline-model";
import { knowledgeRoot, type KnowledgeTreeNode } from "./knowledge-tree-model";

const root = knowledgeRoot(
	[
		["knowledge/git/graph/App.tsx", "graph", "canvas"],
		["knowledge/git/index.md", "Git", "text"],
		["knowledge/git/worktrees.md", "工作树", "text"],
		["knowledge/index.md", "总览", "text"],
	].map(([path, title, kind]) => ({ path, title, kind: kind as "text" | "canvas", summary: "" })),
) as KnowledgeTreeNode;
const git = root.children[0];

const TEXT = "\n# Git\n\n分支与合并。\n\n## 规则\n- 先看\n  - 再改\n- [ ] 待办\n\n### 细则\n一段\n";
const shape = (node: KnowledgeOutlineNode): unknown =>
	node.children.length ? [node.title, node.children.map(shape)] : node.title;

describe("knowledge outline", () => {
	test("a text's headings hold what is under them; its title is not a row of its own", () => {
		const blocks = knowledgeBlocks("knowledge/git/index.md", TEXT);
		expect(blocks.map(shape)).toEqual([
			"分支与合并。",
			["规则", [["先看", ["再改"]], "待办", ["细则", ["一段"]]]],
		]);
		expect(blocks[1]).toMatchObject({
			id: "knowledge/git/index.md#1",
			block: { content: "规则", heading: true, path: "knowledge/git/index.md" },
			folds: true,
		});
		// A checkbox is a state of the block, never a character in its text.
		expect(blocks[1].children[1].block).toMatchObject({ content: "待办", status: "todo" });
		expect(blocks[1].children[2].id).toBe("knowledge/git/index.md#1.2");
		// Two top headings are two sections, not a title.
		expect(knowledgeBlocks("a.md", "# 一\n甲\n\n# 二\n乙\n").map((node) => node.title)).toEqual([
			"一",
			"二",
		]);
	});

	test("a directory holds its index's blocks, then its files, read as deep as it is open", () => {
		const open = new Set<string>();
		const read = (path: string) =>
			path === "knowledge/index.md" ? knowledgeBlocks(path, "# 总览\n\n入口\n") : undefined;
		const outline = () =>
			knowledgeOutline(root, { blocks: read, open: (node) => open.has(node.id) });
		expect(shape(outline())).toEqual(["总览", ["入口", "Git"]]);
		expect(outline().children[1]).toMatchObject({ folds: true, children: [] });
		expect(openKnowledgeTexts(root, (node) => open.has(node.id))).toEqual(["knowledge/index.md"]);

		open.add("knowledge/git");
		expect(openKnowledgeTexts(root, (node) => open.has(node.id))).toEqual([
			"knowledge/index.md",
			"knowledge/git/index.md",
		]);
		const opened = outline().children[1];
		expect(opened.loading).toBe(true);
		expect(opened.children.map((node) => [node.title, node.folds])).toEqual([
			["graph", false],
			["工作树", true],
		]);
	});

	test("the way to a place", () => {
		expect(knowledgeTrail(root, "knowledge/git/worktrees.md").map((node) => node.title)).toEqual([
			"总览",
			"Git",
			"工作树",
		]);
		expect(knowledgeTrail(root, "knowledge/gone.md")).toEqual([]);
	});
});

describe("knowledge connections", () => {
	const nodeOf = (path: string) => path.replace(/\/index\.md$/, "");
	const links = [
		{ from: "knowledge/git/worktrees.md", to: "knowledge/db/index.md" },
		{ from: "knowledge/db/lock.md", to: "knowledge/git/index.md" },
		{ from: "knowledge/git/index.md", to: "knowledge/git/worktrees.md" },
		{ from: "knowledge/index.md", to: "knowledge/git/index.md" },
	];

	test("a closed directory stands for the files inside it; one line per pair", () => {
		const shown = new Set(["knowledge", "knowledge/git", "knowledge/db"]);
		expect(knowledgeConnections(links, shown, nodeOf)).toEqual([
			{ from: "knowledge/git", to: "knowledge/db", count: 2 },
		]);
	});

	test("an open one leaves the lines to its files; what the tree's lines say is left out", () => {
		const shown = new Set([
			"knowledge",
			"knowledge/git",
			"knowledge/git/worktrees.md",
			"knowledge/db",
		]);
		expect(knowledgeConnections(links, shown, nodeOf)).toEqual([
			{ from: "knowledge/git/worktrees.md", to: "knowledge/db", count: 1 },
			{ from: "knowledge/db", to: "knowledge/git", count: 1 },
		]);
	});
});
