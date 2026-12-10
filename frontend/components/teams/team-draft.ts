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

/**
 * The picker's options: local branches first (the checked-out one leading), then remote ones,
 * `origin/*` before other remotes, each in the listing's order (most recently committed first).
 */
export function baseBranchChoices(listing: BaseBranchListing): {
	local: string[];
	remote: string[];
	current: string | null;
} {
	const current = listing.branch;
	const local = [...new Set(listing.local.map((entry) => entry.name))];
	if (current && local.includes(current))
		local.splice(0, local.length, current, ...local.filter((name) => name !== current));
	const remote = [...new Set(listing.remote.map((entry) => entry.name))].filter(
		(name) => !local.includes(name),
	);
	const origin = remote.filter((name) => name.startsWith("origin/"));
	return {
		local,
		remote: [...origin, ...remote.filter((name) => !name.startsWith("origin/"))],
		current: current && local.includes(current) ? current : null,
	};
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
 * prefilled base still offers the others.
 */
export function filterBaseOptions<E extends FilterableOption | FilterableGroup>(
	options: E[],
	search: string,
): E[] {
	const query = search.trim().toLowerCase();
	const flat = options.flatMap((entry): FilterableOption[] =>
		isGroup(entry) ? entry.items : [entry as FilterableOption],
	);
	if (!query || flat.some((option) => option.value.toLowerCase() === query)) return options;
	const matches = (option: FilterableOption) => option.label.toLowerCase().includes(query);
	return options
		.map((entry) =>
			isGroup(entry) ? ({ ...entry, items: entry.items.filter(matches) } as E) : entry,
		)
		.filter((entry) =>
			isGroup(entry) ? entry.items.length > 0 : matches(entry as FilterableOption),
		);
}

/** A new team's base before anyone types: the project's default branch, else `main`. */
export function newTeamDefaultBase(defaultBranch: string | null | undefined): string {
	return defaultBranch?.trim() || "main";
}

/**
 * An upgraded session's base before anyone types: the branch its checkout is on; empty when it is
 * detached or unknown (the server then uses the same checkout branch or the project's default).
 */
export function upgradeDefaultBase(listing: BaseBranchListing | null | undefined): string {
	return listing?.branch ?? "";
}

/** The base field's value: what was typed, else the suggestion once it is known, else empty. */
export function draftBaseBranch(
	typed: string | null,
	suggested: string | null | undefined,
): string {
	return typed ?? suggested ?? "";
}
