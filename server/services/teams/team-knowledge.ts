/**
 * The knowledge check of `work.ready`: whether a work item's branch leaves the repository's
 * knowledge tree (`knowledge/`, conventions in `knowledge/README.md`) stale. Advisory: a stale
 * tree is a warning in the `work.ready` result (`warnings.knowledge`), never a refusal, and a
 * check that cannot run gives no warning.
 *
 * Everything is read at one head commit `work.ready` pinned (`head`), against the merge base of
 * that commit and the item's base commit:
 * - a node (as it is at the head) one of whose anchors matches a changed path needs the node
 *   file changed in the same branch (touching it counts, even only `verified_at`);
 * - a source file the branch added under `server/`, `frontend/` or `shared/` needs a node that
 *   anchors it.
 * Either gap is reported as {@link KnowledgeStaleDetails}. A head without a regular file at
 * exactly `knowledge/index.md` has no tree and is not checked; that is decided before anything
 * under `knowledge/` is listed.
 *
 * Git is read only through the hardened `team-git.ts`: one tree entry, a two-commit diff, a tree
 * listing with blob sizes, and the node blobs themselves, never the worktree. The count and byte
 * caps are enforced on the listed sizes before any blob is read, and each read stops past its
 * blob's size; matching work is capped too. When the check cannot run (git error, oversized tree
 * or listing), the result says so (`checked: false` with a reason) and readiness goes on without
 * a warning. The rules themselves (header parsing, anchor matching, source files) are
 * `shared/knowledge-tree.ts`, the same as the tool's.
 */
import {
	indexAnchors,
	isNodeFile,
	KNOWLEDGE_DIR,
	KNOWLEDGE_INDEX,
	type KnowledgeGaps,
	type KnowledgeNode,
	knowledgeGaps,
	parseNode,
} from "@shared/knowledge-tree";
import { type TeamGit, type TreeBlob, teamGit } from "./team-git";

/** At most this many node files are read; a larger tree fails the check. */
export const KNOWLEDGE_CHECK_MAX_NODE_FILES = 2000;
/** At most this many bytes of node files in total; a larger tree fails the check. */
export const KNOWLEDGE_CHECK_MAX_NODE_BYTES = 8 * 1024 * 1024;
/**
 * At most this many (path × directory-or-glob anchor) tests, the only part of matching that
 * grows with both sides; over it the check fails instead of holding the event loop.
 */
export const KNOWLEDGE_CHECK_MAX_MATCH_TESTS = 250_000;
/** Listed nodes and uncovered files in the warning; the rest are counted. */
export const KNOWLEDGE_STALE_LIST_MAX = 20;
/** Changed files listed per node in the warning; the rest are counted. */
export const KNOWLEDGE_STALE_FILES_PER_NODE = 10;
/** Node blobs read at once. */
const READ_CONCURRENCY = 16;

const DEFAULT_LIMITS = {
	maxNodeFiles: KNOWLEDGE_CHECK_MAX_NODE_FILES,
	maxNodeBytes: KNOWLEDGE_CHECK_MAX_NODE_BYTES,
	maxMatchTests: KNOWLEDGE_CHECK_MAX_MATCH_TESTS,
};
let limits = DEFAULT_LIMITS;

/** Lower the caps (tests); null restores them. */
export function setKnowledgeCheckLimitsForTests(next: Partial<typeof DEFAULT_LIMITS> | null): void {
	limits = next ? { ...DEFAULT_LIMITS, ...next } : DEFAULT_LIMITS;
}

/** What `work.ready` returns as `warnings.knowledge` when the tree is stale. */
export interface KnowledgeStaleDetails {
	head: string;
	mergeBase: string;
	/** Node files to update, each with changed files that hit its anchors. */
	nodes: Array<{ file: string; files: string[]; moreFiles: number }>;
	moreNodes: number;
	/** Added source files no node anchors. */
	uncovered: string[];
	moreUncovered: number;
}

/**
 * The check's outcome: not checked (no tree, or `unavailable` names why it could not run), or
 * checked, with `stale` when the branch leaves nodes stale or added files unanchored.
 */
export type KnowledgeCheckResult =
	| { checked: false; unavailable?: string }
	| { checked: true; head: string; nodeCount: number; stale: KnowledgeStaleDetails | null };

class KnowledgeCheckUnavailable extends Error {}

/** Refuse a node listing over the count or byte caps, from the listed sizes alone. */
function assertWithinReadCaps(files: readonly TreeBlob[]): void {
	if (files.length > limits.maxNodeFiles)
		throw new KnowledgeCheckUnavailable(
			`${KNOWLEDGE_DIR}/ holds ${files.length} node files, over the check's limit of ${limits.maxNodeFiles}`,
		);
	let bytes = 0;
	for (const file of files) {
		bytes += file.size;
		if (bytes > limits.maxNodeBytes)
			throw new KnowledgeCheckUnavailable(
				`${KNOWLEDGE_DIR}/ holds more than ${limits.maxNodeBytes} bytes of node files (${file.path} is ${file.size} bytes), over the check's limit`,
			);
	}
}

