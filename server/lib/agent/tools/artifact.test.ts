import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@server/db";
import { artifacts, narrators, projects, users } from "@server/db/schema";
import { isRuntimeToolAllowed, resolveRuntimePolicy } from "@server/services/agent-runtime/policy";
import { createArtifactHandoff } from "@server/services/artifacts";
import { resolvePermissionDecision } from "@server/services/narrator-permission";
import {
	artifactHref,
	isArtifactReadAction,
	isPrivateCardToolName,
	parseArtifactHref,
} from "@shared/artifact-tool";
import { eq } from "drizzle-orm";
import { setUploadsDirForTests } from "../../uploads";
import { LocalBackend } from "../execution/local-backend";
import type { AgentConfig, ToolContext } from "../types";
import { PLAN_MODE_ALLOWED_TOOLS } from "../types";
import { artifactTool } from "./artifact";
import { OPTIONAL_TOOLS } from "./index";

const now = new Date().toISOString();
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
	"base64",
);
let cwd = "";
let uploads = "";
beforeAll(async () => {
	expect(process.env.NARRAFORK_TEST).toBe("1");
	cwd = await realpath(await mkdtemp(join(tmpdir(), "nf-artifact-tool-")));
	uploads = await realpath(await mkdtemp(join(tmpdir(), "nf-artifact-uploads-")));
	setUploadsDirForTests(uploads);
	for (const id of ["tool-owner", "tool-other"])
		db.insert(users).values({ id, username: id, passwordHash: "test", createdAt: now }).run();
	for (const id of ["tool-project", "tool-project-2"])
		db.insert(projects)
			.values({ id, name: id, ownerUserId: "tool-owner", createdAt: now, updatedAt: now })
			.run();
	const session = (id: string, ownerUserId: string, contextProjectId: string | null) =>
		db
			.insert(narrators)
			.values({ id, ownerUserId, contextProjectId, cwd, createdAt: now, updatedAt: now })
			.run();
	session("tool-main", "tool-owner", "tool-project");
	session("tool-sibling", "tool-owner", "tool-project");
	session("tool-elsewhere", "tool-owner", "tool-project-2");
	session("tool-foreign", "tool-other", "tool-project");
});
afterAll(async () => {
	setUploadsDirForTests(null);
	await rm(cwd, { recursive: true, force: true });
	await rm(uploads, { recursive: true, force: true });
});

function context(narratorId = "tool-main", userId = "tool-owner"): ToolContext {
	const backend = new LocalBackend();
	return {
		narratorId,
		userId,
		cwd,
		locale: "en",
		signal: new AbortController().signal,
		currentToolUseId: "use",
		toolCallBinding: { toolCallId: "call", attempt: 1 },
		requestPermission: async () => ({ behavior: "allow" }),
		resolveBackend: () => backend,
		workspaceContext: {
			revision: 1,
			deviceId: "local",
			cwd,
			pathFlavor: "posix",
			contextKey: "workspace",
			capabilities: { switchDirectory: true },
		},
		executionTarget: {
			deviceId: "local",
			backendKind: "local",
			cwd,
			pathFlavor: "posix",
			canonicalPath: cwd,
			lexicalPath: cwd,
			runtimeGeneration: backend.runtimeGeneration,
			selectionSource: "session_default",
		},
	};
}
const run = (args: Record<string, unknown>, ctx = context()) => artifactTool.execute(args, ctx);
const idOf = (output: unknown) => /^ID: ([\w-]+)$/m.exec(String(output))?.[1] ?? "";
const row = (id: string) => db.select().from(artifacts).where(eq(artifacts.id, id)).limit(1).get();
async function save(name: string, ctx = context(), extra: Record<string, unknown> = {}) {
	await writeFile(join(cwd, name), name.endsWith(".png") ? png : `contents of ${name}`);
	const result = await run({ action: "save", path: name, ...extra }, ctx);
	expect(result.isError, String(result.output)).toBeFalsy();
	return { id: idOf(result.output), output: String(result.output) };
}

describe("Artifact arguments", () => {
	test("each action takes only its own fields", () => {
		const ok = (args: unknown) => artifactTool.parameters.safeParse(args).success;
		const grant = { artifactId: "one", handoffId: "grant" };
		for (const args of [
			{ action: "save", path: "a.pdf", title: "A", description: "B", usage: "long_term" },
			{ action: "save", path: "a.pdf", ...grant },
			{ action: "update", artifactId: "one", usage: "temporary" },
			{ action: "read", ...grant, path: "App.tsx", offset: 0 },
			{ action: "list" },
			{ action: "list", query: "poster", format: "image", limit: 5 },
		])
			expect(ok(args)).toBe(true);
		for (const args of [
			{ action: "save" },
			{ action: "save", path: "a.pdf", artifactId: "one" },
			{ action: "save", path: "a.pdf", query: "x" },
			{ action: "update", artifactId: "one" },
			{ action: "update", title: "A" },
			{ action: "read", artifactId: "one" },
			{ action: "read", ...grant, title: "A" },
			{ action: "list", path: "a.pdf" },
			{ action: "delete", artifactId: "one" },
			{ action: "list", unknown: true },
		])
			expect(ok(args)).toBe(false);
	});

	test("links carry one exact id and nothing else", () => {
		expect(parseArtifactHref(artifactHref("a_b-1"))).toBe("a_b-1");
		for (const href of [
			"nf-artifact://open?id=",
			"nf-artifact://open?id=a&token=b",
			"nf-artifact://open?id=a#b",
			"nf-artifact://other?id=a",
			"nf-artifact://open?id=../x",
			undefined,
		])
			expect(parseArtifactHref(href)).toBeNull();
		expect(() => artifactHref("a b")).toThrow();
	});
});

