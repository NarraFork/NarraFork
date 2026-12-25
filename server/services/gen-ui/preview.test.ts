import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalBackend } from "@server/lib/agent/execution/local-backend";
import { safeSpawn } from "@server/lib/spawn";
import { createGenUiRoutes } from "@server/routes/gen-ui";
import {
	prepareLocalWorkspaceContext,
	workspaceContextService,
} from "@server/services/workspace-context-service";
import type { GenUiFileReference } from "@shared/gen-ui-files";
import type { WorkspaceContext } from "@shared/workspace-context";
import { resolveKnowledgeCanvas, resolveLiveGenUiReference } from "./live-reference";
import { buildGenUiPreview, type PreviewDependencies, resetPreviewCacheForTest } from "./preview";

const roots: string[] = [];
afterEach(async () => {
	resetPreviewCacheForTest();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "nf-ui-preview-")));
	roots.push(root);
	const directory = join(root, ".narrafork/gen_ui/demo-id");
	await mkdir(directory, { recursive: true });
	await writeFile(join(directory, "App.tsx"), "export default ()=>null");
	const workspace: WorkspaceContext = {
		revision: 1,
		deviceId: "local",
		cwd: root,
		pathFlavor: "posix",
		contextKey: "workspace",
		capabilities: { switchDirectory: true },
	};
	const reference: GenUiFileReference = {
		version: 1,
		toolUseId: "use",
		toolCallId: "call",
		deviceId: "local",
		cwd: root,
		workspaceKey: "workspace",
		directory,
		entry: "App.tsx",
		title: "demo",
	};
	const backend = new LocalBackend();
	const deps: PreviewDependencies = {
		workspace: async () => workspace,
		backend: () => backend,
		authorize: async (_n, _u, _d, path) => path,
		compile: async (files) => ({ js: new TextDecoder().decode(files[0].bytes), css: "" }),
		kit: async () => null,
	};
	return { root, directory, workspace, reference, backend, deps };
}
const signal = () => new AbortController().signal;

async function git(cwd: string, ...args: string[]) {
	const result = await safeSpawn({
		cmd: ["git", ...args],
		cwd,
		timeout: 5000,
		maxOutputBytes: 32768,
	});
	if (result.exitCode !== 0) throw new Error(result.stderr);
}

