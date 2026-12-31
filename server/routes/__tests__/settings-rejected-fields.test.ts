import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Hono } from "hono";
import type { AuthSessionStore } from "../../services/auth/session-store";
import { authMfaStore, authSessionStore, setAuthStores } from "../../services/auth/store";

const { settings, saveSettings } = await import("../../lib/settings");
const { settingsRoutes } = await import("../settings");
const { toErrorPayload } = await import("../../lib/app-error-response");
const { AppError } = await import("../../lib/errors");
const { commandBlacklistEntrySchema } = await import("../../lib/validators");
const snapshot = structuredClone(settings);

function patch(body: unknown) {
	const instance = new Hono();
	instance.use("*", async (c, next) => {
		c.set("user", {
			sub: "rejected-fields-admin",
			role: "admin",
			iat: 0,
			exp: Number.MAX_SAFE_INTEGER,
		});
		await next();
	});
	instance.onError((error) =>
		error instanceof AppError
			? Response.json(toErrorPayload(error), { status: error.statusCode })
			: Response.json({ error: error.message }, { status: 500 }),
	);
	instance.route("/settings", settingsRoutes);
	return instance.request("/settings", {
		method: "PATCH",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

beforeEach(() => {
	const store: AuthSessionStore = {
		...authSessionStore,
		findSessionState: async (id) => ({ id, role: "admin", tokenVersion: 0 }),
	};
	setAuthStores({ session: store, mfa: authMfaStore });
	saveSettings(structuredClone(snapshot));
});
afterEach(() => {
	setAuthStores(undefined);
	saveSettings(structuredClone(snapshot));
});

describe("PATCH /settings rejected fields", () => {
	test("names the field in the message and in the details, without the submitted value", async () => {
		const response = await patch({
			update: { githubRepository: "not-a-repository-slug" },
			agent: { maxTurns: 0 },
		});
		expect(response.status).toBe(400);
		const body = await response.json();
		expect(body.code).toBe("VALIDATION_ERROR");
		expect(body.messageCode).toBe("VALIDATION_FAILED");
		expect(body.error).toContain("update.githubRepository: ");
		expect(body.details.issues.map((issue: { path: string }) => issue.path).sort()).toEqual([
			"agent.maxTurns",
			"update.githubRepository",
		]);
		expect(JSON.stringify(body)).not.toContain("not-a-repository-slug");
	});

	test("reports only the first few of many", async () => {
		const response = await patch({
			agent: { maxTurns: 0, maxTransientRetries: -5, retryBackoffCeilMs: 1, legacyEncoding: "yes" },
		});
		expect((await response.json()).details.issues).toHaveLength(3);
	});

	test("speech settings keep their fixed message", async () => {
		const response = await patch({
			speech: { providers: [{ apiKey: 5 }] },
			agent: { maxTurns: 0 },
		});
		const body = await response.json();
		expect(body.error).toBe("Invalid speech settings patch");
		expect(body.details).toBeUndefined();
	});
});

describe("clearing a command rule's deny prompt", () => {
	const rule = { pattern: "rm *", selector: { kind: "all" } };

	test("null and an omitted field both store no prompt", async () => {
		for (const entry of [{ ...rule, denyPrompt: null }, rule]) {
			const response = await patch({ agent: { commandBlacklist: [entry] } });
			expect(response.status).toBe(200);
			expect(settings.agent.commandBlacklist?.[0]?.denyPrompt).toBeUndefined();
		}
	});

	test("the entry schema shared by project rules reads null the same way", () => {
		expect(
			commandBlacklistEntrySchema.parse({ ...rule, denyPrompt: null }).denyPrompt,
		).toBeUndefined();
		expect(commandBlacklistEntrySchema.parse({ ...rule, denyPrompt: "no" }).denyPrompt).toBe("no");
		expect(commandBlacklistEntrySchema.safeParse({ ...rule, denyPrompt: 5 }).success).toBe(false);
	});
});

describe("PATCH /settings agent.liveCompact", () => {
	test("stores the Live Compact settings instead of stripping them", async () => {
		const response = await patch({
			agent: {
				liveCompact: {
					enabled: true,
					preset: "paper-v1",
					stageFold: false,
					ingressMinTokens: 8000,
				},
			},
		});
		expect(response.status).toBe(200);
		const body = (await response.json()) as {
			agent?: { liveCompact?: Record<string, unknown> };
		};
		expect(body.agent?.liveCompact).toMatchObject({
			enabled: true,
			preset: "paper-v1",
			stageFold: false,
			ingressMinTokens: 8000,
		});
		expect(settings.agent.liveCompact?.enabled).toBe(true);
		expect(settings.agent.liveCompact?.preset).toBe("paper-v1");
	});

	test("rejects an unknown preset and out-of-range numbers", async () => {
		const badPreset = await patch({ agent: { liveCompact: { preset: "nope" } } });
		expect(badPreset.status).toBe(400);
		const badRounds = await patch({ agent: { liveCompact: { keepRounds: -1 } } });
		expect(badRounds.status).toBe(400);
	});
});
