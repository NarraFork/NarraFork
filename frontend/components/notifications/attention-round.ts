import { isCanvasToolName } from "@shared/gen-ui-tool-policy";
import type { HumanAttentionItem } from "@shared/human-attention";
import type { HumanAttentionDecision } from "../narrator/question/GlobalQuestionInbox";

export const attentionFilters = [
	"all",
	"waiting",
	"questions",
	"review",
	"permission",
	"readOnly",
] as const;
export type AttentionFilter = (typeof attentionFilters)[number];
export type AttentionProject = { key: string; name: string; items: HumanAttentionItem[] };

/** Empty key is deliberately indistinguishable from a project the caller cannot see. */
export function projectKey(item: HumanAttentionItem) {
	return item.outline?.sessionHidden || !item.projectName ? "" : item.projectId || "";
}

export function taskCategory(item: HumanAttentionItem) {
	if (item.kind === "permission") return "permission";
	if (
		item.kind === "async_question" ||
		item.kind === "blocking_question" ||
		item.outline?.what === "questions"
	)
		return "questions";
	return "review";
}

/** Input is the deduplicated summary projection, never the detail or the activity feed. */
export function attentionProjects(
	items: HumanAttentionItem[],
	filter: AttentionFilter,
	search: string,
	otherLabel: string,
	scope: string | null = null,
): AttentionProject[] {
	const text = search.trim().toLowerCase();
	const projects = new Map<string, AttentionProject>();
	const matching = items.filter((item) => {
		if (scope !== null && projectKey(item) !== scope) return false;
		if (filter === "waiting") {
			if (!item.blocking || !item.canAct) return false;
		} else if (filter === "readOnly") {
			if (item.canAct) return false;
		} else if (filter !== "all" && (!item.canAct || filter !== taskCategory(item))) return false;
		if (!text) return true;
		return [
			projectKey(item) ? item.projectName : otherLabel,
			item.outline?.sessionHidden ? null : item.narratorTitle,
			item.summary,
			item.toolName,
		].some((value) => value?.toLowerCase().includes(text));
	});
	matching.sort(
		(a, b) =>
			Number(b.canAct) - Number(a.canAct) ||
			Number(b.blocking) - Number(a.blocking) ||
			a.createdAt.localeCompare(b.createdAt) ||
			a.id.localeCompare(b.id),
	);
	for (const item of matching) {
		const key = projectKey(item);
		const project = projects.get(key) ?? {
			key,
			name: (key && item.projectName) || otherLabel,
			items: [],
		};
		project.items.push(item);
		projects.set(key, project);
	}
	return [...projects.values()];
}

/** A change event can outrun the form POST. Keep only its receipt listener, never private text. */
export function formReceiptTarget(item: HumanAttentionItem): HumanAttentionItem | undefined {
	if (item.source !== "question" || !isCanvasToolName(item.toolName)) return;
	const { id, kind, source, requestId, toolName, toolCallId, toolUseId, narratorId } = item;
	return {
		id,
		kind,
		source,
		requestId,
		toolName,
		toolCallId,
		toolUseId,
		narratorId,
		...(item.assignmentVersion != null ? { assignmentVersion: item.assignmentVersion } : {}),
		canAct: false,
		blocking: false,
		summary: "",
		createdAt: "",
		narratorTitle: null,
		parentNarratorId: null,
		rootNarratorId: null,
	};
}

export type Outcome =
	| { state: "decided"; kind: HumanAttentionItem["kind"]; decision?: HumanAttentionDecision }
	| { state: "later" | "unavailable" | "answeredElsewhere" };

/** Freeze order, not authority. Never keep a copy of reviewed inputs or private project titles. */
export interface AttentionRound {
	project: string;
	ids: string[];
	cursor: number;
	outcomes: ReadonlyMap<string, Outcome>;
}

export function startRound(project: string, ids: string[], first?: string): AttentionRound {
	const start = first ? Math.max(0, ids.indexOf(first)) : 0;
	return {
		project,
		ids: [...ids.slice(start), ...ids.slice(0, start)],
		cursor: 0,
		outcomes: new Map(),
	};
}

/** A delayed receipt must match the current card. Only this user's success counts as decided. */
export function advanceRound(
	round: AttentionRound,
	id: string,
	outcome: Outcome,
	live: ReadonlyMap<string, HumanAttentionItem>,
): AttentionRound {
	if (round.ids[round.cursor] !== id || round.outcomes.get(id)?.state === "decided") return round;
	const outcomes = new Map(round.outcomes);
	outcomes.set(id, outcome);
	let cursor = round.cursor + 1;
	for (; cursor < round.ids.length; cursor++) {
		const next = round.ids[cursor];
		if (outcomes.has(next)) continue;
		const item = live.get(next);
		if (item && projectKey(item) === round.project) break;
		outcomes.set(next, { state: "unavailable" });
	}
	return { ...round, outcomes, cursor };
}
