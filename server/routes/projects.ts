import { existsSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ResolveProjectDirectoryResponse } from "@shared/project-directory";
import type { ProjectListSummaryResponse } from "@shared/project-overview";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import { activeDatabaseBackend, db } from "../db";
import { narrators, projects, remoteDevices } from "../db/schema";
import { trackStreamingRequestWork } from "../http-request-lifecycle";
import { AppError, GitAuthError, NotFoundError, ValidationError } from "../lib/errors";
import { resolveUserGitIdentityEnv } from "../lib/git-identity";
import { generateId } from "../lib/id";
import { logger } from "../lib/logger";
import { getHome } from "../lib/platform";
import { projectPrincipalOf, requireProjectAccess } from "../lib/project-access";
import {
	createProjectSchema,
	projectMembersSchema,
	projectSessionsQuerySchema,
	projectTransferOwnerSchema,
	projectVisibilitySchema,
	resolveProjectDirectorySchema,
	updateProjectSchema,
} from "../lib/validators";
import { executionPolicyEngine } from "../services/execution-policy/engine";
import { gitService } from "../services/git-service";
import { propagateOAuthProjectRemoval } from "../services/oauth-runtime-revocation";
import { canReadProject, canWriteProject, type ProjectAclRow } from "../services/project-acl";
import {
	assignProjectRootKey,
	resolveProjectForDirectory,
	scheduleProjectIndexRebuild,
} from "../services/project-index";
import {
	buildKnowledgeCanvas,
	listKnowledge,
	listKnowledgeLinks,
	readKnowledgePage,
	searchKnowledge,
} from "../services/project-knowledge";
import {
	countProjectMembers,
	getProjectAccess,
	removeProjectMember,
	setProjectMembers,
	setProjectVisibility,
	transferProjectOwner,
} from "../services/project-membership";
import {
	readProjectAttention,
	readProjectSessions,
	readProjectSummaries,
} from "../services/project-overview";
import { projectReadAdapter } from "../services/read";
import { collectAllPages, parseLimitQuery, singlePage } from "../services/read/read-collect";
import { isGitWorkTree } from "../services/teams/team-git";
import { invalidateExclusivePathProjects } from "../services/teams/team-path-lock-guard";
import { projectHasTeams } from "../services/teams/team-records";
import { removeTabFromAllUsers } from "../services/user-preferences-service";
import { withProjectRetirement } from "../services/worktree-lifecycle-guard";

export const projectRoutes = new Hono();

/**
 * Project mutations below still use the legacy SQLite-shaped domain and/or host-side git cleanup.
 * Refuse them before access checks, git, container, worktree, or SQLite-proxy activity in PG mode.
 */
export function requireSqliteProjectMutation(
	operation: string,
	backend: string = activeDatabaseBackend,
): void {
	if (backend === "postgres") {
		throw new AppError(
			`${operation} is not yet supported on the PostgreSQL backend`,
			503,
			"POSTGRES_UNSUPPORTED",
		);
	}
}

/**
 * A project directory set by hand changes which sessions belong where: claim the root
 * key (unless an older project holds it) and re-derive every session's links in the
 * background.
 */
async function indexNewProjectRoot(projectId: string): Promise<void> {
	await assignProjectRootKey(projectId);
	void scheduleProjectIndexRebuild();
}

function resolveProjectDirectory(path: string): string {
	const trimmed = path.trim();
	if (trimmed === "~") return getHome();
	return resolve(trimmed.startsWith("~/") ? resolve(getHome(), trimmed.slice(2)) : trimmed);
}

const validStatuses = ["active", "archived"] as const;

