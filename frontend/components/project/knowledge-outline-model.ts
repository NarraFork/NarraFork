/**
 * The knowledge files as ONE outline: directories hold files, a file holds its headings, a
 * heading its paragraphs and list items. The outline and the map draw the same nodes.
 *
 * Nothing here is stored: the upper levels are the directories (`knowledge-tree-model.ts`), the
 * lower ones a text parsed when it is opened (`parseMarkdownSections`).
 */
import { blockTitle, type OutlineItem, parseMarkdownSections } from "@shared/outline";
import { type KnowledgeTreeNode } from "./knowledge-tree-model";

export interface KnowledgeOutlineNode {
	/** The directory's or file's path; a block is `<file>#<index path>`, e.g. `knowledge/a.md#0.2`. */
	id: string;
	/** One line of plain text. */
	title: string;
	/** A directory or a file of the tree. */
	page?: KnowledgeTreeNode;
	/** A block's markdown, and the file it is written in. */
	block?: { content: string; heading: boolean; path: string };
	children: KnowledgeOutlineNode[];
	/** Has something inside, whether or not it is read yet. */
	folds: boolean;
	/** Its text is still being read. */
	loading?: boolean;
}

/** Texts past this are read as a document: splitting them would hold the page up. */
export const OUTLINE_TEXT_MAX = 200_000;

const HEADING = /^#{1,6}\s+/;

function blockNode(item: OutlineItem, path: string, id: string): KnowledgeOutlineNode {
	const heading = HEADING.test(item.content);
	const box = item.task ? { todo: "☐ ", doing: "◐ ", done: "☑ ", cancelled: "☒ " } : null;
	const content =
		(box && item.task ? box[item.task.status] : "") + item.content.replace(HEADING, "");
	return {
		id,
		title: blockTitle(content),
		block: { content, heading, path },
		children: item.children.map((child, index) => blockNode(child, path, `${id}.${index}`)),
		folds: item.children.length > 0,
	};
}

/** A text's blocks. Its only top heading is the page's title again, so what it holds comes up. */
export function knowledgeBlocks(path: string, text: string): KnowledgeOutlineNode[] {
	const items = parseMarkdownSections(text);
	const [first] = items;
	const top =
		first && /^#\s/.test(first.content) && !items.slice(1).some((item) => /^#\s/.test(item.content))
			? [...first.children, ...items.slice(1)]
			: items;
	return top.map((item, index) => blockNode(item, path, `${path}#${index}`));
}

export interface OutlineSource {
	/** What a file holds; undefined while it is not read. */
	blocks(path: string): KnowledgeOutlineNode[] | undefined;
	open(node: Pick<KnowledgeOutlineNode, "id" | "page" | "block">): boolean;
}

/** The outline under a directory or file, read as deep as it is open. */
export function knowledgeOutline(
	page: KnowledgeTreeNode,
	source: OutlineSource,
	root = true,
): KnowledgeOutlineNode {
	const text = page.file?.kind === "text" ? page.file.path : undefined;
	const node: KnowledgeOutlineNode = {
		id: page.id,
		title: page.title,
		page,
		children: [],
		folds: !!text || page.children.length > 0,
	};
	if (!root && !source.open(node)) return node;
	const blocks = text ? source.blocks(text) : [];
	node.loading = blocks === undefined;
	node.children = [
		...(blocks ?? []),
		...page.children.map((child) => knowledgeOutline(child, source, false)),
	];
	if (blocks && node.children.length === 0) node.folds = false;
	return node;
}

/** The texts to read for what is open. */
export function openKnowledgeTexts(
	page: KnowledgeTreeNode,
	open: OutlineSource["open"],
	root = true,
): string[] {
	if (!root && !open({ id: page.id, page })) return [];
	return [
		...(page.file?.kind === "text" ? [page.file.path] : []),
		...page.children.flatMap((child) => openKnowledgeTexts(child, open, false)),
	];
}

/** The node of a directory or file, with the nodes above it, outermost first. */
export function knowledgeTrail(root: KnowledgeTreeNode, id: string): KnowledgeTreeNode[] {
	if (root.id === id) return [root];
	const next = root.children.find((child) => id === child.id || id.startsWith(`${child.id}/`));
	const rest = next ? knowledgeTrail(next, id) : [];
	return rest.length > 0 ? [root, ...rest] : [];
}

export interface KnowledgeConnection {
	from: string;
	to: string;
	/** Links it stands for, in either direction. */
	count: number;
}

/**
 * The links between the nodes a map shows. A link of a file inside a closed directory is drawn
 * from that directory, so a folded map tells which areas belong together. Links along the tree
 * (a page and what it holds) are the tree's own lines already.
 */
export function knowledgeConnections(
	links: readonly { from: string; to: string }[],
	shown: ReadonlySet<string>,
	nodeOf: (path: string) => string | undefined,
): KnowledgeConnection[] {
	const standsFor = (path: string): string | undefined => {
		for (let id = nodeOf(path); id?.includes("/"); id = id.slice(0, id.lastIndexOf("/")))
			if (shown.has(id)) return id;
		return undefined;
	};
	const out = new Map<string, KnowledgeConnection>();
	for (const link of links) {
		const from = standsFor(link.from);
		const to = standsFor(link.to);
		if (!from || !to || from === to) continue;
		if (from.startsWith(`${to}/`) || to.startsWith(`${from}/`)) continue;
		const key = from < to ? `${from}\n${to}` : `${to}\n${from}`;
		const known = out.get(key);
		if (known) known.count++;
		else out.set(key, { from, to, count: 1 });
	}
	return [...out.values()];
}
