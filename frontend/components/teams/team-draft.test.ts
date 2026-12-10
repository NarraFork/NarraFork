/**
 * A new team's draft is checked by the team route's own rules (`shared/project-team-draft.ts`)
 * before anything is sent, so "start as a team" never makes a project for a draft the team route
 * would then refuse.
 *
 * Run: bun test --isolate frontend/components/teams/team-draft.test.ts
 */
import { describe, expect, test } from "bun:test";
import { TEAM_BRIEF_MAX_BYTES, TEAM_NAME_MAX_LENGTH } from "@shared/project-teams";
import { createProjectTeamSchema } from "../../../server/lib/validators/project-teams";
import {
	baseBranchChoices,
	checkTeamDraft,
	draftBaseBranch,
	filterBaseOptions,
	narratorBranchesState,
	newTeamDefaultBase,
	projectBranchesState,
	upgradeDefaultBase,
} from "./team-draft";

const draft = (overrides: Partial<{ name: string; baseBranch: string; brief: string }> = {}) => ({
	name: "Release crew",
	baseBranch: "",
	brief: "",
	...overrides,
});

describe("a draft the route takes", () => {
	test("trimmed name, optional branch and brief", () => {
		expect(checkTeamDraft(draft({ name: "  Crew  " }))).toEqual({
			ok: true,
			payload: { name: "Crew" },
		});
		expect(
			checkTeamDraft(draft({ baseBranch: " release/2.0 ", brief: "Keep main green." })),
		).toEqual({
			ok: true,
			payload: { name: "Release crew", baseBranch: "release/2.0", brief: "Keep main green." },
		});
	});
});

describe("a draft the route would refuse is stopped here", () => {
	test.each([
		"release target",
		"../main",
		"-main",
		"/main",
		"main/",
		"main.",
		"main.lock",
		"a//b",
		"feature~1",
		"x".repeat(201),
	])("base branch %p", (baseBranch) => {
		const result = checkTeamDraft(draft({ baseBranch }));
		expect(result).toEqual({ ok: false, errors: { baseBranch: "invalid" } });
		// The same verdict as the route's schema: no duplicated rule can drift.
		expect(
			createProjectTeamSchema.safeParse({ name: "Release crew", baseBranch: baseBranch.trim() })
				.success,
		).toBe(false);
	});

	test("an empty name", () => {
		expect(checkTeamDraft(draft({ name: "   " }))).toEqual({
			ok: false,
			errors: { name: "required" },
		});
	});

	test("a name past the limit", () => {
		expect(checkTeamDraft(draft({ name: "x".repeat(TEAM_NAME_MAX_LENGTH + 1) }))).toEqual({
			ok: false,
			errors: { name: "invalid" },
		});
	});

	test("a brief past 4 KB of UTF-8", () => {
		const brief = "规".repeat(Math.ceil(TEAM_BRIEF_MAX_BYTES / 3) + 1);
		expect(checkTeamDraft(draft({ brief }))).toEqual({ ok: false, errors: { brief: "tooLong" } });
	});

	test("every field at once", () => {
		expect(checkTeamDraft({ name: "", baseBranch: "a b", brief: "" })).toEqual({
			ok: false,
			errors: { name: "required", baseBranch: "invalid" },
		});
	});
});

