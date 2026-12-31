import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../../db";
import { userPreferences } from "../../db/schema";
import { buildAppErrorResponse } from "../../lib/app-error-response";
import { generateId } from "../../lib/id";

interface LaunchCall {
	openerId: string;
	absPath: string;
}

const calls: LaunchCall[] = [];
let openerError: Error | null = null;
const configHolder: { config: unknown } = {
	config: {
		defaults: {},
		openers: [{ id: "custom-vscode", label: "VS Code", command: "code", args: "{path}" }],
	},
};

mock.module("../../lib/open-external", () => ({
	defaultOpenExternalDeps: () => ({}),
	realpathOrNull: (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return null;
		}
	},
	isRegularFileSync: (p: string) => statSync(p).isFile(),
	openFileWithExternalOpener: async (input: { absPath: string; openerId: string }) => {
		if (openerError) throw openerError;
		calls.push({ openerId: input.openerId, absPath: input.absPath });
	},
}));

const { fsRoutes } = await import("../fs");
const app = new Hono();
app.use("*", async (c, next) => {
	c.set("user", { sub: "test-user-open-external", role: "user" } as never);
	await next();
});
app.route("/fs", fsRoutes);
app.onError((error, c) => buildAppErrorResponse(error, c) ?? c.json({ error: String(error) }, 500));

const root = mkdtempSync(join(tmpdir(), "nf-open-external-"));
const filePath = join(root, "hello.ts");
writeFileSync(filePath, "console.log(1);\n");
const canonicalPath = realpathSync(filePath);

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
	calls.length = 0;
	openerError = null;
});

function post(body: unknown, clientIp = "127.0.0.1") {
	return app.request(
		"http://localhost/fs/open-external",
		{
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		},
		{ clientIp },
	);
}

describe("POST /fs/open-external", () => {
	test("opens a regular file with the requested opener for a local browser", async () => {
		const res = await post({ path: filePath, openerId: "system" });
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true });
		expect(calls).toEqual([{ openerId: "system", absPath: canonicalPath }]);
	});

	test("refuses remote browser requests with 403 and never launches", async () => {
		const res = await post({ path: filePath, openerId: "system" }, "203.0.113.10");
		expect(res.status).toBe(403);
		expect(await res.text()).toContain("only works for a browser on the machine");
		expect(calls).toEqual([]);
	});

	test("refuses missing files, directories and missing parameters before launching", async () => {
		expect((await post({ path: join(root, "missing.txt"), openerId: "system" })).status).toBe(400);
		expect((await post({ path: root, openerId: "system" })).status).toBe(400);
		expect((await post({ path: filePath })).status).toBe(400);
		expect((await post({ openerId: "system" })).status).toBe(400);
		expect(calls).toEqual([]);
	});

	test("loads the caller's stored opener config rather than any body-supplied command", async () => {
		const pref = await db.query.userPreferences.findFirst({
			where: eq(userPreferences.userId, "test-user-open-external"),
		});
		if (!pref) {
			await db.insert(userPreferences).values({
				id: generateId(),
				userId: "test-user-open-external",
				fileOpenConfig: JSON.stringify(configHolder.config),
				createdAt: new Date().toISOString(),
				updatedAt: new Date().toISOString(),
			});
		}
		const res = await post({
			path: filePath,
			openerId: "custom-vscode",
			command: "rm -rf /",
		});
		expect(res.status).toBe(200);
		expect(calls[0]?.openerId).toBe("custom-vscode");
	});
});