/**
 * The project list: a bare JSON array, most-recently-updated first.
 *
 * Three properties are contractual, and moving this onto the read adapter broke the first two
 * in ways no error revealed:
 *
 *  - ORDER is `updatedAt` descending. The dashboard reads the head of the list as "what I
 *    worked on last". Ascending order with a 100-row default handed a user with many projects
 *    their hundred OLDEST projects and nothing else.
 *  - A request with NO paging parameters returns everything the caller may read. Every client
 *    calls it that way, so a silent 100-row page is indistinguishable from "you have 100
 *    projects".
 *  - The underlying SQL stays bounded either way: `collectAllPages` walks bounded pages
 *    instead of issuing one unbounded query.
 *
 * `?limit`/`?cursor` serve a caller that does want one page. Continuation is reported in
 * `X-Next-Cursor`, with `X-Read-Truncated` for a client that reads no cursor — headers rather
 * than an envelope, because the array shape is what every existing caller consumes and
 * wrapping it would break all of them to serve a case none of them have.
 */
projectRoutes.get("/", async (c) => {
	const status = c.req.query("status");
	const principal = projectPrincipalOf(c);
	const statusFilter =
		status && validStatuses.includes(status as (typeof validStatuses)[number]) ? status : undefined;
	const limit = parseLimitQuery(c.req.query("limit"));
	const cursor = c.req.query("cursor");
	const adapter = projectReadAdapter();
	const result =
		limit === undefined && !cursor
			? await collectAllPages((page) => adapter.listProjects(principal, page, statusFilter))
			: singlePage(await adapter.listProjects(principal, { limit, cursor }, statusFilter));
	if (result.nextCursor) c.header("X-Next-Cursor", result.nextCursor);
	if (result.truncated) c.header("X-Read-Truncated", "1");
	return c.json(result.rows);
});

/**
 * Whether any project exists that the caller cannot see.
 *
 * An empty project list became ambiguous once it was ACL-filtered: "nothing exists
 * yet" and "projects exist but none are yours" look identical to the client, yet they
 * call for opposite advice — "create one" versus "ask to be added". A new member
 * otherwise gets told to create a project when they simply have not been invited.
 *
 * Deliberately a separate, bare-boolean endpoint rather than a field on the list
 * response or a header: the list returns an array, and the shared fetch helper
 * discards headers, so both alternatives would distort a widely used shape. Discloses
 * only existence — never a name, id or count — and is a bounded probe (`limit 1`, one
 * column), fetched by the client only when the visible list is empty.
 */
projectRoutes.get("/hidden-existence", async (c) => {
	const principal = projectPrincipalOf(c);
	// Admins see everything, so nothing can be hidden from them.
	if (principal.isAdmin) return c.json({ hasHidden: false });
	// Both halves go through the read adapter. Asking SQLite here while PostgreSQL serves
	// the list would compare two different datasets and answer "no projects exist" with
	// full confidence.
	const adapter = projectReadAdapter();
	const visible = await adapter.listProjects(principal, { limit: 1 });
	// Only meaningful when the caller sees nothing; a non-empty list needs no hint.
	if (visible.rows.length > 0) return c.json({ hasHidden: false });
	return c.json({ hasHidden: await adapter.anyProjectExists() });
});

/**
 * The project list's card numbers (R2): for the caller's first 200 readable projects (the list's
 * order), running sessions, teams, what waits for them and the last activity — one bounded read
 * per kind across all of them, never a request per card (`services/project-overview.ts`). SQLite
 * only, like the narrator and team surfaces it counts: 503 on PostgreSQL before anything else.
 */
projectRoutes.get("/summaries", async (c) => {
	requireSqliteProjectMutation("Project summaries");
	c.header("Cache-Control", "no-store");
	const summaries = await readProjectSummaries(projectPrincipalOf(c), c.req.raw.signal);
	return c.json({ summaries } satisfies ProjectListSummaryResponse);
});