describe("P3a: the base picker", () => {
	const listing = {
		branch: "feature/x",
		local: [{ name: "main" }, { name: "feature/x" }, { name: "release" }],
		remote: [
			{ name: "upstream/main" },
			{ name: "origin/HEAD" },
			{ name: "origin/main" },
			{ name: "origin/release" },
		],
	};
	const listed = (branch: string | null) => ({
		status: "listed" as const,
		listing: { ...listing, branch },
	});

	test("defaults: a new team takes the project's default branch, else main; an upgrade its checkout's", () => {
		expect(newTeamDefaultBase("trunk")).toBe("trunk");
		expect(newTeamDefaultBase(null)).toBe("main");
		expect(newTeamDefaultBase(" ")).toBe("main");
		// A default the team route would refuse is no suggestion.
		expect(newTeamDefaultBase("bad name")).toBe("main");
		expect(upgradeDefaultBase(listed("feature/x"), undefined)).toBe("feature/x");
		// Detached, a branch of work or an invalid name: the project's default, else main, once
		// the project is known.
		for (const branch of [null, "team/api-1234abcd", "nf/session-ab12", "-x", "a..b"]) {
			expect(upgradeDefaultBase(listed(branch), undefined)).toBeUndefined();
			expect(upgradeDefaultBase(listed(branch), "trunk")).toBe("trunk");
			expect(upgradeDefaultBase(listed(branch), null)).toBe("main");
		}
		// Still listing: nothing yet; could not list: empty, the server picks the same way.
		expect(upgradeDefaultBase({ status: "loading", listing: null }, "trunk")).toBeUndefined();
		expect(upgradeDefaultBase({ status: "unlisted", listing: null }, "trunk")).toBe("");
		// What was typed wins; until then the suggestion, once it is known.
		expect(draftBaseBranch(null, undefined)).toBe("");
		expect(draftBaseBranch(null, "trunk")).toBe("trunk");
		expect(draftBaseBranch("", "trunk")).toBe("");
		expect(draftBaseBranch("dev", "trunk")).toBe("dev");
	});

	test("local branches first with the checked-out one leading, then origin's only", () => {
		expect(baseBranchChoices(listing)).toEqual({
			local: ["feature/x", "main", "release"],
			remote: ["origin/main", "origin/release"],
			current: "feature/x",
		});
		expect(baseBranchChoices({ ...listing, branch: null }).current).toBeNull();
		// A local branch named origin/… would read as origin's: not offered.
		expect(
			baseBranchChoices({ ...listing, local: [{ name: "main" }, { name: "origin/release" }] })
				.local,
		).toEqual(["main"]);
		// Names the team route would refuse are not offered.
		expect(
			baseBranchChoices({ ...listing, local: [{ name: "ok" }, { name: "-bad" }, { name: "x..y" }] })
				.local,
		).toEqual(["ok"]);
	});

	test("filtered by name; a value that is exactly a branch shows them all", () => {
		const options = [
			{
				group: "Local",
				items: [
					{ value: "main", label: "main" },
					{ value: "dev", label: "dev" },
				],
			},
			{ group: "Remote", items: [{ value: "origin/main", label: "origin/main" }] },
		];
		expect(filterBaseOptions(options, "")).toEqual(options);
		expect(filterBaseOptions(options, "dev")).toEqual(options);
		expect(filterBaseOptions(options, "MAI")).toEqual([
			{ group: "Local", items: [{ value: "main", label: "main" }] },
			{ group: "Remote", items: [{ value: "origin/main", label: "origin/main" }] },
		]);
		expect(filterBaseOptions(options, "origin/")).toEqual([options[1]]);
		expect(filterBaseOptions(options, "nothing")).toEqual([]);
		// The limit counts options across groups, in order.
		expect(filterBaseOptions(options, "", 2)).toEqual([options[0]]);
		expect(filterBaseOptions(options, "", 1)).toEqual([
			{ group: "Local", items: [{ value: "main", label: "main" }] },
		]);
		const many = [
			{
				group: "Local",
				items: Array.from({ length: 250 }, (_, i) => ({ value: `b${i}`, label: `b${i}` })),
			},
			{ group: "Remote", items: [{ value: "origin/b1", label: "origin/b1" }] },
		];
		const capped = filterBaseOptions(many, "b", 200);
		expect(capped.flatMap((group) => group.items)).toHaveLength(200);
	});

	test("the project listing: loading, listed, and a text field when git failed, was slow or errored", () => {
		const listed = {
			defaultBranch: "trunk",
			available: true as const,
			branch: "trunk",
			local: [{ name: "trunk", committedAt: null }],
			remote: [],
			truncated: false,
		};
		expect(projectBranchesState({ enabled: false, data: undefined, isError: false }).status).toBe(
			"none",
		);
		expect(projectBranchesState({ enabled: true, data: undefined, isError: false }).status).toBe(
			"loading",
		);
		expect(projectBranchesState({ enabled: true, data: listed, isError: false })).toEqual({
			status: "listed",
			listing: listed,
		});
		for (const reason of ["failed", "timeout", "not_git"] as const)
			expect(
				projectBranchesState({
					enabled: true,
					data: { defaultBranch: "trunk", available: false, reason },
					isError: false,
				}).status,
			).toBe("unlisted");
		// A 503 on PostgreSQL, a network error, or no answer before the deadline.
		expect(projectBranchesState({ enabled: true, data: undefined, isError: true }).status).toBe(
			"unlisted",
		);
		expect(
			projectBranchesState({ enabled: true, data: undefined, isError: false, expired: true })
				.status,
		).toBe("unlisted");
	});

	test("a session's listing: its workspace first, then its branches; anything unreadable falls back", () => {
		const base = {
			enabled: true,
			workspaceFailed: false,
			workspacePending: false,
			readable: true,
			data: undefined,
			isError: false,
		};
		expect(narratorBranchesState({ ...base, enabled: false }).status).toBe("none");
		expect(narratorBranchesState({ ...base, readable: false, workspacePending: true }).status).toBe(
			"loading",
		);
		expect(narratorBranchesState(base).status).toBe("loading");
		expect(narratorBranchesState({ ...base, data: listing })).toEqual({
			status: "listed",
			listing,
		});
		for (const patch of [
			{ unavailable: true },
			{ workspaceFailed: true },
			{ isError: true },
			{ expired: true },
			// Settled, but not a readable git workspace (not git, another device).
			{ readable: false },
		])
			expect(narratorBranchesState({ ...base, ...patch }).status).toBe("unlisted");
	});
});