/** The first line of every Git LFS pointer file (git-lfs spec v1). */
const LFS_POINTER_PREFIX = "version https://git-lfs.github.com/spec/v1";

/** Read and parse the node blobs of the head; call it only after {@link assertWithinReadCaps}. */
async function readNodes(git: TeamGit, files: readonly TreeBlob[]): Promise<KnowledgeNode[]> {
	const nodes: KnowledgeNode[] = [];
	for (let start = 0; start < files.length; start += READ_CONCURRENCY) {
		const batch = files.slice(start, start + READ_CONCURRENCY);
		const texts = await Promise.all(
			batch.map(async (file) => ({
				file: file.path,
				text: await git.readBlob(file.oid, file.size),
			})),
		);
		for (const { file, text } of texts) {
			// A Git LFS pointer is not the node: its anchors are unknown, so the check cannot run.
			// Repository filters are never run to resolve it.
			if (text.startsWith(LFS_POINTER_PREFIX))
				throw new KnowledgeCheckUnavailable(
					`${file} is stored in Git LFS, so its anchors cannot be read from the commit`,
				);
			// A Markdown file without a node header anchors nothing (`check` reports it).
			const node = parseNode(file, text);
			if (node) nodes.push(node);
		}
	}
	return nodes;
}

function staleDetails(head: string, mergeBase: string, gaps: KnowledgeGaps): KnowledgeStaleDetails {
	return {
		head,
		mergeBase,
		nodes: gaps.nodes.slice(0, KNOWLEDGE_STALE_LIST_MAX).map((node) => ({
			file: node.file,
			files: node.files.slice(0, KNOWLEDGE_STALE_FILES_PER_NODE),
			moreFiles: Math.max(0, node.files.length - KNOWLEDGE_STALE_FILES_PER_NODE),
		})),
		moreNodes: Math.max(0, gaps.nodes.length - KNOWLEDGE_STALE_LIST_MAX),
		uncovered: gaps.uncovered.slice(0, KNOWLEDGE_STALE_LIST_MAX),
		moreUncovered: Math.max(0, gaps.uncovered.length - KNOWLEDGE_STALE_LIST_MAX),
	};
}

/**
 * Whether the branch at `head` leaves the knowledge tree stale (see the module comment). `head`
 * is the commit `work.ready` pinned; the worktree's files are never read, only git objects.
 * Never throws: a check that cannot run is `{ checked: false, unavailable }`.
 */
export async function checkKnowledge(input: {
	worktree: string;
	head: string;
	baseRef: string;
}): Promise<KnowledgeCheckResult> {
	const git = teamGit(input.worktree);
	const head = input.head;
	let gaps: KnowledgeGaps;
	let mergeBase: string;
	let nodeCount: number;
	try {
		// The marker first, by its exact path: a large knowledge/ without it is never listed.
		const marker = await git.treeEntry(head, KNOWLEDGE_INDEX);
		const isRegularFile =
			marker?.type === "blob" && (marker.mode === "100644" || marker.mode === "100755");
		if (!isRegularFile) return { checked: false };
		const files = (await git.treeBlobs(head, `${KNOWLEDGE_DIR}/`)).filter((file) =>
			isNodeFile(file.path),
		);
		assertWithinReadCaps(files);
		const changes = await git.branchFileChanges(input.baseRef, head);
		if (!changes)
			throw new KnowledgeCheckUnavailable(
				`the base ${input.baseRef} does not resolve to a commit sharing history with the branch`,
			);
		mergeBase = changes.mergeBase;
		const nodes = await readNodes(git, files);
		nodeCount = nodes.length;
		const index = indexAnchors(nodes);
		const tests = (changes.changed.length + changes.added.length) * index.patternAnchors;
		if (tests > limits.maxMatchTests)
			throw new KnowledgeCheckUnavailable(
				`${changes.changed.length} changed files against ${index.patternAnchors} directory or glob anchors is more matching than the check does`,
			);
		gaps = knowledgeGaps(nodes, changes.changed, changes.added, index);
	} catch (error) {
		// A KnowledgeCheckUnavailable, a GitError from team-git, or anything else: no warning.
		const reason = error instanceof Error ? error.message : String(error);
		return { checked: false, unavailable: reason.slice(0, 300) };
	}
	const stale =
		gaps.nodes.length > 0 || gaps.uncovered.length > 0 ? staleDetails(head, mergeBase, gaps) : null;
	return { checked: true, head, nodeCount, stale };
}