describe("saved GenUI file previews", () => {
	test("an existing v1 card renders on the preview route after git init, without re-showing it", async () => {
		const f = await fixture();
		const before = await prepareLocalWorkspaceContext(f.root, 1);
		expect(before.git).toBeUndefined();
		f.reference.workspaceKey = before.contextKey;
		await writeFile(join(f.directory, "App.tsx"), "export default () => <div>before-init</div>");
		await git(f.root, "init");
		const after = await prepareLocalWorkspaceContext(f.root, 1);
		expect(after.git).toBeDefined();
		const app = createGenUiRoutes({
			authorize: async () => "actor",
			tool: async () => ({
				id: "call",
				narratorId: "n",
				toolUseId: "use",
				status: "success",
				toolName: "GenUI",
				inputJson: { action: "show", path: f.directory },
				outputJson: { _metadata: { genUi: f.reference } },
			}),
			preview: (id, user, ref, signal) =>
				buildGenUiPreview(id, user, ref, signal, {
					workspace: async () => after,
					backend: f.deps.backend,
					authorize: f.deps.authorize,
				}),
		});
		const url = "/n/gen-ui/preview/use?toolCallId=call";
		const response = await app.request(url);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			directory: f.directory,
			js: expect.stringContaining("before-init"),
		});
		expect((await app.request(`${url}&path=/other`)).status).toBe(400);
	}, 15_000);

	test("a real linked checkout keeps the original sources, not a namesake or a cached copy", async () => {
		const f = await fixture();
		await git(f.root, "init");
		const nested = join(f.root, "src");
		await mkdir(nested);
		const before = await prepareLocalWorkspaceContext(nested, 1);
		if (!before.git) throw new Error("expected a Git workspace");
		f.reference.cwd = nested;
		f.reference.workspaceKey = before.git.workspaceKey;
		const linked = join(f.root, "linked");
		await git(f.root, "worktree", "add", "--orphan", "-b", "linked", linked);
		const other = join(linked, ".narrafork/gen_ui/demo-id");
		await mkdir(other, { recursive: true });
		await writeFile(join(other, "App.tsx"), "not this app");
		const current = await prepareLocalWorkspaceContext(linked, 2);
		expect(current.git?.repositoryKey).toBe(before.git.repositoryKey);
		f.deps.workspace = async () => current;
		const paths: string[] = [];
		f.deps.authorize = async (narrator, user, device, path) => {
			expect([narrator, user, device]).toEqual(["n", "actor", "local"]);
			paths.push(path);
			return path;
		};
		const read = () => buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		expect(await read()).toMatchObject({ directory: f.directory, js: "export default ()=>null" });
		const entry = join(f.directory, "App.tsx");
		expect(paths.length).toBeGreaterThan(1);
		expect(paths.every((path) => path === entry)).toBe(true);
		await writeFile(entry, "export default ()=>321");
		expect((await read()).js).toContain("321");
		await rm(entry);
		await expect(read()).rejects.toThrow("regular App.tsx");
		await symlink(join(other, "App.tsx"), entry);
		await expect(read()).rejects.toThrow("symbolic links");
	}, 15_000);

	test("saved references cannot cross Git repositories, redirect the recorded root, or cross devices", async () => {
		const f = await fixture();
		const other = await fixture();
		await git(f.root, "init");
		await git(other.root, "init");
		const before = await prepareLocalWorkspaceContext(f.root, 1);
		if (!before.git) throw new Error("expected a Git workspace");
		f.reference.workspaceKey = before.git.workspaceKey;
		const current = await prepareLocalWorkspaceContext(other.root, 2);
		f.deps.workspace = async () => current;
		let compiled = false;
		f.deps.compile = async () => {
			compiled = true;
			return { js: "bad", css: "" };
		};
		for (const change of [
			{},
			{ deviceId: "remote" },
			{ workspaceKey: "forged" },
			{ directory: other.directory },
			{ directory: join(f.root, "outside/demo-id") },
			{ cwd: other.root },
			{ entry: "Other.tsx" },
		]) {
			const error = await buildGenUiPreview(
				"n",
				"actor",
				{ ...f.reference, ...change },
				signal(),
				f.deps,
			).catch((e: unknown) => e);
			expect(error).toMatchObject({ statusCode: 409 });
		}
		expect(compiled).toBe(false);
	});

	test("a pre-Git card cannot follow an unrelated checkout, even a nested one", async () => {
		const f = await fixture();
		const other = await fixture();
		f.reference.workspaceKey = (await prepareLocalWorkspaceContext(f.root, 1)).contextKey;
		const read = () => buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		const glob = spyOn(f.backend, "glob");
		for (const repo of [join(f.root, "project"), other.root]) {
			await git(f.root, "init", repo);
			const current = await prepareLocalWorkspaceContext(repo, 2);
			expect(current.git).toBeDefined();
			f.deps.workspace = async () => current;
			await expect(read()).rejects.toMatchObject({ statusCode: 409 });
		}
		await git(f.root, "init");
		await expect(read()).rejects.toMatchObject({ statusCode: 409 });
		expect(glob).not.toHaveBeenCalled();
	});

	test("a pre-Git app in a verified linked checkout still needs Read access and a stable session", async () => {
		const f = await fixture();
		const before = await prepareLocalWorkspaceContext(f.root, 1);
		f.reference.workspaceKey = before.contextKey;
		const repo = join(f.root, "linked");
		await git(f.root, "init");
		await git(f.root, "worktree", "add", "--orphan", "-b", "linked", repo);
		const current = await prepareLocalWorkspaceContext(repo, 2);
		f.deps.workspace = async () => current;
		f.deps.kit = async (_, source) => {
			expect(source).toMatchObject({ cwd: f.root, contextKey: before.contextKey });
			return null;
		};
		const read = () => buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		expect((await read()).directory).toBe(f.directory);
		await expect(
			buildGenUiPreview("n", "actor", { ...f.reference, liveRevision: 1 }, signal(), f.deps),
		).rejects.toThrow("different execution workspace");
		f.deps.authorize = async () => {
			throw new Error("Read denied");
		};
		await expect(read()).rejects.toThrow("Read denied");
		f.deps.authorize = async (_n, _u, _d, path) => path;
		await writeFile(join(f.directory, "App.tsx"), "changed");
		f.deps.compile = async () => {
			current.contextKey = "changed-without-revision-bump";
			return { js: "private", css: "" };
		};
		await expect(read()).rejects.toThrow("changed while compiling");
	});
});