describe("Artifact admission", () => {
	test("is an optional tool that read-only and planning sessions can see", () => {
		expect(OPTIONAL_TOOLS.has("Artifact")).toBe(true);
		expect(OPTIONAL_TOOLS.get("Artifact")).toBe(artifactTool);
		expect(PLAN_MODE_ALLOWED_TOOLS.has("Artifact")).toBe(true);
		expect(isRuntimeToolAllowed(resolveRuntimePolicy([]), "Artifact")).toBe(true);
		expect(isPrivateCardToolName("Artifact")).toBe(true);
	});

	test("list and read pass every mode; save and update never pass a read-only one", () => {
		const decide = (input: Record<string, unknown>, extra: Record<string, unknown>) =>
			resolvePermissionDecision({ toolName: "Artifact", input, cwd, ...extra } as never);
		const readOnly = [
			{ permMode: "readOnly" },
			{ permMode: "bypassPermissions", planMode: true, relaxedPlan: true },
			{ permMode: "bypassPermissions", reviewReadOnlyBash: true },
		];
		for (const input of [
			{ action: "list" },
			{ action: "read", artifactId: "one", handoffId: "grant", path: "../App.tsx" },
		]) {
			expect(isArtifactReadAction(input)).toBe(true);
			for (const mode of [...readOnly, { permMode: "default" }, { permMode: "acceptEdits" }])
				expect(decide(input, mode)).toBe("allow");
		}
		for (const input of [
			{ action: "save", path: join(cwd, "a.pdf") },
			{ action: "update", artifactId: "one", title: "A" },
			{ action: "future" },
			{},
		]) {
			expect(isArtifactReadAction(input)).toBe(false);
			for (const mode of readOnly) expect(decide(input, mode)).toBe("deny");
			expect(decide(input, { permMode: "default" })).toBe("ask");
			expect(decide(input, { permMode: "acceptEdits" })).toBe("allow");
		}
		expect(decide({ action: "save", path: "/elsewhere/a.pdf" }, { permMode: "acceptEdits" })).toBe(
			"ask",
		);
	});

	test("a generated image is routed to the host even when the workspace is on a device", () => {
		const routing = artifactTool.executionRouting;
		if (routing?.kind !== "single") throw new Error("expected single routing");
		const config = {
			cwd,
			workspaceContext: { ...context().workspaceContext, deviceId: "remote", cwd: "/work" },
		} as unknown as AgentConfig;
		expect(routing.resolve({ action: "save", path: "a.pdf" }, config)).toMatchObject({
			deviceId: "remote",
			operation: "write",
			path: "a.pdf",
		});
		expect(
			routing.resolve({ action: "save", path: join(uploads, "tool-main/r_1.png") }, config),
		).toMatchObject({ deviceId: "local", operation: "write" });
		expect(routing.resolve({ action: "list" }, config)).toMatchObject({
			operation: "read",
			path: "/work",
		});
	});
});

