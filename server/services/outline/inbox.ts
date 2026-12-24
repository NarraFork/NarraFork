/**
 * The outline's part of a person's inbox (human attention, outline P2 PR 7; design §3.3): only
 * what the person decides, ids and a summary per row (the client reads the rest from the
 * outline API).
 *
 *   - `outline_decision`, questions: the open questions put to them, one row per block they are
 *     under (D20), answered at once (`questions.ts`).
 *   - `outline_decision`, pending: the open changes to plans they locked (P2 PR 6), with the diff
 *     and confirm or reject on the page's pending API.
 *   - `outline_digest`: the confirmations an agent made on their behalf (a session they named to
 *     confirm for a locked plan) that they have not acknowledged, and their unread reports
 *     (P2 PR 11, owner decision Q4 = A): one row, shown while either is there, counted in the
 *     inbox like any row. `count` stays the confirmations (what older clients show); `reports`,
 *     `reportItems` and `reportIds` are the unread reports (one indexed read of their heads).
 *
 * A row is shown only while the person may read its space, and offers acting only while they may
 * write it. A session is named (id and title) only to people who may read it (P2 PR 6's rule);
 * others see a placeholder. Every read is indexed and bounded.
 */
import type { HumanAttentionItem } from "@shared/human-attention";
import type { OutlineDigestItem, OutlineDigestResponse } from "@shared/outline-api";
import { canReadSpace, canWriteSpace, narratorVisibility, type OutlinePrincipal } from "./access";
import { readDisplayNames } from "./access-reads";
import { listUnreadOutlineDigests } from "./digest-view";
import { isOutlineEnabled } from "./feature";
import { outlinePendingLabel } from "./model";
import { withCurrentDeciders } from "./pending";
import { listQuestionGroupsForUser, type OutlineQuestionGroup } from "./questions";
import { outlineStore } from "./store";
import { checkAttentionRead } from "./store/attention-read";
import type {
	OutlineAttentionRead,
	OutlinePendingInboxRow,
	OutlineSpaceRow,
	OutlineStore,
} from "./store/port";

export const OUTLINE_INBOX_LIMITS = {
	/** Open changes a person decides one read takes. */
	pending: 100,
	/** Unacknowledged confirmations one digest shows. */
	digest: 50,
	/** Characters of a row's summary. */
	summaryChars: 240,
} as const;

/** The id of a person's digest row (one per person). */
export const OUTLINE_DIGEST_ATTENTION_ID = "outline:d:digest";

function clip(text: string): string {
	return text.length > OUTLINE_INBOX_LIMITS.summaryChars
		? `${text.slice(0, OUTLINE_INBOX_LIMITS.summaryChars - 1)}…`
		: text;
}

/** Read and write access of the person to spaces, memoized for one request. */
function accessCache(principal: OutlinePrincipal, store: OutlineStore) {
	const spaces = new Map<string, Promise<{ space: OutlineSpaceRow; write: boolean } | null>>();
	return (spaceId: string) => {
		let found = spaces.get(spaceId);
		if (!found) {
			found = (async () => {
				const space = await store.getSpace(spaceId);
				if (!space || !(await canReadSpace(principal, space))) return null;
				return { space, write: await canWriteSpace(principal, space) };
			})();
			spaces.set(spaceId, found);
		}
		return found;
	};
}

/** The person's outline rows, by id. Empty while the outline is switched off. */
export async function listOutlineAttention(
	principal: OutlinePrincipal,
	options: { store?: OutlineStore; read?: OutlineAttentionRead } = {},
): Promise<HumanAttentionItem[]> {
	if (!isOutlineEnabled() || !principal.userId) return [];
	const store = options.store ?? outlineStore;
	const read = options.read ?? { deadlineAt: Date.now() + 2_000 };
	const { groups } = await listQuestionGroupsForUser(principal.userId, { store, read });
	checkAttentionRead(read);
	const pending = await store.listOpenPendingForDecider(
		principal.userId,
		OUTLINE_INBOX_LIMITS.pending,
		{
			all: true,
			read,
		},
	);
	const items = await projectDecisions(principal, store, groups, pending, read);
	return appendDigest(principal, store, items, read);
}

