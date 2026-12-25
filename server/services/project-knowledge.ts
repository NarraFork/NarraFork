/**
 * Read-only browsing of a project's `knowledge/` files: list, search, one page, its backlinks.
 *
 * The files are the source. `project_knowledge_files` and `project_knowledge_links` only make
 * them searchable and linkable backwards, and can be emptied at any time. There is no watcher and
 * no work at startup: opening the list or searching first compares names, sizes and modification
 * times in the project's own directory and reads the files that changed (`refreshIndex`).
 *
 * Only the project's main directory on this machine is indexed, so a worktree's edits show once
 * they are merged. Links in the tree are never followed when they are symbolic, and a page is
 * served only for a path the index holds. Members only (project write), the same people who can
 * start a session in that directory: a public project shares its sessions, not its files.
 */
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, posix, sep } from "node:path";
import { GEN_UI_ENTRY, KNOWLEDGE_DIRECTORY } from "@shared/gen-ui-files";
import { parseNode } from "@shared/knowledge-tree";
import type {
	KnowledgeCanvasResponse,
	KnowledgeFileKind,
	KnowledgeLinksResponse,
	KnowledgeListResponse,
	KnowledgePageResponse,
	KnowledgeSearchResponse,
} from "@shared/project-knowledge";
import { and, asc, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import { db } from "../db";
import {
	projectKnowledgeFiles as files,
	projectKnowledgeLinks as links,
	projects,
} from "../db/schema";
import { readQuery } from "../db/worker-read";
import { withDbRetry } from "../lib/db-resilience";
import { AppError, NotFoundError } from "../lib/errors";
import { loadProjectForAccess, type ProjectPrincipal } from "./project-acl";

export const KNOWLEDGE_INDEX_LIMITS = {
	files: 2000,
	/** Directory entries looked at, so a dependency folder left in the tree cannot run away. */
	entries: 20_000,
	depth: 16,
	/** Text of one file that is searchable. */
	fileBytes: 256 * 1024,
	/** Text of the whole tree that is searchable; files past it are listed by name only. */
	totalBytes: 16 * 1024 * 1024,
	/** One page as displayed. */
	pageBytes: 1024 * 1024,
	linksPerFile: 500,
	hits: 50,
	backlinks: 200,
	/** Links of the whole tree drawn on its map. */
	links: 20_000,
	/** Of a summary shown in a list row. */
	rowSummary: 240,
	terms: 8,
};
const READ_CONCURRENCY = 16;
/** Requests of one page view share a scan. */
const FRESH_MS = 1500;
const HTML_HEAD_BYTES = 16 * 1024;

type FileRow = typeof files.$inferInsert;
type Found = { path: string; kind: KnowledgeFileKind; size: number; stamp: string };

const workerRead = (maxRows: number, diagnosticSource: string, signal?: AbortSignal) => ({
	executionPolicy: "worker-required" as const,
	maxRows,
	timeoutMs: 5000,
	signal,
	diagnosticSource,
});

// ── Files on disk ───────────────────────────────────────────────────────────

const missing = (error: unknown) =>
	["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");

/**
 * Pages under `knowledge/`, sorted. A directory with an `App.tsx` is one canvas: everything
 * beside the entry belongs to its build, so nothing in it is listed on its own.
 */
async function scan(root: string): Promise<{ found: Found[]; truncated: boolean }> {
	const paths: Array<{ path: string; kind: KnowledgeFileKind }> = [];
	const top = await lstat(join(root, KNOWLEDGE_DIRECTORY)).catch((error) => {
		if (missing(error)) return null;
		throw error;
	});
	if (!top?.isDirectory()) return { found: [], truncated: false };
	let seen = 0;
	let truncated = false;
	const pending = [{ dir: KNOWLEDGE_DIRECTORY, depth: 0 }];
	for (let next = pending.shift(); next && !truncated; next = pending.shift()) {
		const { dir, depth } = next;
		const entries = await readdir(join(root, dir), { withFileTypes: true }).catch((error) => {
			if (missing(error)) return [];
			throw error;
		});
		seen += entries.length;
		if (depth > 0 && entries.some((entry) => entry.name === GEN_UI_ENTRY && entry.isFile())) {
			paths.push({ path: `${dir}/${GEN_UI_ENTRY}`, kind: "canvas" });
		} else {
			for (const entry of entries) {
				if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
				const path = `${dir}/${entry.name}`;
				if (entry.isDirectory()) {
					if (depth < KNOWLEDGE_INDEX_LIMITS.depth) pending.push({ dir: path, depth: depth + 1 });
				} else if (entry.isFile()) {
					if (/\.md$/i.test(entry.name)) paths.push({ path, kind: "text" });
					else if (/\.html?$/i.test(entry.name)) paths.push({ path, kind: "html" });
				}
			}
		}
		if (paths.length > KNOWLEDGE_INDEX_LIMITS.files || seen > KNOWLEDGE_INDEX_LIMITS.entries)
			truncated = true;
	}
	paths.sort((a, b) => (a.path < b.path ? -1 : 1));
	const found: Found[] = [];
	await inBatches(paths.slice(0, KNOWLEDGE_INDEX_LIMITS.files), async (item) => {
		const info = await lstat(join(root, item.path)).catch(() => null);
		if (info?.isFile())
			found.push({ ...item, size: info.size, stamp: `${info.size}:${info.mtimeMs}` });
	});
	found.sort((a, b) => (a.path < b.path ? -1 : 1));
	let budget = KNOWLEDGE_INDEX_LIMITS.totalBytes;
	for (const item of found) {
		if (item.kind !== "text") continue;
		budget -= Math.min(item.size, KNOWLEDGE_INDEX_LIMITS.fileBytes);
		if (budget < 0) item.stamp = `name:${item.stamp}`;
	}
	return { found, truncated };
}

async function inBatches<T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> {
	for (let start = 0; start < items.length; start += READ_CONCURRENCY)
		await Promise.all(items.slice(start, start + READ_CONCURRENCY).map(work));
}

/** The first `maxBytes` of a regular file that no symbolic link leads to. */
async function readText(
	root: string,
	path: string,
	maxBytes: number,
): Promise<{ text: string; size: number } | null> {
	const absolute = join(root, path);
	try {
		if ((await realpath(absolute)) !== absolute) return null;
		const handle = await open(absolute, "r");
		try {
			const info = await handle.stat();
			if (!info.isFile()) return null;
			const buffer = Buffer.alloc(Math.min(info.size, maxBytes));
			let length = 0;
			while (length < buffer.length) {
				const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
				if (bytesRead === 0) break;
				length += bytesRead;
			}
			return { text: buffer.toString("utf8", 0, length), size: info.size };
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

// ── One file into rows ──────────────────────────────────────────────────────

const unquote = (value: string) => value.replace(/^(["'])(.*)\1$/, "$2");

/** `[text](target)` outside code fences, as a path from the repository root. */
export function knowledgeLinksOf(path: string, body: string): string[] {
	const out = new Set<string>();
	let fence = "";
	for (const line of body.split("\n")) {
		const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (mark) {
			if (!fence) fence = mark;
			else if (mark[0] === fence[0] && mark.length >= fence.length) fence = "";
			continue;
		}
		if (fence) continue;
		for (const [, href] of line.matchAll(/\]\(<?([^()\s<>#?]{1,1024})/g)) {
			if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(href)) continue;
			let target = href;
			try {
				target = decodeURIComponent(href);
			} catch {}
			const to = posix.join(posix.dirname(path), target).replace(/\/+$/, "");
			if (to !== path && to.startsWith(`${KNOWLEDGE_DIRECTORY}/`)) out.add(to);
			if (out.size >= KNOWLEDGE_INDEX_LIMITS.linksPerFile) return [...out];
		}
	}
	return [...out];
}

async function toRows(root: string, projectId: string, item: Found) {
	const canvas = item.kind === "canvas";
	const row: FileRow = {
		projectId,
		path: item.path,
		kind: item.kind,
		title: posix.basename(canvas ? posix.dirname(item.path) : item.path),
		summary: "",
		body: "",
		stamp: item.stamp,
	};
	const none = { row, link: [] as string[], code: [] as string[] };
	if (canvas || item.stamp.startsWith("name:")) return none;
	const read = await readText(
		root,
		item.path,
		item.kind === "html" ? HTML_HEAD_BYTES : KNOWLEDGE_INDEX_LIMITS.fileBytes,
	);
	if (!read) return none;
	if (item.kind === "html") {
		const title = /<title>([^<]{1,300})<\/title>/i.exec(read.text)?.[1].trim();
		if (title) row.title = title;
		return none;
	}
	const node = parseNode(item.path, read.text);
	const body = node?.body ?? read.text;
	row.title = (
		unquote(node?.title ?? "") ||
		/^# +(.{1,300})/m.exec(body)?.[1].trim() ||
		row.title
	).slice(0, 300);
	row.summary = unquote(node?.summary ?? "").slice(0, 1000);
	row.body = body;
	return {
		row,
		link: knowledgeLinksOf(item.path, body),
		code: [...new Set(node?.anchors ?? [])].slice(0, KNOWLEDGE_INDEX_LIMITS.linksPerFile),
	};
}

// ── The index ───────────────────────────────────────────────────────────────

type Refreshed = { truncated: boolean };
const refreshes = new Map<string, { root: string; result: Promise<Refreshed>; doneAt?: number }>();

/** Brings the index up to the files on disk. Callers at the same moment share one scan. */
function refreshIndex(projectId: string, root: string): Promise<Refreshed> {
	const current = refreshes.get(projectId);
	if (
		current?.root === root &&
		(current.doneAt === undefined || Date.now() - current.doneAt < FRESH_MS)
	)
		return current.result;
	const entry: { root: string; result: Promise<Refreshed>; doneAt?: number } = {
		root,
		// A scan of another directory (the project was moved) must finish first, not interleave.
		result: Promise.resolve(current?.result)
			.catch(() => {})
			.then(() => refresh(projectId, root)),
	};
	refreshes.set(projectId, entry);
	entry.result.then(
		() => {
			entry.doneAt = Date.now();
			setTimeout(() => {
				if (refreshes.get(projectId) === entry) refreshes.delete(projectId);
			}, FRESH_MS).unref();
		},
		() => {
			if (refreshes.get(projectId) === entry) refreshes.delete(projectId);
		},
	);
	return entry.result;
}

async function refresh(projectId: string, root: string): Promise<Refreshed> {
	const { found, truncated } = await scan(root);
	const stored = await readQuery(
		db
			.select({ path: files.path, stamp: files.stamp })
			.from(files)
			.where(eq(files.projectId, projectId))
			.limit(KNOWLEDGE_INDEX_LIMITS.files),
		workerRead(KNOWLEDGE_INDEX_LIMITS.files, "knowledge.stamps"),
	);
	const known = new Map(stored.map((row) => [row.path, row.stamp]));
	const changed = found.filter((item) => known.get(item.path) !== item.stamp);
	for (const item of found) known.delete(item.path);
	const gone = [...known.keys()];
	for (let start = 0; start < gone.length; start += 200)
		await replace(projectId, gone.slice(start, start + 200), []);
	// Small transactions with reads between them: a first index never holds the write lock long.
	for (let start = 0; start < changed.length; start += READ_CONCURRENCY) {
		const batch = changed.slice(start, start + READ_CONCURRENCY);
		const rows = await Promise.all(batch.map((item) => toRows(root, projectId, item)));
		await replace(
			projectId,
			batch.map((item) => item.path),
			rows,
		);
	}
	return { truncated };
}

async function replace(
	projectId: string,
	paths: string[],
	rows: Awaited<ReturnType<typeof toRows>>[],
): Promise<void> {
	await withDbRetry(
		async () =>
			db.transaction((tx) => {
				tx.delete(files)
					.where(and(eq(files.projectId, projectId), inArray(files.path, paths)))
					.run();
				tx.delete(links)
					.where(and(eq(links.projectId, projectId), inArray(links.fromPath, paths)))
					.run();
				if (rows.length === 0) return;
				// The project can be deleted while its files are read.
				const project = tx
					.select({ id: projects.id })
					.from(projects)
					.where(eq(projects.id, projectId))
					.get();
				if (!project) return;
				for (const { row, link, code } of rows) {
					tx.insert(files).values(row).run();
					const targets = [
						...link.map((toPath) => ({ kind: "link" as const, toPath })),
						...code.map((toPath) => ({ kind: "code" as const, toPath })),
					].map((target) => ({ projectId, fromPath: row.path, ...target }));
					for (let start = 0; start < targets.length; start += 100)
						tx.insert(links)
							.values(targets.slice(start, start + 100))
							.run();
				}
			}),
		{ label: "knowledge.index" },
	);
}

// ── Reads ───────────────────────────────────────────────────────────────────

/** The project's directory for a member; null when it has none on this machine. */
async function openProject(projectId: string, principal: ProjectPrincipal): Promise<string | null> {
	const row = await loadProjectForAccess(projectId, principal, "write");
	if (!row.gitPath) return null;
	return realpath(row.gitPath).catch((error) => {
		if (missing(error)) return null;
		throw error;
	});
}

export async function listKnowledge(
	projectId: string,
	principal: ProjectPrincipal,
	signal?: AbortSignal,
): Promise<KnowledgeListResponse> {
	const root = await openProject(projectId, principal);
	if (!root) return { files: [], truncated: false };
	const { truncated } = await refreshIndex(projectId, root);
	const rows = await readQuery(
		db
			.select({
				path: files.path,
				kind: files.kind,
				title: files.title,
				summary: sql<string>`substr(${files.summary}, 1, ${KNOWLEDGE_INDEX_LIMITS.rowSummary})`,
			})
			.from(files)
			.where(eq(files.projectId, projectId))
			.orderBy(asc(files.path))
			.limit(KNOWLEDGE_INDEX_LIMITS.files),
		workerRead(KNOWLEDGE_INDEX_LIMITS.files, "knowledge.list", signal),
	);
	return { files: rows, truncated };
}

/** Every link between the tree's texts (`readKnowledgePage` gives one file's backlinks). */
export async function listKnowledgeLinks(
	projectId: string,
	principal: ProjectPrincipal,
	signal?: AbortSignal,
): Promise<KnowledgeLinksResponse> {
	const root = await openProject(projectId, principal);
	if (!root) return { links: [] };
	await refreshIndex(projectId, root);
	const rows = await readQuery(
		db
			.select({ from: links.fromPath, to: links.toPath })
			.from(links)
			.where(and(eq(links.projectId, projectId), eq(links.kind, "link")))
			.limit(KNOWLEDGE_INDEX_LIMITS.links),
		workerRead(KNOWLEDGE_INDEX_LIMITS.links, "knowledge.links", signal),
	);
	return { links: rows };
}

const like = (term: string) => `%${term.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * Files that hold every word of the query in their path, title, summary or text; matches in the
 * title come first, then the summary. A plain scan of one project's rows on a read worker: the
 * tree is capped, and Chinese needs no word splitting this way.
 */
export async function searchKnowledge(
	projectId: string,
	principal: ProjectPrincipal,
	query: string,
	signal?: AbortSignal,
): Promise<KnowledgeSearchResponse> {
	const root = await openProject(projectId, principal);
	const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))].slice(
		0,
		KNOWLEDGE_INDEX_LIMITS.terms,
	);
	if (!root || terms.length === 0) return { hits: [] };
	await refreshIndex(projectId, root);
	const contains = (column: SQL | typeof files.title, term: string) =>
		sql`${column} like ${like(term)} escape '\\'`;
	const score = sql.join(
		terms.map(
			(term) =>
				sql`(case when ${contains(files.title, term)} then 8 when ${contains(sql`${files.path}`, term)} then 4 when ${contains(sql`${files.summary}`, term)} then 2 else 0 end)`,
		),
		sql` + `,
	);
	const at = sql`instr(lower(${files.body}), lower(${terms[0]}))`;
	const rows = await readQuery(
		db
			.select({
				path: files.path,
				kind: files.kind,
				title: files.title,
				summary: files.summary,
				snippet: sql<string>`case when ${at} > 0 then substr(${files.body}, max(1, ${at} - 40), 160) else '' end`,
			})
			.from(files)
			.where(
				and(
					eq(files.projectId, projectId),
					...terms.map(
						(term) =>
							sql`(${contains(files.title, term)} or ${contains(sql`${files.path}`, term)} or ${contains(sql`${files.summary}`, term)} or ${contains(sql`${files.body}`, term)})`,
					),
				),
			)
			.orderBy(sql`${score} desc`, asc(files.path))
			.limit(KNOWLEDGE_INDEX_LIMITS.hits),
		workerRead(KNOWLEDGE_INDEX_LIMITS.hits, "knowledge.search", signal),
	);
	return {
		hits: rows.map((row) => ({ ...row, snippet: row.snippet.replace(/\s+/g, " ").trim() })),
	};
}

/** The directory of a project and one indexed file in it. */
async function openPage(projectId: string, principal: ProjectPrincipal, path: string) {
	const root = await openProject(projectId, principal);
	if (root) await refreshIndex(projectId, root);
	const row = root
		? db
				.select({
					path: files.path,
					kind: files.kind,
					title: files.title,
					summary: files.summary,
				})
				.from(files)
				.where(and(eq(files.projectId, projectId), eq(files.path, path)))
				.get()
		: undefined;
	if (!root || !row) throw new NotFoundError("Knowledge file", path);
	return { root, row };
}

export async function readKnowledgePage(
	projectId: string,
	principal: ProjectPrincipal,
	path: string,
	signal?: AbortSignal,
): Promise<KnowledgePageResponse> {
	const { root, row } = await openPage(projectId, principal, path);
	let content = "";
	if (row.kind !== "canvas") {
		const read = await readText(root, path, KNOWLEDGE_INDEX_LIMITS.pageBytes);
		if (!read) throw new NotFoundError("Knowledge file", path);
		if (read.size > KNOWLEDGE_INDEX_LIMITS.pageBytes)
			throw new AppError("This file is too large to display", 413, "KNOWLEDGE_TOO_LARGE");
		content = row.kind === "text" ? (parseNode(path, read.text)?.body ?? read.text) : read.text;
	}
	// `[x](git/)` names the directory: its index, or its canvas.
	const entry = [`index.md`, GEN_UI_ENTRY].includes(posix.basename(path));
	const names = entry ? [path, posix.dirname(path)] : [path];
	const [code, backlinks] = await Promise.all([
		readQuery(
			db
				.select({ path: links.toPath })
				.from(links)
				.where(
					and(eq(links.projectId, projectId), eq(links.fromPath, path), eq(links.kind, "code")),
				)
				.limit(KNOWLEDGE_INDEX_LIMITS.linksPerFile),
			workerRead(KNOWLEDGE_INDEX_LIMITS.linksPerFile, "knowledge.code", signal),
		),
		readQuery(
			db
				.selectDistinct({ path: files.path, kind: files.kind, title: files.title })
				.from(links)
				.innerJoin(files, and(eq(files.projectId, links.projectId), eq(files.path, links.fromPath)))
				.where(
					and(
						eq(links.projectId, projectId),
						inArray(links.toPath, names),
						eq(links.kind, "link"),
						ne(links.fromPath, path),
					),
				)
				.orderBy(asc(files.path))
				.limit(KNOWLEDGE_INDEX_LIMITS.backlinks),
			workerRead(KNOWLEDGE_INDEX_LIMITS.backlinks, "knowledge.backlinks", signal),
		),
	]);
	return { ...row, content, code: code.map((item) => item.path), backlinks };
}

/**
 * Builds a canvas under `knowledge/` for the browse page, with the compiler a session's preview
 * uses. No project component kit here: a kit is approved and served per session.
 */
export async function buildKnowledgeCanvas(
	projectId: string,
	principal: ProjectPrincipal,
	path: string,
	signal: AbortSignal,
): Promise<KnowledgeCanvasResponse> {
	const { root, row } = await openPage(projectId, principal, path);
	if (row.kind !== "canvas") throw new NotFoundError("Knowledge file", path);
	const [{ buildGenUiPreview }, { uiError }, { localWorkspaceContext }] = await Promise.all([
		import("./gen-ui/preview"),
		import("./gen-ui/files"),
		import("./workspace-context-service"),
	]);
	const workspace = localWorkspaceContext(root, 0, projectId, undefined);
	const inside = join(root, KNOWLEDGE_DIRECTORY) + sep;
	const { js, css } = await buildGenUiPreview(
		`project:${projectId}`,
		principal.userId,
		{
			version: 1,
			previewOnly: true,
			knowledge: true,
			liveRevision: workspace.revision,
			toolUseId: "",
			toolCallId: "",
			deviceId: workspace.deviceId,
			workspaceKey: workspace.contextKey,
			cwd: workspace.cwd,
			directory: join(root, posix.dirname(path)),
			entry: GEN_UI_ENTRY,
			title: row.title,
		},
		signal,
		{
			workspace: async () => workspace,
			async authorize(_narrator, _user, _device, file) {
				if (!(await realpath(file)).startsWith(inside)) throw uiError("File read denied", 403);
				return file;
			},
			kit: async () => null,
		},
	);
	return { title: row.title, js, css };
}
