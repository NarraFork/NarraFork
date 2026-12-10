/**
 * A new team's typed fields checked by the team route's own rules (`shared/project-team-draft.ts`)
 * before anything is sent. The new-session dialog makes the directory's project before calling
 * the team route, so a draft the route would refuse must stop here, not after that first write.
 *
 * Pure and free of React and Mantine, so it is unit-tested directly.
 */
import type { CreateTeamPayload } from "@frontend/lib/api/teams";
import { teamBaseBranchSchema, teamBriefSchema, teamNameSchema } from "@shared/project-team-draft";
import type { TeamBaseBranchesResponse } from "@shared/project-teams";

export interface TeamDraftInput {
	name: string;
	baseBranch: string;
	brief: string;
}

/** Which field is wrong; the dialog turns each into its own message. */
export interface TeamDraftErrors {
	name?: "required" | "invalid";
	baseBranch?: "invalid";
	brief?: "tooLong";
}

export type TeamDraftCheck =
	| { ok: true; payload: CreateTeamPayload }
	| { ok: false; errors: TeamDraftErrors };

/** The route body for a draft, or the fields the route would refuse. */
export function checkTeamDraft(draft: TeamDraftInput): TeamDraftCheck {
	const errors: TeamDraftErrors = {};
	const name = draft.name.trim();
	const baseBranch = draft.baseBranch.trim();
	if (!name) errors.name = "required";
	else if (!teamNameSchema.safeParse(name).success) errors.name = "invalid";
	// Empty uses the project's default branch, which the server checks itself.
	if (baseBranch && !teamBaseBranchSchema.safeParse(baseBranch).success)
		errors.baseBranch = "invalid";
	const brief = draft.brief.trim() ? draft.brief : "";
	if (brief && !teamBriefSchema.safeParse(brief).success) errors.brief = "tooLong";
	if (errors.name || errors.baseBranch || errors.brief) return { ok: false, errors };
	return {
		ok: true,
		payload: {
			name,
			...(baseBranch ? { baseBranch } : {}),
			...(brief ? { brief } : {}),
		},
	};
}

// ── P3a: the base branch picker ──────────────────────────────────────────────

/** The branch names a picker offers: what both the narrator and the project listings carry. */
export interface BaseBranchListing {
	/** The branch the checkout is on (null when detached or unborn). */
	branch: string | null;
	local: readonly { name: string }[];
	remote: readonly { name: string }[];
}

/**
 * Where a picker stands: `none` has nothing to list from (a text field, as before), `loading`
 * and `listed` show the picker, `unlisted` (git failed or was too slow) falls back to a text field.
 */
export type BaseBranchesState =
	| { status: "none" | "loading" | "unlisted"; listing: null }
	| { status: "listed"; listing: BaseBranchListing };

/** How long a picker waits for its listing before it falls back to a text field. */
export const BASE_BRANCHES_DEADLINE_MS = 20_000;

/** The project route's answer (`GET …/teams/branches`) as a picker state. */
export function projectBranchesState(query: {
	enabled: boolean;
	data: TeamBaseBranchesResponse | undefined;
	isError: boolean;
	expired?: boolean;
}): BaseBranchesState {
	if (!query.enabled) return { status: "none", listing: null };
	if (query.data?.available) return { status: "listed", listing: query.data };
	if (query.isError || query.data || query.expired) return { status: "unlisted", listing: null };
	return { status: "loading", listing: null };
}

/** A session's branch listing (its git workspace, then its branches) as a picker state. */
export function narratorBranchesState(query: {
	enabled: boolean;
	/** Git is not available here at all (the remote-access build). */
	unavailable?: boolean;
	workspaceFailed: boolean;
	workspacePending: boolean;
	/** The workspace is readable git (a target exists). */
	readable: boolean;
	/** The workspace is still being read (no target yet, but one may come). */
	workspaceFetching?: boolean;
	data: BaseBranchListing | undefined;
	isError: boolean;
	expired?: boolean;
}): BaseBranchesState {
	if (!query.enabled) return { status: "none", listing: null };
	if (query.data) return { status: "listed", listing: query.data };
	if (query.unavailable || query.workspaceFailed || query.isError || query.expired)
		return { status: "unlisted", listing: null };
	if (query.workspacePending || query.workspaceFetching || query.readable)
		return { status: "loading", listing: null };
	return { status: "unlisted", listing: null };
}