/**
 * Which project a local directory belongs to, before any session exists there: the
 * new-session dialog's "start as a team" option needs a project id for the team route.
 *
 * Same rules and same gate as starting a session in that directory: any signed-in user may
 * start a local session anywhere, and the session would put the directory into a project
 * through the project index (`resolveProjectForDirectory`), creating the project of a git
 * repository that has none, owned by the caller. `create: false` only looks; `create: true`
 * makes that project. A non-git directory never gets one. A directory covered by a project
 * the caller cannot read is answered exactly like a non-git directory (`not_git`), so the
 * lookup cannot be used to find where private projects live. `gitWorkTree` says whether a
 * readable project's directory is a local git work tree (a project may be associated with any
 * existing folder, and a team needs git). Shape: `shared/project-directory.ts`.
 *
 * SQLite only, like the project index and the team routes it leads to: 503 on PostgreSQL
 * before anything else.
 */
projectRoutes.post("/resolve-directory", async (c) => {
	requireSqliteProjectMutation("Resolving a directory's project");
	const principal = projectPrincipalOf(c);
	if (!principal.userId) throw new AppError("Unauthorized", 401, "UNAUTHORIZED");
	let body: unknown;
	try {
		body = await c.req.json();
	} catch {
		throw new ValidationError("Request body must be JSON");
	}
	const parsed = resolveProjectDirectorySchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const reply = (response: ResolveProjectDirectoryResponse) => c.json(response);

	const directory = resolveProjectDirectory(parsed.data.cwd);
	const info = await stat(directory).catch(() => null);
	if (!info?.isDirectory()) return reply({ status: "not_directory" });

	const found = await resolveProjectForDirectory(directory, principal.userId, {
		create: parsed.data.create,
	});
	// One answer for "no git repository" and "a project you cannot see": nothing in the
	// response may tell the two apart.
	const notGit = () => reply({ status: "not_git" });
	if (found.kind === "none") return notGit();
	if (found.kind === "repository") return reply({ status: "repository", root: found.root });

	const row = await db.query.projects.findFirst({ where: eq(projects.id, found.projectId) });
	if (!row || !(await canReadProject(row as ProjectAclRow, principal))) return notGit();
	return reply({
		status: "project",
		project: {
			id: row.id,
			name: row.name,
			gitPath: row.gitPath ?? null,
			archived: row.status === "archived",
			canWrite: await canWriteProject(row as ProjectAclRow, principal),
			gitWorkTree: row.gitPath ? await isGitWorkTree(row.gitPath) : false,
		},
	});
});

