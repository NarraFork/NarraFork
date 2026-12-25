import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Hono } from "hono";
import { AppError } from "../../lib/errors";

const previousHome = process.env.NARRAFORK_HOME;
const testHome = mkdtempSync(join(tmpdir(), "narrafork-project-knowledge-"));
process.env.NARRAFORK_HOME = testHome;
process.env.NARRAFORK_ALLOW_MULTIPLE = "1";

const { projectRoutes } = await import("../../routes/projects");
const { db } = await import("../../db");
const { eq } = await import("drizzle-orm");
const { projectKnowledgeFiles, projectKnowledgeLinks, projects, users } =
	await import("../../db/schema");
const { SNAPSHOT_TABLES } = await import("../../db/snapshot-protocol");
const { knowledgeLinksOf } = await import("../project-knowledge");

const root = join(realpathSync(testHome), "repo");
const now = "2026-12-25T00:00:00.000Z";

function put(path: string, text: string) {
	const absolute = join(root, path);
	mkdirSync(dirname(absolute), { recursive: true });
	writeFileSync(absolute, text);
}

const node = (title: string, summary: string, anchors: string[], body: string) =>
	`---\nid: x\ntitle: ${title}\nsummary: ${summary}\nanchors:\n${anchors.map((a) => `  - ${a}`).join("\n")}\nstatus: active\n---\n\n${body}\n`;

async function get(userId: string, path: string, projectId = "kp") {
	const app = new Hono();
	app.use("*", async (c, next) => {
		c.set("user", { sub: userId, role: "user", iat: 0, exp: Number.MAX_SAFE_INTEGER });
		await next();
	});
	app.onError((error) =>
		error instanceof AppError
			? Response.json({ code: error.code }, { status: error.statusCode })
			: Response.json({ error: String(error) }, { status: 500 }),
	);
	app.route("/projects", projectRoutes);
	const response = await app.request(`http://localhost/projects/${projectId}/knowledge${path}`);
	return { status: response.status, body: (await response.json()) as any };
}
const page = (path: string, user = "owner") => get(user, `/page?${new URLSearchParams({ path })}`);
/** Past the moment in which requests share one scan. */
const settle = () => Bun.sleep(1600);

beforeAll(async () => {
	put("knowledge/index.md", node("总览", "入口", [], "# 总览\n\n- [Git](git/index.md)\n"));
	put(
		"knowledge/git/index.md",
		node(
			"Git",
			"分支与合并",
			["server/git.ts", "server/git/"],
			"# Git\n\n看 [分支图](graph/App.tsx)、[报告](report.html)、[总览](../index.md)、[外部](https://a.dev/x.md)。\n\n工作树的规则在这里。\n",
		),
	);
	put(
		"knowledge/git/graph/App.tsx",
		"export default function App() {\n\treturn <b>graph</b>;\n}\n",
	);
	put("knowledge/git/graph/data.md", "beside a canvas, not a page");
	put("knowledge/git/report.html", "<!doctype html><title>周报</title><p>hi</p>");
	put("knowledge/plain.md", "# 没有头部\n\n100% 的 a_b\n");
	put("secret.md", "outside");
	put("server/git.ts", "code");
	symlinkSync(join(root, "secret.md"), join(root, "knowledge/linked.md"));
	symlinkSync(join(root, "server"), join(root, "knowledge/server"));
	for (const id of ["owner", "stranger"])
		await db.insert(users).values({
			id,
			username: id,
			passwordHash: "x",
			role: "user",
			createdAt: now,
		});
	await db.insert(projects).values([
		{
			id: "kp",
			name: "kp",
			gitPath: root,
			ownerUserId: "owner",
			visibility: "public",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: "empty",
			name: "empty",
			gitPath: join(root, "server"),
			ownerUserId: "owner",
			createdAt: now,
			updatedAt: now,
		},
	]);
});

afterAll(() => {
	if (previousHome === undefined) delete process.env.NARRAFORK_HOME;
	else process.env.NARRAFORK_HOME = previousHome;
	rmSync(testHome, { recursive: true, force: true });
});