describe("current-file UI previews", () => {
	test("a live relative path belongs to the running call's device and cwd, not the current namesake", async () => {
		const f = await fixture();
		const other = await fixture();
		const call = {
			narratorId: "n",
			toolUseId: "use",
			toolCallId: "call",
			appPath: ".narrafork/gen_ui/demo-id",
			executionDeviceId: "local",
			executionCwd: f.root,
		};
		const get = spyOn(workspaceContextService, "get").mockResolvedValue(f.workspace);
		try {
			const live = await resolveLiveGenUiReference(call);
			expect(live).toMatchObject({ directory: f.directory, liveRevision: f.workspace.revision });
			await expect(
				resolveLiveGenUiReference({ ...call, appPath: other.directory }),
			).rejects.toMatchObject({ statusCode: 403 });
			await expect(
				resolveLiveGenUiReference({ ...call, executionDeviceId: "remote" }),
			).rejects.toMatchObject({ statusCode: 409 });
			get.mockResolvedValue(other.workspace);
			await expect(resolveLiveGenUiReference(call)).rejects.toMatchObject({ statusCode: 409 });
			f.workspace.revision++;
			await expect(buildGenUiPreview("n", "actor", live, signal(), f.deps)).rejects.toMatchObject({
				statusCode: 409,
			});
		} finally {
			get.mockRestore();
		}
	});
	test("a knowledge/ canvas opens by path, only from its own directory in this workspace", async () => {
		const f = await fixture();
		const directory = join(f.root, "knowledge/git/graph");
		await mkdir(directory, { recursive: true });
		await writeFile(join(directory, "App.tsx"), "export default ()=>'graph'");
		await writeFile(join(f.root, "knowledge/App.tsx"), "export default ()=>null");
		await symlink(directory, join(f.root, "knowledge/alias"));
		const get = spyOn(workspaceContextService, "get").mockResolvedValue(f.workspace);
		let canRead = true;
		f.deps.authorize = async (_n, _u, _d, path) => {
			if (!canRead) throw new Error("Read denied");
			return path;
		};
		const app = createGenUiRoutes({
			authorize: async () => "actor",
			preview: (id, user, ref, signal) => buildGenUiPreview(id, user, ref, signal, f.deps),
		});
		const open = (path: string, deviceId = "local") =>
			app.request(`/n/gen-ui/knowledge?${new URLSearchParams({ deviceId, path })}`);
		try {
			for (const path of [directory, join(directory, "App.tsx"), "knowledge/git/graph"]) {
				const response = await open(path);
				expect(response.status).toBe(200);
				expect(await response.json()).toMatchObject({
					directory,
					files: ["App.tsx"],
					js: expect.stringContaining("graph"),
				});
			}
			for (const path of [
				join(f.root, "knowledge"),
				f.directory,
				"knowledge/../.narrafork/gen_ui/demo-id",
				"knowledge/alias",
			])
				expect((await open(path)).status).toBe(403);
			expect((await open(directory, "remote")).status).toBe(409);
			expect((await app.request("/n/gen-ui/knowledge?path=x")).status).toBe(400);
			canRead = false;
			expect((await open(directory)).status).toBe(422);
			// The same reference shape can never act on the chat or be published.
			expect(
				await resolveKnowledgeCanvas({ narratorId: "n", deviceId: "local", path: directory }),
			).toMatchObject({ previewOnly: true, knowledge: true, toolCallId: "" });
		} finally {
			get.mockRestore();
		}
	});
	test("reads changed ordinary files on every request without a revision store", async () => {
		const f = await fixture();
		const first = await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		await writeFile(join(f.directory, "App.tsx"), "export default ()=>42");
		const second = await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		expect(first.js).toContain("null");
		expect(second.js).toContain("42");
		expect(second.files).toEqual(["App.tsx"]);
	});
	test("unchanged files reuse the last build; a change or another kit compiles again", async () => {
		const f = await fixture();
		let runs = 0;
		f.deps.compile = async (files) => {
			runs++;
			return { js: new TextDecoder().decode(files[0].bytes), css: "" };
		};
		await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		const again = await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		expect(runs).toBe(1);
		expect(again.js).toContain("null");
		await writeFile(join(f.directory, "App.tsx"), "export default ()=>7");
		expect((await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).js).toContain(
			"7",
		);
		expect(runs).toBe(2);
		f.deps.kit = async () => ({ hash: "kit-1", components: [] });
		await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps);
		expect(runs).toBe(3);
		// A cached build is still only released to a reader allowed to read the files.
		f.deps.authorize = async () => {
			throw new Error("Read denied");
		};
		await expect(buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).rejects.toThrow(
			"Read denied",
		);
	});
	test("authorizes every dependency before it reaches the compiler", async () => {
		const f = await fixture();
		await writeFile(join(f.directory, "secret.ts"), "secret");
		let compiled = false;
		f.deps.authorize = async (_n, _u, _d, path) => {
			if (path.endsWith("secret.ts")) throw new Error("Read denied");
			return path;
		};
		f.deps.compile = async () => {
			compiled = true;
			return { js: "", css: "" };
		};
		await expect(buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).rejects.toThrow(
			"Read denied",
		);
		expect(compiled).toBe(false);
	});
	test("workspace changes or permission revocations during compile reject the result", async () => {
		const f = await fixture();
		f.deps.compile = async () => {
			f.workspace.revision++;
			return { js: "private", css: "" };
		};
		await expect(buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).rejects.toThrow(
			"changed while compiling",
		);
		let revoked = false;
		f.deps.authorize = async (_n, _u, _d, path) => {
			if (revoked) throw new Error("revoked");
			return path;
		};
		f.deps.compile = async () => {
			revoked = true;
			return { js: "private", css: "" };
		};
		await expect(buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).rejects.toThrow(
			"revoked",
		);
	});
	test("two readers share only the compilation and cancelling one leaves the other authorized", async () => {
		const f = await fixture();
		const inputs = Promise.withResolvers<null>();
		const started = Promise.withResolvers<AbortSignal>();
		const result = Promise.withResolvers<{ js: string; css: string }>();
		let reads = 0;
		let builds = 0;
		let checks = 0;
		f.deps.authorize = async (_n, user, _device, path) => {
			if (user === "second") checks++;
			return path;
		};
		f.deps.kit = () => {
			if (++reads === 2) inputs.resolve(null);
			return inputs.promise;
		};
		f.deps.compile = (_files, signal) => {
			builds++;
			started.resolve(signal);
			return result.promise;
		};
		const controller = new AbortController();
		const first = buildGenUiPreview("n", "first", f.reference, controller.signal, f.deps);
		const second = buildGenUiPreview("n", "second", f.reference, signal(), f.deps);
		const worker = await started.promise;
		const before = checks;
		controller.abort();
		await expect(first).rejects.toThrow();
		expect(worker.aborted).toBe(false);
		result.resolve({ js: "new", css: "" });
		expect((await second).js).toBe("new");
		expect(builds).toBe(1);
		expect(checks).toBeGreaterThan(before);
	});
	test("bounds concurrent requests and cancellation frees both slots", async () => {
		const f = await fixture();
		let entered = 0;
		let ready: () => void = () => {};
		const bothReady = new Promise<void>((resolve) => {
			ready = resolve;
		});
		f.deps.compile = async (_files, abort) =>
			new Promise((_resolve, reject) => {
				if (++entered === 2) ready();
				abort.addEventListener("abort", () => reject(abort.reason), { once: true });
			});
		const one = new AbortController(),
			two = new AbortController();
		const a = buildGenUiPreview("n", "actor", f.reference, one.signal, f.deps);
		// A different kit must run its own worker job even when the files are identical.
		const b = buildGenUiPreview("n", "actor", f.reference, two.signal, {
			...f.deps,
			kit: async () => ({ hash: "second-kit", components: [] }),
		});
		const outcomes = Promise.allSettled([a, b]);
		await bothReady;
		await expect(buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).rejects.toThrow(
			"busy",
		);
		one.abort();
		two.abort();
		expect((await outcomes).every((result) => result.status === "rejected")).toBe(true);
		f.deps.compile = async () => ({ js: "ok", css: "" });
		expect((await buildGenUiPreview("n", "actor", f.reference, signal(), f.deps)).js).toBe("ok");
	});
	test("production Read policy blocks an owner's blacklisted dependency", async () => {
		const f = await fixture();
		const { db } = await import("@server/db");
		const { users, narrators, narratorBlacklistDirs } = await import("@server/db/schema");
		const now = new Date().toISOString();
		await db.insert(users).values({
			id: "ui-policy-owner",
			username: "ui-policy-owner",
			role: "user",
			passwordHash: "x",
			createdAt: now,
		});
		await db.insert(narrators).values({
			id: "ui-policy-narrator",
			ownerUserId: "ui-policy-owner",
			title: "policy test",
			cwd: f.root,
			permissionMode: "bypassPermissions",
			visibility: "private",
			createdAt: now,
			updatedAt: now,
		});
		const blocked = join(f.directory, "private.ts");
		await writeFile(blocked, "private source");
		await db.insert(narratorBlacklistDirs).values({
			id: "ui-read-deny",
			narratorId: "ui-policy-narrator",
			path: blocked,
			pathFlavor: "posix",
			pathKey: blocked,
			denyLevel: "denyAll",
			enabled: true,
			targetKind: "host",
			createdAt: now,
		});
		let compiled = false;
		f.reference.workspaceKey = (await prepareLocalWorkspaceContext(f.root, 1)).contextKey;
		const read = () =>
			buildGenUiPreview("ui-policy-narrator", "ui-policy-owner", f.reference, signal(), {
				compile: async () => {
					compiled = true;
					return { js: "private", css: "" };
				},
			}).catch((error: unknown) => error);
		expect(await read()).toMatchObject({
			statusCode: 403,
			message: expect.stringContaining("Read policy denies"),
		});
		await git(f.root, "init");
		expect(await read()).toMatchObject({
			statusCode: 403,
			message: expect.stringContaining("Read policy denies"),
		});
		expect(compiled).toBe(false);
	});
});