projectRoutes.post("/", async (c) => {
	requireSqliteProjectMutation("Project creation");
	const parsed = createProjectSchema.safeParse(await c.req.json());
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const body = parsed.data;

	const now = new Date().toISOString();
	const projectId = generateId();
	// A project is context only; sessions are created explicitly inside it.
	const createdByUserId = c.get("user").sub;
	const gitPath = resolveProjectDirectory(body.gitPath);

	let remoteUrl: string | null = null;
	let defaultBranch = "main";
	const mode = body.repoMode;

	// For clone mode, use SSE to stream progress
	if (mode === "clone") {
		if (!body.cloneUrl) {
			throw new ValidationError('cloneUrl is required when repoMode is "clone"');
		}
		const cloneUrl = body.cloneUrl;
		const cloneBranch = body.cloneBranch;
		const credentials =
			body.cloneUsername && body.clonePassword
				? { username: body.cloneUsername, password: body.clonePassword }
				: undefined;

		const cloneAndCreate = async (stream: SSEStreamingApi) => {
			let sseId = 0;
			try {
				await gitService.cloneRepoStreaming(
					cloneUrl,
					gitPath,
					cloneBranch,
					(line) => {
						stream
							.writeSSE({
								id: String(sseId++),
								event: "progress",
								data: JSON.stringify({ message: line }),
							})
							.catch(() => {});
					},
					credentials,
				);

				const detectedBranch = await gitService.getCurrentBranch(gitPath);
				remoteUrl = cloneUrl;
				defaultBranch = detectedBranch ?? "main";

				const [project] = await db
					.insert(projects)
					.values({
						id: projectId,
						name: body.name,
						description: body.description,
						gitPath,
						remoteUrl,
						defaultBranch,
						// Ownership always comes from the session, never the body: a client must
						// not be able to create a project on someone else's behalf. The creator
						// becomes its first manager, so they can invite others without an admin.
						ownerUserId: createdByUserId,
						createdAt: now,
						updatedAt: now,
					})
					.returning();
				await indexNewProjectRoot(project.id);

				await stream.writeSSE({
					id: String(sseId++),
					event: "complete",
					data: JSON.stringify(project),
				});
			} catch (err) {
				if (err instanceof GitAuthError) {
					// Clean up partially-created clone directory
					try {
						if (existsSync(gitPath)) rmSync(gitPath, { recursive: true, force: true });
					} catch {}
					await stream
						.writeSSE({
							id: String(sseId++),
							event: "credential_required",
							data: JSON.stringify({ error: err.message }),
						})
						.catch(() => {});
				} else {
					const message = err instanceof Error ? err.message : String(err);
					await stream
						.writeSSE({
							id: String(sseId++),
							event: "error",
							data: JSON.stringify({ error: message }),
						})
						.catch(() => {});
				}
			}
		};
		return streamSSE(c, trackStreamingRequestWork(cloneAndCreate));
	}

	// Associating an existing directory is metadata-only. Git is consulted only for
	// explicit initialization/cloning or a later Git operation, not as an admission gate.
	if (mode === "init") {
		const gitIdentity = await resolveUserGitIdentityEnv(createdByUserId);
		await gitService.initRepo(gitPath, gitIdentity);
		const detectedBranch = await gitService.getCurrentBranch(gitPath);
		defaultBranch = detectedBranch ?? "main";
	}

	const [project] = await db
		.insert(projects)
		.values({
			id: projectId,
			name: body.name,
			description: body.description,
			gitPath,
			remoteUrl,
			defaultBranch,
			// See the sibling insert above: the session user owns what they create.
			ownerUserId: createdByUserId,
			createdAt: now,
			updatedAt: now,
		})
		.returning();
	await indexNewProjectRoot(project.id);

	return c.json(project, 201);
});

// ─── Access control (membership) ─────────────────────────────────────────────
//
// Registered before the `/:id` routes so these literal paths are not captured as
// project ids. Reading the panel needs project read; every mutation additionally
// requires owner/manage/admin, enforced in the service layer — a write member works
// in the project but does not decide who else may.

projectRoutes.get("/:id/access", async (c) => {
	const id = c.req.param("id");
	await requireProjectAccess(c, id, "read");
	return c.json(await getProjectAccess(id, projectPrincipalOf(c)));
});

// The header's 「N 位成员」: a count only, for anyone who can read the project (404 otherwise).
projectRoutes.get("/:id/members/count", async (c) => {
	const id = c.req.param("id");
	await requireProjectAccess(c, id, "read");
	return c.json(await countProjectMembers(id));
});

projectRoutes.patch("/:id/visibility", async (c) => {
	requireSqliteProjectMutation("Project visibility changes");
	const id = c.req.param("id");
	await requireProjectAccess(c, id, "read");
	const parsed = projectVisibilitySchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await setProjectVisibility(id, parsed.data.visibility, projectPrincipalOf(c)));
});

projectRoutes.post("/:id/members", async (c) => {
	requireSqliteProjectMutation("Project membership changes");
	const id = c.req.param("id");
	await requireProjectAccess(c, id, "read");
	const parsed = projectMembersSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const principal = projectPrincipalOf(c);
	const outcome = await setProjectMembers(id, parsed.data.userIds, parsed.data.role, principal);
	// The resulting state travels with the per-user outcome so the panel needs no second
	// round trip, and so a partially successful batch is visible rather than implied.
	return c.json({ ...outcome, access: await getProjectAccess(id, principal) });
});

projectRoutes.delete("/:id/members/:userId", async (c) => {
	requireSqliteProjectMutation("Project membership changes");
	const id = c.req.param("id");
	await requireProjectAccess(c, id, "read");
	await removeProjectMember(id, c.req.param("userId"), projectPrincipalOf(c));
	return c.json({ ok: true });
});

