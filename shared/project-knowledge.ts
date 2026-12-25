/** Read-only browsing of a project's `knowledge/` files: tree, search, one page, backlinks. */

export type KnowledgeFileKind = "text" | "html" | "canvas";

export interface KnowledgeFile {
	/** From the repository root: `knowledge/git/index.md`, `knowledge/git/graph/App.tsx`. */
	path: string;
	kind: KnowledgeFileKind;
	title: string;
}

export interface KnowledgeListResponse {
	files: KnowledgeFile[];
	/** `knowledge/` holds more files than are listed. */
	truncated: boolean;
}

export interface KnowledgeSearchHit extends KnowledgeFile {
	summary: string;
	/** Text around the first match in the body, when the body matched. */
	snippet: string;
}

export interface KnowledgeSearchResponse {
	hits: KnowledgeSearchHit[];
}

export interface KnowledgePageResponse extends KnowledgeFile {
	summary: string;
	/** An `.md` without its header, or a whole `.html`. Empty for a canvas, which is built apart. */
	content: string;
	/** Code this text describes: files, directories (`x/`) or globs, as its header lists them. */
	code: string[];
	/** Files that link here. */
	backlinks: KnowledgeFile[];
}

export interface KnowledgeCanvasResponse {
	title: string;
	js: string;
	css: string;
}