describe("project knowledge", () => {
	test("lists texts, pages and canvases, without links or files beside a canvas", async () => {
		const { status, body } = await get("owner", "");
		expect(status).toBe(200);
		expect(body).toEqual({
			truncated: false,
			files: [
				{ path: "knowledge/git/graph/App.tsx", kind: "canvas", title: "graph", summary: "" },
				{ path: "knowledge/git/index.md", kind: "text", title: "Git", summary: "分支与合并" },
				{ path: "knowledge/git/report.html", kind: "html", title: "周报", summary: "" },
				{ path: "knowledge/index.md", kind: "text", title: "总览", summary: "入口" },
				{ path: "knowledge/plain.md", kind: "text", title: "没有头部", summary: "" },
			],
		});
		expect((await get("owner", "", "empty")).body.files).toEqual([]);
	});

	test("shows a page without its header, the code it describes, and what links to it", async () => {
		const { body } = await page("knowledge/git/index.md");
		expect(body.content).toStartWith("\n# Git");
		expect(body.code).toEqual(["server/git.ts", "server/git/"]);
		expect(body.backlinks).toEqual([{ path: "knowledge/index.md", kind: "text", title: "总览" }]);
		expect((await page("knowledge/git/graph/App.tsx")).body.backlinks).toHaveLength(1);
		expect((await page("knowledge/git/report.html")).body.content).toContain("<p>hi</p>");
	});

	test("gives the links between the files, without the code they describe", async () => {
		const { body } = await get("owner", "/links");
		expect(body.links).toContainEqual({ from: "knowledge/index.md", to: "knowledge/git/index.md" });
		expect(body.links.every((link: any) => link.to.startsWith("knowledge/"))).toBe(true);
		expect((await get("owner", "/links", "empty")).body.links).toEqual([]);
	});

	test("searches titles, paths, summaries and text; every word must match", async () => {
		const search = async (q: string) =>
			(await get("owner", `/search?${new URLSearchParams({ q })}`)).body.hits;
		expect((await search("git")).map((hit: any) => hit.path)[0]).toBe("knowledge/git/index.md");
		const [hit] = await search("工作树 规则");
		expect(hit.path).toBe("knowledge/git/index.md");
		expect(hit.snippet).toContain("工作树的规则");
		expect(await search("工作树 不存在")).toEqual([]);
		expect(await search("0% 的 a_b")).toHaveLength(1);
		expect(await search("0_的")).toEqual([]);
		expect(await search("  ")).toEqual([]);
	});

	test("members only, and only paths of the tree", async () => {
		// Public: its sessions can be seen by everyone signed in, the files of its directory not.
		for (const path of ["", "/links", "/search?q=git", "/page?path=knowledge/index.md"])
			expect((await get("stranger", path)).status).toBe(404);
		expect((await get("stranger", "", "empty")).status).toBe(404);
		for (const path of [
			"knowledge/linked.md",
			"knowledge/server/git.ts",
			"knowledge/../secret.md",
			"secret.md",
			"knowledge/git/graph/data.md",
			"",
		])
			expect((await page(path)).status).toBe(404);
	});

	test("builds a canvas for display", async () => {
		const { status, body } = await get("owner", "/canvas?path=knowledge/git/graph/App.tsx");
		expect(status).toBe(200);
		expect(body.title).toBe("graph");
		expect(body.js).toContain("graph");
		expect((await get("owner", "/canvas?path=knowledge/git/index.md")).status).toBe(404);
	});

	test("follows edits and removals the next time it is opened", async () => {
		await settle();
		put("knowledge/index.md", node("新总览", "入口", [], "没有链接了，也没有旧词"));
		rmSync(join(root, "knowledge/plain.md"));
		const { body } = await get("owner", "");
		const titles = body.files.map((file: any) => file.title);
		expect(titles).toContain("新总览");
		expect(titles).not.toContain("没有头部");
		expect((await page("knowledge/git/index.md")).body.backlinks).toEqual([]);
	});

	test("the index leaves with its project and never enters an export", async () => {
		await db.delete(projects).where(eq(projects.id, "kp"));
		expect(await db.select().from(projectKnowledgeFiles)).toEqual([]);
		expect(await db.select().from(projectKnowledgeLinks)).toEqual([]);
		const exported = Object.values(SNAPSHOT_TABLES).flat() as readonly string[];
		expect(exported.filter((table) => table.startsWith("project_knowledge"))).toEqual([]);
	});

	test("reads relative links only, outside code fences", () => {
		expect(
			knowledgeLinksOf(
				"knowledge/a/index.md",
				[
					"[one](../b.md#part) [two](c/) [three](<d.md>) [four](%E5%9B%BE.md)",
					"[self](index.md) [site](https://x.dev/a.md) [root](/etc/x.md) [out](../../server/x.ts)",
					"```md",
					"[fenced](e.md)",
					"```",
					"[after](f.md)",
				].join("\n"),
			),
		).toEqual([
			"knowledge/b.md",
			"knowledge/a/c",
			"knowledge/a/d.md",
			"knowledge/a/图.md",
			"knowledge/a/f.md",
		]);
	});
});
