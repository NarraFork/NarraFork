/** SQLite fixtures for Outline services. They never launch a session or model. */
import { afterEach, beforeEach } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { narrators, outlineTaskClaims, users } from "../../db/schema";
import { generateId } from "../../lib/id";
import { settings } from "../../lib/settings";
import { ensureSessionSpace } from "../outline/spaces";
import { outlineStore } from "../outline/store";
import { type OutlineOp, writeOutline } from "../outline/write";

const MODEL = "anthropic:claude-sonnet-4-20250514";
const NOW = "2026-11-06T00:00:00.000Z";

export function enableOutlineForTests() {
	let original: boolean;
	beforeEach(() => {
		original = settings.outline.enabled;
		settings.outline.enabled = true;
	});
	afterEach(() => {
		settings.outline.enabled = original;
	});
}

export const REPORT = `# Findings
The race is in refresh():

- it reuses the token it read before the lock [[Kx81mPqa/Ab3dEf9Q]]
- [ ] a regression test is still missing @agent:w-auth

## Evidence
| case | result |
|---|---|
| two refreshes | second one rejected |

\`\`\`ts
await refresh(); // auth.ts:42
\`\`\`
`;

export async function user(name = "alice"): Promise<string> {
	const id = generateId();
	await db.insert(users).values({
		id,
		username: `${name}-${id}`,
		passwordHash: "x",
		role: "user",
		createdAt: NOW,
	});
	return id;
}

export async function rootSession(
	owner: string,
	options: { backend?: "spec" | "outline"; title?: string; traits?: string[] } = {},
): Promise<string> {
	const id = generateId();
	await db.insert(narrators).values({
		id,
		type: "primary",
		variant: "primary",
		title: options.title ?? "Root",
		traits: options.traits ?? ["standalone"],
		model: MODEL,
		cwd: process.env.HOME,
		permissionMode: "default",
		status: "working",
		taskBackend: options.backend ?? "outline",
		ownerUserId: owner,
		autoContinuationOverride: "off",
		createdAt: NOW,
		updatedAt: NOW,
	});
	return id;
}

/** Persist the holder relationship an older Outline claim can refer to; no runtime involved. */
export async function holderRow(root: string): Promise<string> {
	const id = generateId();
	await db.insert(narrators).values({
		id,
		type: "subagent",
		parentNarratorId: root,
		aclRootNarratorId: root,
		status: "idle",
		createdAt: NOW,
		updatedAt: NOW,
	});
	return id;
}

/** Write in `space` as the agent `narratorId`. */
export async function write(spaceId: string, narratorId: string, owner: string, ops: OutlineOp[]) {
	return await writeOutline({
		spaceId,
		ops,
		actor: { kind: "agent", id: narratorId },
		responsibleUserId: owner,
		narratorId,
	});
}

/** A task with a note, a step and a second line under its title, in the root's session space. */
export async function seedTask(root: string, owner: string, title = "Fix the refresh race") {
	const space = await ensureSessionSpace(root);
	const r = await write(space.id, root, owner, [
		{ op: "insert", tempId: "page", parent: null, content: "Auth work" },
		{
			op: "insert",
			tempId: "t",
			parent: { tempId: "page" },
			content: `${title}\nAcceptance: two refreshes never both succeed`,
			task: { status: "todo" },
		},
		{
			op: "insert",
			parent: { tempId: "t" },
			content: "Plan: carry the version, reject older ones",
		},
		{
			op: "insert",
			tempId: "step",
			parent: { tempId: "t" },
			content: "Add a regression test",
			task: { status: "todo" },
		},
	]);
	const task = r.results[1];
	const step = r.results[3];
	if (!task || !step) throw new Error("seed failed");
	return { space, task, step };
}

export async function claimOf(blockId: string) {
	return (await outlineStore.getTaskClaims([blockId]))[0] ?? null;
}

export async function blockOf(blockId: string) {
	const block = await outlineStore.getBlock(blockId);
	if (!block) throw new Error(`no block ${blockId}`);
	return block;
}

/** What is under a block, in order, as `content` with children. */
export async function treeUnder(spaceId: string, blockId: string): Promise<unknown[]> {
	const rows = await outlineStore.listChildren(spaceId, blockId, 500);
	return await Promise.all(
		rows.map(async (row) => {
			const kids = await treeUnder(spaceId, row.id);
			return kids.length > 0 ? { content: row.content, children: kids } : row.content;
		}),
	);
}

/** Let a held claim's lease run out, as a server stopped for a while would. */
export async function expireLease(blockId: string) {
	await db
		.update(outlineTaskClaims)
		.set({ expiresAt: "2000-01-01T00:00:00.000Z" })
		.where(eq(outlineTaskClaims.taskBlockId, blockId));
}
