import { z } from "zod/v4";
import {
	addKnowledgeRevisionSchema,
	createKnowledgeEntrySchema,
	updateKnowledgeEntryAclSchema,
	updateKnowledgeEntrySchema,
} from "../../../lib/validators";
import { knowledgeAcl, type Principal } from "../../../services/knowledge-acl";
import { knowledgeBranchService } from "../../../services/knowledge-branch-service";
import { knowledgeService } from "../../../services/knowledge-service";
import type { ToolContext, ToolDefinition, ToolResult } from "../types";
import { isKnowledgeReadAction } from "./knowledge-actions";

/**
 * KnowledgeCreate / KnowledgeEdit — the contributor-facing knowledge tools.
 *
 * Model: every user has a PERSONAL knowledge library that sits beside the global base
 * (like a fork). You create/edit personal entries freely; to share them you PUBLISH (a
 * review-gated merge into the global base). Users with write permission on the target
 * may instead write the global base directly (`direct: true`).
 *
 * Authorization is enforced in the service layer per action; the tools only require user
 * permission for writes (and the publish/global-write paths trigger danger reflection
 * under bypassPermissions — see classifyDanger).
 */

async function principalOf(ctx: ToolContext): Promise<Principal> {
	const caps = await knowledgeAcl.resolveCapsByUserId(ctx.userId);
	return { userId: caps.userId, role: caps.role };
}

function deny(message: string): ToolResult {
	return { output: message, isError: true };
}

async function assertCollectionProjectContext(
	collectionId: string,
	projectId: string | null | undefined,
): Promise<void> {
	if (!projectId) return;
	const collection = await knowledgeService.getCollection(collectionId);
	if (collection.projectId && collection.projectId !== projectId) {
		throw new Error("Knowledge resource is outside the narrator project context");
	}
}

async function assertKnowledgeProjectContext(
	principal: Principal,
	ctx: ToolContext,
	input: Record<string, unknown>,
): Promise<void> {
	if (!ctx.projectId) return;
	for (const key of ["collectionId", "collectionTargetId"] as const) {
		const collectionId = input[key];
		if (typeof collectionId === "string" && collectionId) {
			await assertCollectionProjectContext(collectionId, ctx.projectId);
		}
	}
	if (typeof input.entryId === "string" && input.entryId) {
		await knowledgeService.getEntry(input.entryId, { projectId: ctx.projectId });
	}
	if (typeof input.personalEntryId === "string" && input.personalEntryId) {
		const personal = await knowledgeBranchService.getMine(principal, input.personalEntryId);
		if (personal.entryId) {
			await knowledgeService.getEntry(personal.entryId, { projectId: ctx.projectId });
		} else if (personal.targetCollectionId) {
			await assertCollectionProjectContext(personal.targetCollectionId, ctx.projectId);
		}
	}
}