projectRoutes.post("/:id/transfer-owner", async (c) => {
	requireSqliteProjectMutation("Project ownership transfers");
	const id = c.req.param("id");
	await requireProjectAccess(c, id, "read");
	const parsed = projectTransferOwnerSchema.safeParse(await c.req.json().catch(() => ({})));
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	return c.json(await transferProjectOwner(id, parsed.data.userId, projectPrincipalOf(c)));
});

/**
 * The project page's 「等你处理」 (R2): pending calls across the project's sessions and teams that
 * the caller may decide, then the ready items of their teams; at most 50 calls and 20 items.
 * Members (project write) only: a reader gets 403, a stranger 404. SQLite only (503 on PG).
 */
projectRoutes.get("/:id/attention", async (c) => {
	requireSqliteProjectMutation("Project attention");
	c.header("Cache-Control", "no-store");
	return c.json(
		await readProjectAttention(c.req.param("id"), projectPrincipalOf(c), c.req.raw.signal),
	);
});

/**
 * The project page's session list (R2): `view=active|all|mine`, keyset-paged, no coordinators or
 * subagents, only sessions the caller can read. Readers may list it; others get 404.
 */
projectRoutes.get("/:id/sessions", async (c) => {
	requireSqliteProjectMutation("Project sessions");
	const parsed = projectSessionsQuerySchema.safeParse({
		view: c.req.query("view") ?? undefined,
		cursor: c.req.query("cursor") ?? undefined,
		limit: c.req.query("limit") ?? undefined,
	});
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	c.header("Cache-Control", "no-store");
	return c.json(
		await readProjectSessions(
			c.req.param("id"),
			projectPrincipalOf(c),
			parsed.data,
			c.req.raw.signal,
		),
	);
});

/**
 * The project's `knowledge/` files, read-only: the list, the links between them, search, one page
 * with its backlinks, and a canvas built for display. Members only, like starting a session in the project's directory
 * (`services/project-knowledge.ts`). SQLite only (503 on PG).
 */
projectRoutes.get("/:id/knowledge", async (c) => {
	requireSqliteProjectMutation("Project knowledge");
	c.header("Cache-Control", "no-store");
	return c.json(await listKnowledge(c.req.param("id"), projectPrincipalOf(c), c.req.raw.signal));
});

projectRoutes.get("/:id/knowledge/links", async (c) => {
	requireSqliteProjectMutation("Project knowledge");
	c.header("Cache-Control", "no-store");
	return c.json(
		await listKnowledgeLinks(c.req.param("id"), projectPrincipalOf(c), c.req.raw.signal),
	);
});

projectRoutes.get("/:id/knowledge/search", async (c) => {
	requireSqliteProjectMutation("Project knowledge");
	const query = (c.req.query("q") ?? "").slice(0, 200);
	c.header("Cache-Control", "no-store");
	return c.json(
		await searchKnowledge(c.req.param("id"), projectPrincipalOf(c), query, c.req.raw.signal),
	);
});

projectRoutes.get("/:id/knowledge/page", async (c) => {
	requireSqliteProjectMutation("Project knowledge");
	const path = c.req.query("path") ?? "";
	c.header("Cache-Control", "no-store");
	return c.json(
		await readKnowledgePage(c.req.param("id"), projectPrincipalOf(c), path, c.req.raw.signal),
	);
});

projectRoutes.get("/:id/knowledge/canvas", async (c) => {
	requireSqliteProjectMutation("Project knowledge");
	const path = c.req.query("path") ?? "";
	c.header("Cache-Control", "no-store");
	return c.json(
		await buildKnowledgeCanvas(c.req.param("id"), projectPrincipalOf(c), path, c.req.raw.signal),
	);
});