/** Limit before projecting. Keep an opaque boundary even if every pending row loses its ACL. */
export async function sessionOutlineDecisions(
	principal: OutlinePrincipal,
	narratorId: string,
	options: { limit: number; after?: { createdAt: string; id: string }; read: OutlineAttentionRead },
) {
	if (!isOutlineEnabled() || !principal.userId) return { items: [], boundary: null };
	const store = outlineStore;
	const { limit, after, read } = options;
	checkAttentionRead(read);
	const [questions, pending] = await Promise.all([
		listQuestionGroupsForUser(principal.userId, {
			store,
			read,
			session: { narratorId, limit, after },
		}),
		store.listOpenPendingForDecider(principal.userId, limit + 1, { narratorId, after, read }),
	]);
	const last = pending.length > limit ? pending[limit - 1] : null;
	let boundary = questions.boundary;
	if (last && (!boundary || last.createdAt <= boundary.createdAt))
		boundary = { createdAt: last.createdAt, id: `outline:p:${last.id}` };
	const items = await projectDecisions(
		principal,
		store,
		questions.groups,
		pending.slice(0, limit),
		read,
	);
	return {
		items: items.filter((item) => item.narratorId === narratorId && item.canAct),
		boundary: boundary ? { ...boundary, blocking: false } : null,
	};
}

/** The global window is not an existence check: a targeted session may contain a later row.
 * Check open routing, the current decider and space/session ACLs just as for the list. */
export async function readOutlineAttention(
	principal: OutlinePrincipal,
	requestId: string,
	read: OutlineAttentionRead,
): Promise<HumanAttentionItem[]> {
	if (!isOutlineEnabled() || !principal.userId) return [];
	checkAttentionRead(read);
	const store = outlineStore;
	if (requestId === "d:digest") return appendDigest(principal, store, [], read);
	const id = requestId.slice(2);
	if (requestId.startsWith("p:")) {
		const rows = await store.listOpenPendingForDecider(principal.userId, 1, {
			pendingId: id,
			read,
		});
		return projectDecisions(principal, store, [], rows, read);
	}
	if (!requestId.startsWith("q:")) return [];
	// A global overview requires an open route to this person, not a complete session
	// group. Ordinary siblings and old answers must not hide the person's live questions.
	const { groups } = await listQuestionGroupsForUser(principal.userId, {
		store,
		read,
		groupBlockId: id,
	});
	return projectDecisions(principal, store, groups, [], read);
}

const base = {
	source: "outline" as const,
	toolCallId: "",
	parentNarratorId: null,
	rootNarratorId: null,
	blocking: false,
};

async function projectDecisions(
	principal: OutlinePrincipal,
	store: OutlineStore,
	groups: OutlineQuestionGroup[],
	rows: OutlinePendingInboxRow[],
	read: OutlineAttentionRead,
) {
	checkAttentionRead(read);
	if (groups.length === 0 && rows.length === 0) return [];
	const access = accessCache(principal, store);
	const visible = narratorVisibility(principal);
	const items: HumanAttentionItem[] = [];
	const pending = await withCurrentDeciders(rows, { store, read });
	checkAttentionRead(read);
	const narratorIds = [
		...groups.flatMap((g) => g.askers.slice(0, 1)),
		...pending.flatMap((p) => (p.requesterSession ? [p.requesterSession] : [])),
	];
	const names = await readDisplayNames({ narratorIds });

	for (const group of groups) {
		checkAttentionRead(read);
		const a = await access(group.spaceId);
		if (!a) continue;
		const asker = group.askers[0] ?? "";
		const shown = asker !== "" && (await visible(asker));
		items.push({
			...base,
			id: `outline:q:${group.groupBlockId}`,
			kind: "outline_decision",
			requestId: `q:${group.groupBlockId}`,
			toolName: "Ask",
			narratorId: shown ? asker : "",
			narratorTitle: shown ? (names.narrators.get(asker) ?? null) : null,
			createdAt: group.createdAt,
			canAct: a.write,
			summary: clip(group.title),
			outline: {
				what: "questions",
				spaceId: group.spaceId,
				pageId: group.pageId,
				blockId: group.groupBlockId,
				pendingId: null,
				count: group.questionIds.length,
				sessionHidden: asker !== "" && !shown,
			},
		});
	}

	for (const row of pending) {
		checkAttentionRead(read);
		// Who decides it now: the lock as it is (a change of delegate since does not move it).
		const by = row.deciderJson.by;
		if (by.kind !== "human" || by.id !== principal.userId) continue;
		const a = await access(row.spaceId);
		if (!a) continue;
		const proposer = row.requesterSession ?? "";
		const shown = proposer !== "" && (await visible(proposer));
		items.push({
			...base,
			id: `outline:p:${row.id}`,
			kind: "outline_decision",
			requestId: `p:${row.id}`,
			toolName: "OutlineEdit",
			narratorId: shown ? proposer : "",
			narratorTitle: shown ? (names.narrators.get(proposer) ?? null) : null,
			createdAt: row.createdAt,
			canAct: a.write,
			summary: clip(row.summary || outlinePendingLabel(row.id)),
			outline: {
				what: "pending",
				spaceId: row.spaceId,
				pageId: row.pageId,
				blockId: row.rootBlockId,
				pendingId: row.id,
				count: row.opCount,
				sessionHidden: proposer !== "" && !shown,
			},
		});
	}

	checkAttentionRead(read);
	return items;
}