// ─── KnowledgeCreate ───
export const knowledgeCreateTool: ToolDefinition = {
	name: "KnowledgeCreate",
	description:
		"Create a new knowledge entry, by default in your personal library, private to you until you publish it with KnowledgeEdit. With direct: true and write permission it goes straight into the shared base. To change an existing entry use KnowledgeEdit. KnowledgeLibrary list_collections shows the collections you can write to. Needs the user's approval.",
	parameters: z.object({
		title: z.string(),
		content: z.string().optional().describe("Markdown"),
		collectionId: z
			.string()
			.optional()
			.describe("Required with direct. Otherwise where you mean to publish it; can be set later"),
		tags: z.array(z.string()).optional().describe("direct only"),
		keywords: z
			.array(z.string())
			.optional()
			.describe(
				"Terms that surface this entry automatically when they appear in a later message or tool output. A few specific ones: proper nouns, error codes, API names. Not words under 3 characters or general ones like 'data' or 'error'. Without keywords it is found only by search",
			),
		direct: z
			.boolean()
			.optional()
			.describe(
				"Write to the shared base without review. Without write permission it fails and creates nothing",
			),
		fallbackToPersonal: z
			.boolean()
			.optional()
			.describe("With direct: without permission, create a personal entry instead of failing"),
		changeNote: z.string().optional().describe("direct only"),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const a = args as {
			title: string;
			content?: string;
			collectionId?: string;
			tags?: string[];
			keywords?: string[];
			direct?: boolean;
			fallbackToPersonal?: boolean;
			changeNote?: string;
		};
		// Pass the exact tool input: danger reflection, approval fingerprints and recovery all
		// compare against it, and the reviewer must see the content that will be written.
		const decision = await ctx.requestPermission(
			"KnowledgeCreate",
			{ ...a },
			ctx.currentToolUseId ?? "",
		);
		if (decision.behavior !== "allow") {
			return deny(
				decision.behavior === "deny" && decision.message
					? decision.message
					: "KnowledgeCreate was denied by the user.",
			);
		}
		try {
			const principal = await principalOf(ctx);
			if (!principal.userId) return deny("Cannot create knowledge without an identified user.");
			await assertKnowledgeProjectContext(principal, ctx, a);

			// Direct global create: only when explicitly requested, a collection is given, and the
			// caller actually has write capability there. createEntry enforces the capability; we
			// pre-check so a missing capability can be reported EXPLICITLY instead of silently
			// becoming a personal entry (the caller asked for a global write; a quiet downgrade
			// reads as success and the knowledge never reaches the shared base).
			let downgraded = false;
			let downgradeReason = "";
			if (a.direct) {
				if (!a.collectionId) {
					downgradeReason = "direct:true requires 'collectionId' (the target global collection)";
				} else {
					const caps = await knowledgeAcl.resolveCapsByUserId(ctx.userId);
					const col = await knowledgeService.getCollection(a.collectionId).catch(() => null);
					if (!col) {
						downgradeReason = `collection ${a.collectionId} was not found`;
					} else if (!knowledgeAcl.canWriteCollection(caps, col)) {
						downgradeReason = `you have no write permission on collection ${a.collectionId} (needs admin, collection owner, or a write grant)`;
					} else {
						const parsed = createKnowledgeEntrySchema.safeParse({
							collectionId: a.collectionId,
							title: a.title,
							content: a.content,
							tags: a.tags,
							keywords: a.keywords,
							changeNote: a.changeNote,
						});
						if (!parsed.success) return deny(`Invalid create input: ${parsed.error.message}`);
						const created = await knowledgeService.createEntry({
							...parsed.data,
							authorUserId: principal.userId,
							principal,
						});
						return {
							output: `Created global entry "${created.title}" (${created.id}).`,
							title: `KnowledgeCreate: ${created.title}`,
							metadata: { tool: "KnowledgeCreate", direct: true, entryId: created.id },
						};
					}
				}
				// Direct write was requested but cannot happen. Fail loudly unless the caller
				// opted into the downgrade.
				if (!a.fallbackToPersonal) {
					return {
						output:
							`Direct global create FAILED and nothing was created: ${downgradeReason}. ` +
							`Nothing was written to the global base or to your personal library. ` +
							`Options: (a) retry with fallbackToPersonal:true to create a PERSONAL entry and publish it for review later, ` +
							`(b) pick a collection you can write to (KnowledgeLibrary action 'list_collections' marks them writable), ` +
							`or (c) ask an admin for a write grant.`,
						isError: true,
						title: "KnowledgeCreate: direct create denied",
						metadata: {
							tool: "KnowledgeCreate",
							direct: true,
							created: false,
							downgraded: false,
							reason: downgradeReason,
						},
					};
				}
				downgraded = true;
			}

			// Default: create a standalone personal entry (to be published later).
			const personal = await knowledgeBranchService.createStandalone(principal, {
				title: a.title,
				content: a.content,
				targetCollectionId: a.collectionId,
				keywords: a.keywords,
			});
			return {
				output:
					`${downgraded ? `⚠️ DOWNGRADED: the requested DIRECT global create was not possible (${downgradeReason}), so this became a personal entry instead. Report this to the user. ` : ""}` +
					`Created a personal entry "${a.title}" (${personal.id}) in your personal library. ` +
					`It is private to you and ready to use: read it with KnowledgeRead (personalEntryId: "${personal.id}"), or edit it with KnowledgeEdit (save / update_meta). Publication is optional. Use KnowledgeEdit (action 'publish') only to share it into the global base` +
					`${a.collectionId ? "" : " (set a target collection first via action 'set_target')"}.`,
				title: `KnowledgeCreate: ${a.title}`,
				metadata: {
					tool: "KnowledgeCreate",
					direct: false,
					personalEntryId: personal.id,
					downgraded,
					...(downgraded ? { reason: downgradeReason } : {}),
				},
			};
		} catch (err) {
			return deny(`KnowledgeCreate failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	},
};

// ─── KnowledgeEdit ───
export const knowledgeEditTool: ToolDefinition = {
	name: "KnowledgeEdit",
	description: `Edit knowledge in your personal library, then publish it to the shared base. Every action except my_submissions needs the user's approval.

- save: write content to your personal version of an entry (entryId) or to a standalone personal entry (personalEntryId). With direct: true it writes the shared main version instead.
- rebase: merge the latest main into a personal entry that fell behind. On a conflict you get both versions to merge by hand.
- set_target: choose the collection for a standalone entry; required before publish.
- publish: submit a personal entry for review.
- my_submissions: your open publish requests and the next step for each. withdraw retracts one and keeps your personal entry. After a reviewer asks for changes, save the fixes and then resubmit.
- update_meta: change a shared entry's title, tags, keywords or status (needs write permission) or access fields (admin or owner), or a personal entry's title and keywords.
- transfer_owner, transfer_collection_owner: hand over ownership (admin or current owner).`,
	parameters: z.object({
		action: z.enum([
			"save",
			"rebase",
			"publish",
			"my_submissions",
			"withdraw",
			"resubmit",
			"set_target",
			"update_meta",
			"transfer_owner",
			"transfer_collection_owner",
		]),
		// Targeting: a linked personal entry references a global entry; a standalone one has its own id.
		entryId: z.string().optional().describe("Shared entry (save, update_meta, transfer_owner)"),
		personalEntryId: z
			.string()
			.optional()
			.describe("Your personal entry (save, rebase, publish, set_target, update_meta)"),
		content: z.string().optional().describe("save"),
		direct: z
			.boolean()
			.optional()
			.describe(
				"save: write the shared main version. Without write permission it fails and writes nothing",
			),
		fallbackToPersonal: z
			.boolean()
			.optional()
			.describe(
				"save with direct: without permission, save to your personal entry instead of failing",
			),
		changeNote: z.string().optional().describe("save, publish, resubmit"),
		// Author-side submission lifecycle (withdraw / resubmit)
		submissionId: z.string().optional().describe("withdraw, resubmit: from my_submissions"),
		reason: z.string().optional().describe("withdraw"),
		// set_target
		collectionId: z.string().optional().describe("set_target"),
		// update_meta
		title: z.string().optional().describe("update_meta"),
		tags: z.array(z.string()).optional().describe("update_meta"),
		keywords: z
			.array(z.string())
			.optional()
			.describe(
				"update_meta: replaces the terms that surface this entry automatically. Specific terms only, as in KnowledgeCreate; [] turns it off",
			),
		entryStatus: z.enum(["active", "archived"]).optional().describe("update_meta"),
		// update_meta — classification (admin or entry owner only; a plain write grant is not enough)
		classificationLevel: z
			.string()
			.nullable()
			.optional()
			.describe("update_meta: level name; null inherits the collection's. Admin or owner"),
		controlledTags: z
			.array(z.string())
			.optional()
			.describe("update_meta: tag ids a reader must hold. Admin or owner"),
		reviewTags: z
			.array(z.string())
			.optional()
			.describe("update_meta: tag ids a reviewer must hold. Admin or owner"),
		// transfer
		collectionTargetId: z.string().optional().describe("transfer_collection_owner: the collection"),
		newOwnerUserId: z
			.string()
			.nullable()
			.optional()
			.describe("transfer_*: null gives up ownership (admin only)"),
	}),
	async execute(args, ctx): Promise<ToolResult> {
		const a = args as Record<string, unknown>;
		const action = a.action as string;
		// Write actions require user permission; read actions (my_submissions) run directly —
		// mirroring KnowledgeReview, with the split owned by knowledge-actions.ts.
		if (!isKnowledgeReadAction(action)) {
			const decision = await ctx.requestPermission(
				"KnowledgeEdit",
				{ action, ...a },
				ctx.currentToolUseId ?? "",
			);
			if (decision.behavior !== "allow") {
				return deny(
					decision.behavior === "deny" && decision.message
						? decision.message
						: "KnowledgeEdit action was denied by the user.",
				);
			}
		}
		try {
			const principal = await principalOf(ctx);
			if (!principal.userId) return deny("Cannot edit knowledge without an identified user.");
			await assertKnowledgeProjectContext(principal, ctx, a);

			switch (action) {
				case "save":
					return await editSave(principal, a);
				case "rebase":
					return await editRebase(principal, a, ctx.signal);
				case "publish":
					return await editPublish(principal, a);
				case "my_submissions":
					return await editMySubmissions(principal, a);
				case "withdraw":
					return await editWithdraw(principal, a);
				case "resubmit":
					return await editResubmit(principal, a);
				case "set_target":
					return await editSetTarget(principal, a);
				case "update_meta":
					return await editUpdateMeta(principal, a);
				case "transfer_owner":
					return await editTransferOwner(principal, a);
				case "transfer_collection_owner":
					return await editTransferCollectionOwner(principal, a);
				default:
					return deny(`Unknown action: ${action}`);
			}
		} catch (err) {
			return deny(
				`KnowledgeEdit ${action} failed: ${err instanceof Error ? err.message : String(err)}`,
			);
		}
	},
};

// ─── KnowledgeEdit action handlers ───

async function editSave(principal: Principal, a: Record<string, unknown>): Promise<ToolResult> {
	const content = a.content;
	if (typeof content !== "string") return deny("save requires 'content'.");

	// Direct global main write (owner / write-grant only). addRevision enforces the gate.
	// A denied direct write is reported EXPLICITLY: silently turning it into a personal edit
	// looks like a successful global write to the caller and the change never reaches main.
	let downgraded = false;
	let downgradeReason = "";
	if (a.direct) {
		if (!a.entryId) {
			downgradeReason = "a direct global save requires 'entryId' (the global entry to revise)";
		} else {
			const caps = await knowledgeAcl.resolveCapsByUserId(principal.userId);
			const entryRow = await knowledgeService
				.getEntry(a.entryId as string, { principal })
				.catch(() => null);
			if (!entryRow) {
				downgradeReason = `entry ${a.entryId} was not found or is not readable by you`;
			} else if (!knowledgeAcl.canWriteMain(caps, entryRow)) {
				downgradeReason = `you have no write permission on entry ${a.entryId} (needs admin, entry owner, or a write grant)`;
			} else {
				const parsed = addKnowledgeRevisionSchema.safeParse({
					content,
					changeNote: a.changeNote,
				});
				if (!parsed.success) return deny(`Invalid save input: ${parsed.error.message}`);
				const result = await knowledgeService.addRevision(a.entryId as string, {
					...parsed.data,
					authorUserId: principal.userId,
					principal,
				});
				return {
					output: `Wrote a new global revision (v${(result as { version?: number }).version ?? "?"}) to entry ${a.entryId}.`,
					title: "KnowledgeEdit: save (direct)",
					metadata: { tool: "KnowledgeEdit", action: "save", direct: true, entryId: a.entryId },
				};
			}
		}
		if (!a.fallbackToPersonal) {
			return {
				output:
					`Direct global save FAILED and nothing was written: ${downgradeReason}. ` +
					`Neither the global main nor your personal entry was modified. ` +
					`Options: (a) retry with fallbackToPersonal:true to save into your personal entry and publish it for review, ` +
					`(b) drop direct:true and use the personal → publish flow, or (c) ask an admin for a write grant.`,
				isError: true,
				title: "KnowledgeEdit: save (direct denied)",
				metadata: {
					tool: "KnowledgeEdit",
					action: "save",
					direct: true,
					written: false,
					downgraded: false,
					reason: downgradeReason,
				},
			};
		}
		downgraded = true;
	}

	// Personal-entry edit. Resolve which personal entry to write.
	let draftId = a.personalEntryId as string | undefined;
	if (!draftId && a.entryId) {
		// Linked entry: get-or-create the caller's personal entry on it.
		const existing = await knowledgeBranchService.getMyDraft(principal, a.entryId as string);
		if (existing) {
			draftId = existing.id;
		} else {
			const created = await knowledgeBranchService.createDraft(principal, a.entryId as string, {});
			draftId = (created as { id: string }).id;
		}
	}
	if (!draftId) {
		return deny("save requires 'personalEntryId' (standalone) or 'entryId' (linked entry).");
	}
	await knowledgeBranchService.updateDraft(principal, draftId, { content });
	return {
		output:
			`${downgraded ? `⚠️ DOWNGRADED: the requested DIRECT global save was not possible (${downgradeReason}), so the content went to your personal entry instead. Report this to the user. ` : ""}` +
			`Saved content to your personal entry (${draftId}). Read it with KnowledgeRead personalEntryId. Publishing is optional, only when you want to share it through review.`,
		title: "KnowledgeEdit: save",
		metadata: {
			tool: "KnowledgeEdit",
			action: "save",
			direct: false,
			personalEntryId: draftId,
			downgraded,
			...(downgraded ? { reason: downgradeReason } : {}),
		},
	};
}

async function editRebase(
	principal: Principal,
	a: Record<string, unknown>,
	signal: AbortSignal,
): Promise<ToolResult> {
	const draftId = (a.personalEntryId as string) || (await resolveLinkedDraftId(principal, a));
	if (!draftId) return deny("rebase requires 'personalEntryId' or 'entryId'.");
	const res = await knowledgeBranchService.rebaseDraft(principal, draftId, {}, { signal });
	if (res.ok) {
		return {
			output: res.rebased
				? `Rebased your personal entry onto the latest main. Review the merged result, then publish.`
				: `Your personal entry is already based on the latest main; nothing to rebase.`,
			title: "KnowledgeEdit: rebase",
			metadata: { tool: "KnowledgeEdit", action: "rebase", rebased: res.rebased },
		};
	}
	return {
		output:
			`Rebase hit a conflict — your edit overlaps the latest main and can't be merged automatically.\n\n` +
			`Current main:\n\`\`\`\n${res.conflict.theirs}\n\`\`\`\n\nYour version:\n\`\`\`\n${res.conflict.yours}\n\`\`\`\n\n` +
			`Re-edit your personal entry (action 'save') to reconcile, then publish.`,
		title: "KnowledgeEdit: rebase (conflict)",
		metadata: { tool: "KnowledgeEdit", action: "rebase", conflict: true },
	};
}

async function editPublish(principal: Principal, a: Record<string, unknown>): Promise<ToolResult> {
	const draftId = (a.personalEntryId as string) || (await resolveLinkedDraftId(principal, a));
	if (!draftId) {
		return deny(
			"publish requires 'personalEntryId' or 'entryId'. " +
				"List your personal entries with KnowledgeLibrary (action 'list_mine') to find the id.",
		);
	}
	const submission = (await knowledgeBranchService.submitForReview(principal, draftId, {
		changeNote: a.changeNote as string | undefined,
	})) as { id: string; driftWarning?: { versionsBehind: number } | null } | undefined;
	if (!submission) return deny("publish did not produce a submission.");
	// A stale base is not an error (approve three-way-merges it), but say so NOW: rebasing
	// while the author is still in the loop is far cheaper than a conflict discovered by the
	// reviewer at approve time.
	const drift = submission.driftWarning
		? `\n\n⚠ This proposal is based on a main revision that is ${submission.driftWarning.versionsBehind} version(s) behind. ` +
			`The reviewer may hit a merge conflict. Consider action 'rebase' then publishing again.`
		: "";
	return {
		output:
			`Submitted your personal entry for publishing (submission ${submission.id}). ` +
			`A reviewer must approve before it enters the global base.${drift}`,
		title: submission.driftWarning
			? "KnowledgeEdit: publish (drifted base)"
			: "KnowledgeEdit: publish",
		metadata: {
			tool: "KnowledgeEdit",
			action: "publish",
			submissionId: submission.id,
			...(submission.driftWarning ? { drifted: true } : {}),
		},
	};
}

/**
 * Withdraw one of the caller's own unmerged publish requests.
 *
 * Exists because an agent could previously submit but never retract: the author-side exits
 * (withdraw / resubmit) were HTTP- and UI-only, so an agent that published and then got
 * `changes_requested` or `conflict` had no way to finish the job without a human.
 */
async function editWithdraw(principal: Principal, a: Record<string, unknown>): Promise<ToolResult> {
	if (!a.submissionId) {
		return deny(
			"withdraw requires 'submissionId'. Use action 'my_submissions' to list your open requests.",
		);
	}
	const res = await knowledgeBranchService.withdrawSubmission(principal, a.submissionId as string, {
		reason: a.reason as string | undefined,
	});
	return {
		output:
			`Withdrew publish request ${res.submissionId}. Your personal entry is untouched — ` +
			`edit it (action 'save') and publish again when ready.`,
		title: "KnowledgeEdit: withdraw",
		metadata: { tool: "KnowledgeEdit", action: "withdraw", submissionId: res.submissionId },
	};
}

/**
 * Re-submit after a reviewer requested changes. Content always comes from the CURRENT personal
 * entry, so the flow is: save the fixes, then resubmit.
 */
async function editResubmit(principal: Principal, a: Record<string, unknown>): Promise<ToolResult> {
	if (!a.submissionId) {
		return deny(
			"resubmit requires 'submissionId' (the request that got changes_requested). " +
				"Use action 'my_submissions' to find it.",
		);
	}
	const created = (await knowledgeBranchService.resubmit(principal, a.submissionId as string, {
		changeNote: a.changeNote as string | undefined,
	})) as { id: string; round?: number } | undefined;
	if (!created) return deny("resubmit did not produce a submission.");
	return {
		output:
			`Re-submitted as ${created.id} (round ${created.round ?? "?"}), built from your personal ` +
			`entry's current content. Make sure you saved your fixes first.`,
		title: "KnowledgeEdit: resubmit",
		metadata: { tool: "KnowledgeEdit", action: "resubmit", submissionId: created.id },
	};
}

/**
 * The caller's OWN open publish requests. `KnowledgeReview action 'list_submissions'` is the
 * REVIEWER view and deliberately excludes your own submissions, so without this an agent could
 * not see what happened to anything it published.
 */
async function editMySubmissions(
	principal: Principal,
	_a: Record<string, unknown>,
): Promise<ToolResult> {
	const rows = (await knowledgeBranchService.listMyOpenSubmissions(principal, {})) as {
		id: string;
		status: string;
		entryId: string | null;
		draftId: string;
		createdAt: string;
	}[];
	if (rows.length === 0) {
		return {
			output: "You have no open publish requests (nothing pending, in conflict, or bounced back).",
			title: "KnowledgeEdit: my_submissions",
			metadata: { tool: "KnowledgeEdit", action: "my_submissions", count: 0 },
		};
	}
	// Each status implies exactly one author-side next step; spelling it out avoids a guess.
	const nextStep: Record<string, string> = {
		pending: "awaiting review — action 'withdraw' to retract",
		conflict:
			"reviewer hit a conflict — 'rebase' + 'withdraw' then publish again, or let them resolve it",
		changes_requested: "changes requested — 'save' your fixes then action 'resubmit'",
	};
	const lines = rows.map(
		(r) =>
			`- [${r.id}] ${r.status}${r.entryId ? ` on entry ${r.entryId}` : " (new entry)"} — ${nextStep[r.status] ?? "no action available"}`,
	);
	return {
		output: `Your open publish requests (${rows.length}):\n${lines.join("\n")}`,
		title: "KnowledgeEdit: my_submissions",
		metadata: { tool: "KnowledgeEdit", action: "my_submissions", count: rows.length },
	};
}

async function editSetTarget(
	principal: Principal,
	a: Record<string, unknown>,
): Promise<ToolResult> {
	if (!a.personalEntryId) return deny("set_target requires 'personalEntryId'.");
	if (!a.collectionId) return deny("set_target requires 'collectionId'.");
	await knowledgeBranchService.updateStandaloneMeta(principal, a.personalEntryId as string, {
		targetCollectionId: a.collectionId as string,
	});
	return {
		output: `Set publish target collection to ${a.collectionId} for personal entry ${a.personalEntryId}.`,
		title: "KnowledgeEdit: set_target",
		metadata: { tool: "KnowledgeEdit", action: "set_target", personalEntryId: a.personalEntryId },
	};
}

async function editUpdateMeta(
	principal: Principal,
	a: Record<string, unknown>,
): Promise<ToolResult> {
	// Personal (standalone) entry: update its own title / keywords via the branch service.
	// tags/status don't apply to personal entries (they only exist on global entries).
	if (a.personalEntryId && !a.entryId) {
		const patch: { title?: string; keywords?: string[] } = {};
		if (a.title !== undefined) patch.title = a.title as string;
		if (a.keywords !== undefined) {
			if (!Array.isArray(a.keywords)) return deny("update_meta 'keywords' must be an array.");
			patch.keywords = a.keywords as string[];
		}
		if (Object.keys(patch).length === 0) {
			return deny("update_meta for a personal entry needs 'title' and/or 'keywords'.");
		}
		await knowledgeBranchService.updateStandaloneMeta(
			principal,
			a.personalEntryId as string,
			patch,
		);
		return {
			output: `Updated metadata for personal entry ${a.personalEntryId}.`,
			title: "KnowledgeEdit: update_meta",
			metadata: {
				tool: "KnowledgeEdit",
				action: "update_meta",
				personalEntryId: a.personalEntryId,
			},
		};
	}

	if (!a.entryId) {
		return deny("update_meta requires 'entryId' (global entry) or 'personalEntryId' (personal).");
	}
	const entryId = a.entryId as string;

	// Classification fields are a separate authority tier from content metadata: only admin
	// or the entry owner may set them (a write grant is not enough). Requested-but-unauthorized
	// → explicit error, never a silent no-op that leaves the entry mis-classified.
	const wantsAcl =
		a.classificationLevel !== undefined ||
		a.controlledTags !== undefined ||
		a.reviewTags !== undefined;
	let aclPatch: {
		classificationLevel?: string | null;
		controlledTags?: string[];
		reviewTags?: string[];
	} = {};
	if (wantsAcl) {
		const caps = await knowledgeAcl.resolveCapsByUserId(principal.userId);
		// getEntry with a principal enforces the read gate; unreadable → throws (caught upstream).
		const entryRow = (await knowledgeService.getEntry(entryId, { principal })) as {
			id: string;
			collectionId: string;
			ownerUserId?: string | null;
		};
		if (!knowledgeAcl.isEntryOwnerOrAdmin(caps, entryRow)) {
			return deny(
				`Not authorized to change classification on entry ${entryId}: setting classificationLevel / controlledTags / reviewTags requires admin or entry ownership (a write grant is not enough). ` +
					`No metadata was changed. Ask an admin to set it (KnowledgeAdmin action 'set_entry_acl'), or request ownership transfer.`,
			);
		}
		const parsedAcl = updateKnowledgeEntryAclSchema.safeParse({
			classificationLevel: a.classificationLevel,
			controlledTags: a.controlledTags,
			reviewTags: a.reviewTags,
		});
		if (!parsedAcl.success) {
			return deny(`Invalid update_meta classification input: ${parsedAcl.error.message}`);
		}
		aclPatch = parsedAcl.data;
	}

	const parsed = updateKnowledgeEntrySchema.safeParse({
		title: a.title,
		tags: a.tags,
		keywords: a.keywords,
		status: a.entryStatus,
	});
	if (!parsed.success) return deny(`Invalid update_meta input: ${parsed.error.message}`);
	const hasContentMeta = Object.values(parsed.data).some((v) => v !== undefined);
	// updateEntryMeta enforces write capability; skip it when only classification changed
	// (an owner without a write grant may still re-classify their own entry).
	if (hasContentMeta || !wantsAcl) {
		await knowledgeService.updateEntryMeta(entryId, parsed.data, principal);
	}
	if (wantsAcl) {
		await knowledgeService.updateEntryAcl(entryId, aclPatch);
	}
	return {
		output: `Updated metadata for global entry ${entryId}${wantsAcl ? ` (including classification: ${Object.keys(aclPatch).join(", ")})` : ""}.`,
		title: "KnowledgeEdit: update_meta",
		metadata: {
			tool: "KnowledgeEdit",
			action: "update_meta",
			entryId,
			aclChanged: wantsAcl ? Object.keys(aclPatch) : [],
		},
	};
}

async function editTransferOwner(
	principal: Principal,
	a: Record<string, unknown>,
): Promise<ToolResult> {
	if (!a.entryId) return deny("transfer_owner requires 'entryId'.");
	if (a.newOwnerUserId === undefined) {
		return deny("transfer_owner requires 'newOwnerUserId' (a user id, or null to abandon).");
	}
	const res = await knowledgeService.transferEntryOwner(
		a.entryId as string,
		a.newOwnerUserId as string | null,
		principal,
	);
	return {
		output: `Entry ${res.entryId} owner set to ${res.ownerUserId ?? "(none)"}.`,
		title: "KnowledgeEdit: transfer_owner",
		metadata: { tool: "KnowledgeEdit", action: "transfer_owner", entryId: a.entryId },
	};
}

async function editTransferCollectionOwner(
	principal: Principal,
	a: Record<string, unknown>,
): Promise<ToolResult> {
	if (!a.collectionTargetId)
		return deny("transfer_collection_owner requires 'collectionTargetId'.");
	if (a.newOwnerUserId === undefined) {
		return deny(
			"transfer_collection_owner requires 'newOwnerUserId' (a user id, or null to abandon).",
		);
	}
	const res = await knowledgeService.transferCollectionOwner(
		a.collectionTargetId as string,
		a.newOwnerUserId as string | null,
		principal,
	);
	return {
		output: `Collection ${res.collectionId} owner set to ${res.ownerUserId ?? "(none)"}.`,
		title: "KnowledgeEdit: transfer_collection_owner",
		metadata: { tool: "KnowledgeEdit", action: "transfer_collection_owner" },
	};
}

/** For a linked-entry action given only entryId, resolve the caller's active personal entry id. */
async function resolveLinkedDraftId(
	principal: Principal,
	a: Record<string, unknown>,
): Promise<string | undefined> {
	if (!a.entryId) return undefined;
	const existing = await knowledgeBranchService.getMyDraft(principal, a.entryId as string);
	return existing?.id;
}