describe("Artifact actions", () => {
	test("any kind of file can be saved without a canvas, and saving again updates it", async () => {
		const kinds = {
			"poster.png": "image",
			"clip.mp4": "video",
			"voice.mp3": "audio",
			"report.pdf": "document",
			"notes.md": "document",
			"table.csv": "spreadsheet",
			"bundle.zip": "archive",
			"model.bin": "other",
		};
		for (const [name, format] of Object.entries(kinds)) {
			const { id, output } = await save(name);
			expect(row(id)).toMatchObject({ format, title: name, usage: "temporary" });
			expect(output).toContain(`[${name}](${artifactHref(id)})`);
		}
		const first = await save("again.pdf", context(), { title: "Plan [v1](x)", usage: "long_term" });
		const second = await save("again.pdf");
		expect(second.id).toBe(first.id);
		expect(row(first.id)).toMatchObject({ title: "Plan [v1](x)", usage: "long_term" });
		// A title can never close the link early and point it somewhere else.
		expect(second.output).toContain(`[Plan v1 (x)](${artifactHref(first.id)})`);
	});

	test("only files of the workspace are deliverables", async () => {
		await writeFile(join(cwd, ".env"), "secret");
		for (const path of ["../outside.pdf", ".env", ".narrafork/gen_ui/demo/App.tsx", "/etc/hosts"]) {
			const result = await run({ action: "save", path });
			expect(result.isError).toBe(true);
			expect(result.output).not.toContain("secret");
		}
	});

	test("images from ImageGen can be saved by their own session only", async () => {
		for (const owner of ["tool-main", "tool-foreign"]) {
			await mkdir(join(uploads, owner), { recursive: true });
			await writeFile(join(uploads, owner, "resp-1_1.png"), png);
		}
		const path = join(uploads, "tool-main", "resp-1_1.png");
		const result = await run({ action: "save", path, title: "Logo" });
		expect(result.isError, String(result.output)).toBeFalsy();
		expect(row(idOf(result.output))).toMatchObject({ format: "image", title: "Logo" });
		await writeFile(join(uploads, "tool-main", "note.txt"), "private");
		await symlink(join(cwd, ".env"), join(uploads, "tool-main", "link_1.png"));
		for (const bad of [
			join(uploads, "tool-foreign", "resp-1_1.png"),
			join(uploads, "tool-main", "note.txt"),
			join(uploads, "tool-main", "link_1.png"),
			join(uploads, "resp-1_1.png"),
			`${uploads}/tool-main/../tool-foreign/resp-1_1.png`,
		])
			expect((await run({ action: "save", path: bad })).isError).toBe(true);
	});

	test("details of this session's artifacts can be changed, nobody else's", async () => {
		const { id } = await save("details.pdf");
		const result = await run({ action: "update", artifactId: id, title: "Final" });
		expect(result.output).toContain(`[Final](${artifactHref(id)})`);
		const sibling = await save("details.pdf", context("tool-sibling"));
		expect(sibling.id).not.toBe(id);
		expect((await run({ action: "update", artifactId: sibling.id, title: "x" })).isError).toBe(
			true,
		);
	});

	test("a handoff reads and replaces the original instead of making a copy", async () => {
		const { id } = await save("handoff.md");
		const { handoffId, prompt } = createArtifactHandoff(
			{ userId: "tool-owner", isAdmin: false },
			id,
			"tool-sibling",
		);
		expect(prompt).toContain('Artifact tool {"action":"read"');
		const grant = { artifactId: id, handoffId };
		const target = context("tool-sibling");
		const read = await run({ action: "read", ...grant }, target);
		expect(JSON.parse(String(read.output))).toMatchObject({ data: "contents of handoff.md" });
		expect((await run({ action: "read", ...grant })).isError).toBe(true);
		const updated = await save("edited.md", target, grant);
		expect(updated.id).toBe(id);
		expect((await run({ action: "read", ...grant }, target)).isError).toBe(true);
	});

	test("list finds this session and the owner's sessions of the same project", async () => {
		const mine = await save("list-main.pdf");
		const sibling = await save("list-sibling.pdf", context("tool-sibling"));
		const elsewhere = await save("list-elsewhere.pdf", context("tool-elsewhere"));
		const foreign = await save("list-foreign.pdf", context("tool-foreign", "tool-other"));
		const list = async (args = {}, ctx = context()) =>
			String((await run({ action: "list", limit: 50, ...args }, ctx)).output);
		const found = await list({ query: "LIST-" });
		expect(found).toContain(mine.id);
		expect(found).toContain(artifactHref(sibling.id));
		expect(found).not.toContain(elsewhere.id);
		expect(found).not.toContain(foreign.id);
		expect(found).not.toContain("contents of list-");
		// An administrator can write everywhere; another owner's titles still stay out.
		db.update(users).set({ role: "admin" }).where(eq(users.id, "tool-owner")).run();
		expect(await list({ query: "list-" })).not.toContain(foreign.id);
		db.update(users).set({ role: "user" }).where(eq(users.id, "tool-owner")).run();
		const images = await list({ format: "image" });
		expect(images).toContain("poster.png");
		expect(images).not.toContain("list-main.pdf");
		expect(await list({ query: "no such title" })).toContain("No matching artifacts");
		expect(await list({ query: "list-", limit: 1 })).toContain("More artifacts match");
	});

	test("a read-only session can list but not save, also on direct execution", async () => {
		const runtimePolicy = { ...resolveRuntimePolicy([]) };
		const ctx = {
			...context(),
			runtimePolicy: { ...runtimePolicy, tools: { ...runtimePolicy.tools, readOnly: true } },
		};
		expect((await run({ action: "list" }, ctx)).isError).toBeFalsy();
		const result = await run({ action: "save", path: "poster.png" }, ctx);
		expect(result).toMatchObject({ isError: true });
		expect(result.output).toContain("implementation session");
	});

	test("a lost workspace or permission stops the call before anything is stored", async () => {
		await writeFile(join(cwd, "never.pdf"), "x");
		for (const change of [
			{ workspaceContext: undefined },
			{ toolCallBinding: undefined },
			{ signal: AbortSignal.abort() },
			{
				assertFinalExecutionPermission() {
					throw new Error("denied");
				},
			},
		])
			expect(
				(await run({ action: "save", path: "never.pdf" }, { ...context(), ...change })).isError,
			).toBe(true);
		expect(db.select().from(artifacts).where(eq(artifacts.title, "never.pdf")).all()).toEqual([]);
	});
});
