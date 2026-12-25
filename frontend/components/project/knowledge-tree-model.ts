import type { KnowledgeFile, KnowledgeListedFile } from "@shared/project-knowledge";

/** A directory (with its `index.md` as `file`) or a single file of the knowledge tree. */
export interface KnowledgeTreeNode {
	/** The directory's or the file's path. */
	id: string;
	title: string;
	file?: KnowledgeListedFile;
	children: KnowledgeTreeNode[];
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** Where a file stands in the tree: a directory's index and a canvas stand for the directory. */
export function knowledgeNodeId(file: Pick<KnowledgeFile, "path" | "kind">): string {
	return file.kind === "canvas" || file.path.endsWith("/index.md")
		? parentOf(file.path)
		: file.path;
}

/**
 * `knowledge/` itself with everything under it, null without files. The hierarchy is the
 * directories': no order or parent is stored anywhere else.
 */
export function knowledgeRoot(files: readonly KnowledgeListedFile[]): KnowledgeTreeNode | null {
	const nodes = new Map<string, KnowledgeTreeNode>();
	const roots: KnowledgeTreeNode[] = [];
	const nodeAt = (id: string): KnowledgeTreeNode => {
		const known = nodes.get(id);
		if (known) return known;
		const node: KnowledgeTreeNode = { id, title: id.slice(id.lastIndexOf("/") + 1), children: [] };
		nodes.set(id, node);
		if (id.includes("/")) nodeAt(parentOf(id)).children.push(node);
		else roots.push(node);
		return node;
	};
	for (const file of files) {
		const node = nodeAt(knowledgeNodeId(file));
		node.file = file;
		node.title = file.title;
	}
	const sort = (list: KnowledgeTreeNode[]) => {
		list.sort((a, b) => (a.id < b.id ? -1 : 1));
		for (const node of list) sort(node.children);
	};
	sort(roots);
	return roots[0] ?? null;
}

/** Rows of the file list. `knowledge/` is not a row to unfold: its index is the first page. */
export function buildKnowledgeTree(files: readonly KnowledgeListedFile[]): KnowledgeTreeNode[] {
	const root = knowledgeRoot(files);
	if (!root) return [];
	return root.file ? [{ ...root, children: [] }, ...root.children] : root.children;
}

/** Directories to unfold so that a node is seen. */
export function knowledgeAncestors(id: string): string[] {
	const out: string[] = [];
	for (let parent = parentOf(id); parent.includes("/"); parent = parentOf(parent)) out.push(parent);
	return out;
}

/** The page shown before anything is picked. */
export function firstKnowledgeFile(files: readonly KnowledgeFile[]): KnowledgeFile | undefined {
	return (
		files.find((file) => file.path === "knowledge/index.md") ??
		files.find((file) => file.path === "knowledge/README.md") ??
		files[0]
	);
}

/**
 * The file a link in a rendered text means, or null when it is not in the tree. Texts are drawn
 * with `/<directory>` as their working directory, so a target reads `/knowledge/git/graph`.
 */
export function knowledgeFileAt(
	files: readonly KnowledgeFile[],
	target: string,
): KnowledgeFile | null {
	const path = target.replace(/^\/+|\/+$/g, "");
	const names = new Set([path, `${path}/index.md`, `${path}/App.tsx`]);
	return files.find((file) => names.has(file.path)) ?? null;
}