projectRoutes.get("/:id", async (c) => {
	const id = c.req.param("id");
	// Denial and absence are both NotFoundError, so this cannot be used to discover
	// which project ids exist.
	const principal = projectPrincipalOf(c);
	const project = await projectReadAdapter().getProject(id, principal);
	if (!project) throw new NotFoundError("Project", id);
	return c.json({
		...project,
		canWrite: await canWriteProject(project as ProjectAclRow, principal),
	});
});

/** The `teams.exclusivePaths` of a settings value, or undefined. */
function storedExclusivePaths(settings: unknown): unknown {
	let value = settings;
	if (typeof value === "string") {
		try {
			value = JSON.parse(value);
		} catch {
			return undefined;
		}
	}
	const teams = (value as { teams?: unknown } | null)?.teams;
	return teams && typeof teams === "object"
		? (teams as { exclusivePaths?: unknown }).exclusivePaths
		: undefined;
}

/**
 * When a PATCH body sends `chapterSettings.teams.exclusivePaths` exactly as stored, take it out
 * before validation (one primary-key read) and report so: the stored list is then kept as it is
 * (`keepExclusivePaths`), whatever limits it predates.
 */
function dropUnchangedExclusivePaths(projectId: string, body: unknown): boolean {
	const teams = (body as { chapterSettings?: { teams?: unknown } } | null)?.chapterSettings?.teams;
	if (!teams || typeof teams !== "object" || Array.isArray(teams)) return false;
	const incoming = (teams as { exclusivePaths?: unknown }).exclusivePaths;
	if (!Array.isArray(incoming)) return false;
	const row = db
		.select({ settings: projects.chapterSettings })
		.from(projects)
		.where(eq(projects.id, projectId))
		.get();
	const stored = storedExclusivePaths(row?.settings);
	if (!Array.isArray(stored) || JSON.stringify(stored) !== JSON.stringify(incoming)) return false;
	delete (teams as { exclusivePaths?: unknown }).exclusivePaths;
	return true;
}

/**
 * Removed keys of `chapterSettings.teams`: `github` was the GitHub repository a manager confirmed
 * for the server's own pull requests, which are gone (agents open them with gh); `workStart` was
 * the teams' default work start (P3b: work starts from the base's current commit, and the
 * coordinator fetches origin itself). An old client may still send them back; they are accepted
 * and dropped, and no stored copy is kept.
 */
function withoutRemovedTeamsKeys(settings: Record<string, unknown>): Record<string, unknown> {
	const teams = settings.teams;
	if (!teams || typeof teams !== "object" || !("github" in teams || "workStart" in teams))
		return settings;
	const { github: _github, workStart: _workStart, ...rest } = teams as Record<string, unknown>;
	return { ...settings, teams: rest };
}

/** Put the stored exclusive paths back into merged settings whose `teams` replaced them. */
function keepExclusivePaths(
	current: Record<string, unknown>,
	merged: Record<string, unknown>,
	keep: boolean,
): Record<string, unknown> {
	const stored = storedExclusivePaths(current);
	const teams = merged.teams;
	if (!keep || stored === undefined || !teams || typeof teams !== "object") return merged;
	return { ...merged, teams: { ...(teams as Record<string, unknown>), exclusivePaths: stored } };
}