async function appendDigest(
	principal: OutlinePrincipal,
	store: OutlineStore,
	items: HumanAttentionItem[],
	read: OutlineAttentionRead,
) {
	checkAttentionRead(read);
	const digest = await readOutlineDigest(principal, { store, read });
	checkAttentionRead(read);
	const reports = await listUnreadOutlineDigests(principal, { store });
	checkAttentionRead(read);
	if (digest.items.length > 0 || reports.length > 0) {
		const first = digest.items[0] as OutlineDigestItem | undefined;
		const times = [
			...(first?.decidedAt ? [first.decidedAt] : []),
			...reports.map((r) => r.createdAt),
		].sort();
		items.push({
			...base,
			id: OUTLINE_DIGEST_ATTENTION_ID,
			kind: "outline_digest",
			requestId: "d:digest",
			toolName: "OutlineEdit",
			narratorId: "",
			narratorTitle: null,
			createdAt: times[times.length - 1] ?? new Date(0).toISOString(),
			canAct: true,
			// Localized by the client from the count.
			summary: "",
			outline: {
				what: "digest",
				spaceId: null,
				pageId: null,
				blockId: null,
				pendingId: null,
				count: digest.items.length,
				sessionHidden: false,
				reports: reports.length,
				reportItems: reports.reduce((n, r) => n + r.itemCount, 0),
				reportIds: reports.map((r) => r.id),
			},
		});
	}
	return items.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The confirmations agents made on the person's behalf that they have not acknowledged, in spaces
 * they may still read, oldest first (at most {@link OUTLINE_INBOX_LIMITS.digest}).
 */
export async function readOutlineDigest(
	principal: OutlinePrincipal,
	options: { store?: OutlineStore; read?: OutlineAttentionRead } = {},
): Promise<OutlineDigestResponse> {
	const store = options.store ?? outlineStore;
	const rows = await store.listUnseenDelegateConfirmations(
		principal.userId,
		OUTLINE_INBOX_LIMITS.digest + 1,
	);
	checkAttentionRead(options.read);
	const access = accessCache(principal, store);
	const visible = narratorVisibility(principal);
	const narratorIds = rows.flatMap((r) =>
		r.decidedByJson?.kind === "agent" ? [r.decidedByJson.id] : [],
	);
	const names = await readDisplayNames({ narratorIds });
	const items: OutlineDigestItem[] = [];
	for (const row of rows.slice(0, OUTLINE_INBOX_LIMITS.digest)) {
		checkAttentionRead(options.read);
		const a = await access(row.spaceId);
		if (!a || row.decidedByJson?.kind !== "agent") continue;
		const decider = row.decidedByJson.id;
		const shown = await visible(decider);
		items.push({
			pendingId: row.id,
			label: outlinePendingLabel(row.id),
			spaceId: row.spaceId,
			spaceKey: a.space.key,
			pageId: row.pageId,
			rootBlockId: row.rootBlockId,
			summary: clip(row.summary),
			opCount: row.opCount,
			decidedAt: row.decidedAt,
			decidedBy: {
				narratorId: shown ? decider : null,
				title: shown ? (names.narrators.get(decider) ?? null) : null,
				hidden: !shown,
			},
			commitId: row.decisionCommitId,
			canRevert: a.write,
		});
	}
	return { items, truncated: rows.length > OUTLINE_INBOX_LIMITS.digest };
}

/** The person acknowledges confirmations in their digest; returns how many. */
export async function markOutlineDigestSeen(
	principal: OutlinePrincipal,
	pendingIds: readonly string[],
	options: { store?: OutlineStore; now?: () => Date } = {},
): Promise<number> {
	const store = options.store ?? outlineStore;
	return await store.markDelegateConfirmationsSeen(
		principal.userId,
		pendingIds.slice(0, OUTLINE_INBOX_LIMITS.digest),
		(options.now?.() ?? new Date()).toISOString(),
	);
}