const validBranch = (name: string) => teamBaseBranchSchema.safeParse(name).success;

/**
 * The picker's options: local branches first (the checked-out one leading), then origin's,
 * each in the listing's order (most recently committed first). Other remotes are left out (no
 * team starts from them), and so is any name the team route would refuse.
 */
export function baseBranchChoices(listing: BaseBranchListing): {
	local: string[];
	remote: string[];
	current: string | null;
} {
	const current = listing.branch;
	// A local branch named `origin/…` would read as origin's: not offered.
	const local = [...new Set(listing.local.map((entry) => entry.name))].filter(
		(name) => validBranch(name) && !name.startsWith("origin/"),
	);
	if (current && local.includes(current))
		local.splice(0, local.length, current, ...local.filter((name) => name !== current));
	const remote = [...new Set(listing.remote.map((entry) => entry.name))].filter(
		(name) => name.startsWith("origin/") && name !== "origin/HEAD" && validBranch(name),
	);
	return { local, remote, current: current && local.includes(current) ? current : null };
}

interface FilterableOption {
	value: string;
	label: string;
}
interface FilterableGroup {
	items: FilterableOption[];
}
const isGroup = (entry: object): entry is FilterableGroup =>
	Array.isArray((entry as Partial<FilterableGroup>).items);

/**
 * The picker's filter: by name, case-insensitive; a value that is exactly one of the branches
 * (the prefilled default, or one just picked) shows them all, so opening the picker on a
 * prefilled base still offers the others. At most `limit` options in all (groups in order).
 */
export function filterBaseOptions<E extends FilterableOption | FilterableGroup>(
	options: E[],
	search: string,
	limit = Number.POSITIVE_INFINITY,
): E[] {
	const query = search.trim().toLowerCase();
	const flat = options.flatMap((entry): FilterableOption[] =>
		isGroup(entry) ? entry.items : [entry as FilterableOption],
	);
	const showAll = !query || flat.some((option) => option.value.toLowerCase() === query);
	const matches = (option: FilterableOption) =>
		showAll || option.label.toLowerCase().includes(query);
	let left = limit;
	const kept: E[] = [];
	for (const entry of options) {
		if (left <= 0) break;
		if (isGroup(entry)) {
			const items = entry.items.filter(matches).slice(0, left);
			if (items.length === 0) continue;
			left -= items.length;
			kept.push(items.length === entry.items.length ? entry : ({ ...entry, items } as E));
		} else if (matches(entry as FilterableOption)) {
			left--;
			kept.push(entry);
		}
	}
	return kept;
}

/** A new team's base before anyone types: the project's default branch, else `main`. */
export function newTeamDefaultBase(defaultBranch: string | null | undefined): string {
	const branch = defaultBranch?.trim();
	return branch && validBranch(branch) ? branch : "main";
}

/**
 * Whether a checkout's branch is a base a team would merge into: a valid name, and no branch of
 * work (a team work item's `team/…`, a session worktree's `nf/…`). The server also refuses a
 * worktree the narrator worktree service made under any name when the base is left empty.
 */
export function isBaseCandidate(branch: string | null | undefined): branch is string {
	return (
		!!branch && validBranch(branch) && !branch.startsWith("team/") && !branch.startsWith("nf/")
	);
}

/**
 * An upgraded session's base before anyone types: the branch its checkout is on; when that is no
 * base (detached, a branch of work, an invalid name), the project's default, else `main`
 * (undefined until the project is known). Empty when the branches could not be listed: the
 * server then picks the same way.
 */
export function upgradeDefaultBase(
	branches: BaseBranchesState,
	projectDefault: string | null | undefined,
): string | undefined {
	if (branches.status === "unlisted") return "";
	if (branches.status !== "listed") return undefined;
	const branch = branches.listing.branch;
	if (isBaseCandidate(branch)) return branch;
	return projectDefault === undefined ? undefined : newTeamDefaultBase(projectDefault);
}

/** The base field's value: what was typed, else the suggestion once it is known, else empty. */
export function draftBaseBranch(
	typed: string | null,
	suggested: string | null | undefined,
): string {
	return typed ?? suggested ?? "";
}