projectRoutes.patch("/:id", async (c) => {
	requireSqliteProjectMutation("Project updates");
	const id = c.req.param("id");
	// Project settings (git path, routines, commands) shape how everyone
	// in the project works, so editing them is a management action rather than a
	// write one.
	await requireProjectAccess(c, id, "manage");
	const body = await c.req.json();
	// Q4: a client sending back the stored exclusive paths unchanged (an old client's Work Start
	// picker sends the whole `teams`) is not held to the list's newer limits: those apply to a
	// changed list.
	const keepStoredExclusivePaths = dropUnchangedExclusivePaths(id, body);
	const parsed = updateProjectSchema.safeParse(body);
	if (!parsed.success) throw new ValidationError(parsed.error.message);
	const { chapterSettings: incomingSettings, ...rest } = parsed.data;

	const now = new Date().toISOString();

	const gitPath = rest.gitPath !== undefined ? resolveProjectDirectory(rest.gitPath) : undefined;
	// Merge chapterSettings with existing values instead of overwriting. The settings are
	// read in the same transaction as the update, so a concurrent PATCH is never lost.
	const { updated, mergedSettings } = db.transaction((tx) => {
		const existingProject = tx
			.select({ chapterSettings: projects.chapterSettings })
			.from(projects)
			.where(eq(projects.id, id))
			.get();
		if (!existingProject) throw new NotFoundError("Project", id);
		let merged: Record<string, unknown> | undefined;
		if (incomingSettings) {
			let current: Record<string, unknown> = {};
			try {
				current =
					typeof existingProject.chapterSettings === "string"
						? JSON.parse(existingProject.chapterSettings)
						: ((existingProject.chapterSettings as Record<string, unknown> | null) ?? {});
			} catch {
				// corrupted JSON — start fresh
			}
			merged = withoutRemovedTeamsKeys({ ...current, ...incomingSettings });
			merged = keepExclusivePaths(current, merged, keepStoredExclusivePaths);
		}
		const row = tx
			.update(projects)
			.set({
				...rest,
				...(gitPath !== undefined ? { gitPath } : {}),
				...(merged !== undefined ? { chapterSettings: merged } : {}),
				updatedAt: now,
			})
			.where(eq(projects.id, id))
			.returning()
			.get();
		return { updated: row, mergedSettings: merged };
	});
	if (!updated) throw new NotFoundError("Project", id);
	if (mergedSettings !== undefined || rest.gitPath !== undefined) {
		executionPolicyEngine.invalidateProject(id);
		// Q4: the permission engine's list of projects with exclusive paths and their roots.
		invalidateExclusivePathProjects();
	}
	if (rest.gitPath !== undefined) {
		await indexNewProjectRoot(id);
		// Q4: only a project that owns its root (`root_key`) locks the shared checkout's paths.
		invalidateExclusivePathProjects();
	}

	return c.json(updated);
});

projectRoutes.delete("/:id", async (c) => {
	requireSqliteProjectMutation("Project deletion");
	const id = c.req.param("id");
	// Deletion detaches every session and device from the project, so it sits in the
	// management tier rather than write.
	const project = await requireProjectAccess(c, id, "manage");

	return withProjectRetirement(
		id,
		async () => {
			// Teams record the worktrees and branches they made; deleting the project would orphan
			// them. Checked before anything is propagated, and again in the transaction below:
			// retirement does not hold off team creation, so one may appear in between.
			const hasTeams = () =>
				new AppError(
					"This project has teams. Delete their coordinator sessions before deleting the project.",
					409,
					"PROJECT_HAS_TEAMS",
				);
			if (projectHasTeams(id)) throw hasTeams();
			await propagateOAuthProjectRemoval(id);

			const deviceRevokedAt = new Date().toISOString();
			// One synchronous transaction: a team created after the check above makes this a clean
			// 409 with nothing detached or revoked, instead of a RESTRICT failure halfway through.
			db.transaction((tx) => {
				if (projectHasTeams(id, tx)) throw hasTeams();
				tx.update(narrators)
					.set({ contextProjectId: null, updatedAt: deviceRevokedAt })
					.where(eq(narrators.contextProjectId, id))
					.run();
				tx.update(remoteDevices)
					.set({
						projectId: null,
						status: "offline",
						revokedAt: deviceRevokedAt,
						updatedAt: deviceRevokedAt,
					})
					.where(eq(remoteDevices.projectId, id))
					.run();
				tx.delete(projects).where(eq(projects.id, id)).run();
			});
			removeTabFromAllUsers("project", id).catch((err) => {
				logger.warn("Failed to remove project tab from users", {
					projectId: id,
					error: String(err),
				});
			});
			logger.info("Project deleted", { projectId: id, name: project.name });
			return c.json({ ok: true });
		},
		c.req.raw.signal,
	);
});
