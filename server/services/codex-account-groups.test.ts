import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexProvider } from "../lib/agent/codex-provider";
import * as websocket from "../lib/agent/codex-websocket";
import {
	type ChatParams,
	listProviderReadiness,
	resolveProviderAndModel,
} from "../lib/agent/provider";
import { resetUnsupportedParameterMemory } from "../lib/agent/unsupported-parameter-fallback";
import { codexAccountScope } from "../lib/codex-groups";
import { __setCodexManagerForTests, CodexManager } from "../lib/codex-manager";
import { getEffectiveModelProfile } from "../lib/model-catalog";
import { captureModelOptionsSnapshot } from "../lib/model-options";
import { saveSettings, settings, usesCodexApiMode } from "../lib/settings";
import { getSourceGroupByPrefix } from "../lib/sourcing/source-groups";
import { getServiceTemplate } from "../lib/sourcing/templates";
import {
	createCodexAccountGroup,
	deleteCodexAccountGroup,
	forgetCodexGroupAccounts,
	listCodexAccountGroups,
	moveCodexAccounts,
	renameCodexAccountGroup,
} from "./codex-account-groups";

const saved = structuredClone(settings);
let home: string;
let manager: CodexManager;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "narrafork-codex-groups-"));
	const dir = join(home, ".narrafork");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "codex-credentials.json"),
		JSON.stringify(
			["work", "home", "spare"].map((id, priority) => ({
				id,
				refreshToken: `rt-${id}`,
				accessToken: `at-${id}`,
				expiresAt: Date.now() + 60 * 60_000,
				accountId: `acc-${id}`,
				email: `${id}@example.com`,
				priority,
				disabled: false,
			})),
		),
	);
	manager = new CodexManager({ homeDir: home, registerProcessHooks: false });
	__setCodexManagerForTests(manager);
});

afterEach(() => {
	__setCodexManagerForTests();
	saveSettings(structuredClone(saved));
	rmSync(home, { recursive: true, force: true });
});

const scope = (prefix: string) => codexAccountScope(settings, prefix);
const groupOf = (id: string) => listCodexAccountGroups().accounts.find((a) => a.id === id)?.groupId;

describe("Codex account groups", () => {
	test("without extra groups the built-in prefix keeps the whole pool", async () => {
		const builtin = scope("codex");
		expect(listCodexAccountGroups().groups).toEqual([]);
		expect(manager.countAvailable(builtin)).toBe(3);
		createCodexAccountGroup({ name: "A", credentialIds: ["home"] });
		expect(manager.quotaCredentialIds(builtin)).toEqual(["work", "spare"]);
	});

	test("an account is served by its own group only", async () => {
		const group = createCodexAccountGroup({ name: "Personal", credentialIds: ["home"] });
		expect(group.prefix).toBe("codex-2");
		expect(manager.quotaCredentialIds(scope("codex"))).toEqual(["work", "spare"]);
		expect(manager.quotaCredentialIds(scope("codex-2"))).toEqual(["home"]);
		for (let i = 0; i < 6; i++) {
			expect((await manager.acquireContext(`s${i}`, undefined, scope("codex-2"))).id).toBe("home");
			expect((await manager.acquireContext(`t${i}`, undefined, scope("codex"))).id).not.toBe(
				"home",
			);
		}
	});

	test("a session bound to an account that left the group gets another one", async () => {
		const first = await manager.acquireContext("narrator", undefined, scope("codex"));
		const group = createCodexAccountGroup({ name: "Moved", credentialIds: [first.id] });
		const next = await manager.acquireContext("narrator", undefined, scope("codex"));
		expect(next.id).not.toBe(first.id);
		await expect(manager.acquirePinnedContext(first.id, scope("codex"))).rejects.toThrow(
			"unavailable for replay",
		);
		expect((await manager.acquirePinnedContext(first.id, scope(group.prefix))).id).toBe(first.id);
	});

	test("never borrows another group's account", async () => {
		createCodexAccountGroup({ name: "Personal", credentialIds: ["home"] });
		// The only account fails: nothing left to fail over to, though two others are healthy.
		for (let i = 0; i < 2; i++) manager.reportFailure("home", scope("codex-2"));
		expect(manager.reportFailure("home", scope("codex-2"))).toBe(false);
		expect(manager.countAvailable(scope("codex"))).toBe(2);
		manager.setDisabled("home", true);
		await expect(manager.acquireContext("s", undefined, scope("codex-2"))).rejects.toThrow("0/1");
		// An empty group and a prefix that is no longer a group match no account at all.
		createCodexAccountGroup({ name: "Empty" });
		expect(manager.countAvailable(scope("codex-3"))).toBe(0);
		expect(manager.countAvailable(scope("deleted"))).toBe(0);
	});

	test("moves, renames and deletes", () => {
		const a = createCodexAccountGroup({ name: "A", credentialIds: ["home", "unknown"] });
		const b = createCodexAccountGroup({ name: "B", prefix: "team" });
		moveCodexAccounts(["home", "spare"], b.id);
		expect([groupOf("home"), groupOf("spare"), groupOf("work")]).toEqual([b.id, b.id, null]);
		expect(settings.codex?.groups?.find((g) => g.id === a.id)?.credentialIds).toEqual([]);
		moveCodexAccounts(["spare"], null);
		expect(groupOf("spare")).toBeNull();
		renameCodexAccountGroup(b.id, "Team");
		expect(listCodexAccountGroups().groups.map((g) => [g.name, g.prefix, g.available])).toEqual([
			["A", "codex-2", 0],
			["Team", "team", 1],
		]);
		forgetCodexGroupAccounts(["home"]);
		expect(settings.codex?.groups?.find((g) => g.id === b.id)?.credentialIds).toEqual([]);

		settings.agent.summaryModel = "team:gpt-5.5";
		settings.agent.disabledProviders = ["team"];
		moveCodexAccounts(["home"], b.id);
		deleteCodexAccountGroup(b.id);
		expect(groupOf("home")).toBeNull();
		expect(settings.agent.summaryModel).toBe("");
		expect(settings.agent.disabledProviders).toEqual([]);
		deleteCodexAccountGroup(a.id);
		expect(settings.codex?.groups).toBeUndefined();
		expect(() => deleteCodexAccountGroup(a.id)).toThrow("not found");
	});

	test("refuses a prefix that is taken", () => {
		createCodexAccountGroup({ name: "A", prefix: "team" });
		for (const prefix of ["team", "codex", "tokendance", "auto"])
			expect(() => createCodexAccountGroup({ name: "B", prefix })).toThrow("already in use");
	});

	test("the group prefix behaves like the built-in one", async () => {
		createCodexAccountGroup({ name: "Personal", prefix: "personal", credentialIds: ["home"] });
		const resolved = resolveProviderAndModel("personal:gpt-5.5");
		expect([resolved.provider, resolved.model]).toEqual(["personal", "personal:gpt-5.5"]);
		expect(usesCodexApiMode("personal")).toBe(true);
		const own = getEffectiveModelProfile("personal:gpt-5.5");
		const builtin = getEffectiveModelProfile("codex:gpt-5.5");
		expect(own.contextWindow).toBe(builtin.contextWindow);
		expect(own.reasoning).toEqual(builtin.reasoning);
		expect(captureModelOptionsSnapshot().codex).toEqual(["codex", "personal"]);

		const template = getServiceTemplate("codex");
		const view = getSourceGroupByPrefix("personal");
		if (!view) throw new Error("missing source group");
		expect(template.hasAvailableCredentials?.(view, Date.now())).toBe(true);
		expect(template.routingPreview?.(view, Date.now())?.label).toBe("home@example.com");
		manager.setDisabled("home", true);
		expect(template.hasAvailableCredentials?.(view, Date.now())).toBe(false);
		const ready = Object.fromEntries(
			(await listProviderReadiness()).map((entry) => [entry.prefix, entry.ready]),
		);
		expect([ready.codex, ready.personal]).toEqual([true, false]);
	});

	test("blank prefixes never reconnect an old model to a replacement group", () => {
		const old = createCodexAccountGroup({ name: "A", credentialIds: ["home"] });
		deleteCodexAccountGroup(old.id);
		const replacement = createCodexAccountGroup({ name: "B", credentialIds: ["work"] });
		expect(replacement.prefix).not.toBe(old.prefix);
		expect(manager.quotaCredentialIds(scope(old.prefix))).toEqual([]);
		expect(manager.quotaCredentialIds(scope(replacement.prefix))).toEqual(["work"]);
	});

	test("deletion clears only the deleted group's default and leaves manual choices available", () => {
		const a = createCodexAccountGroup({ name: "A", prefix: "codex-8" });
		settings.agent.defaultModel = "codex-8:gpt-5.5";
		deleteCodexAccountGroup(a.id);
		expect(settings.agent.defaultModel).toBe("");
		const b = createCodexAccountGroup({ name: "B", prefix: "codex-4" });
		settings.agent.defaultModel = "codex:gpt-5.5";
		deleteCodexAccountGroup(b.id);
		expect(settings.agent.defaultModel).toBe("codex:gpt-5.5");
		expect(createCodexAccountGroup({ name: "C" }).prefix).toBe("codex-9");
	});
});

describe("group changes while a request is in flight", () => {
	const realFetch = globalThis.fetch;
	let sent: (string | null)[];
	let onRefresh: (() => void) | undefined;
	let onRequest: (() => Response | undefined) | undefined;

	beforeEach(() => {
		sent = [];
		onRefresh = undefined;
		onRequest = undefined;
		spyOn(manager, "refreshUsageOnUseIfNeeded").mockResolvedValue(undefined);
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			if (String(input).endsWith("/oauth/token")) {
				onRefresh?.();
				return Response.json({ access_token: "new", refresh_token: "new-rt" });
			}
			if (String(input).endsWith("/usage")) return new Response("", { status: 503 });
			if (!String(input).endsWith("/responses")) throw new Error(`Unexpected URL: ${input}`);
			sent.push(new Headers(init?.headers).get("chatgpt-account-id"));
			return (
				onRequest?.() ??
				new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				})
			);
		}) as typeof fetch;
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
		mock.restore();
		resetUnsupportedParameterMemory();
	});

	async function chat(prefix: string, useWebSocket = false, options?: Partial<ChatParams>) {
		const provider = new CodexProvider({ prefix, useWebSocket });
		manager.setLoadBalancingMode("priority");
		for await (const _ of provider.chat({
			conversationId: "thread",
			model: `${prefix}:gpt-6.2-sol`,
			cwd: ".",
			content: "hello",
			history: [],
			tools: [],
			toolResults: [],
			signal: new AbortController().signal,
			...options,
		})) {
			/* consume */
		}
	}

	test("requests carry only the group's accounts, also when one is out of quota", async () => {
		createCodexAccountGroup({ name: "Team", prefix: "team", credentialIds: ["home", "spare"] });
		onRequest = () => {
			if (sent.at(-1) === "acc-spare") return;
			return Response.json(
				{
					error: {
						type: "usage_limit_reached",
						message: "The usage limit has been reached",
						resets_in_seconds: 3600,
					},
				},
				{ status: 429 },
			);
		};
		await chat("team");
		expect(sent).toEqual(["acc-home", "acc-spare"]);
	});
	test("a token refresh cannot bind the built-in group to an account that just left", async () => {
		(await manager.acquirePinnedContext("work")).credential.expiresAt = Date.now() - 1;
		onRefresh = () => createCodexAccountGroup({ name: "Moved", credentialIds: ["work"] });
		await chat("codex");
		expect(sent).toEqual(["acc-home"]);
	});

	test("pinned replay cannot follow its account through a token refresh", async () => {
		const { prefix } = createCodexAccountGroup({ name: "A", credentialIds: ["home", "spare"] });
		(await manager.acquirePinnedContext("home")).credential.expiresAt = Date.now() - 1;
		onRefresh = () => moveCodexAccounts(["home"], null);
		await expect(chat(prefix, false, { replay: { credentialId: "home" } })).rejects.toThrow(
			"unavailable for replay",
		);
		expect(sent).toEqual([]);
	});

	for (const moved of [true, false]) {
		test(`WS 101 usage probe: SSE fallback when moved=${moved}`, async () => {
			const { prefix } = createCodexAccountGroup({ name: "A", credentialIds: ["home"] });
			spyOn(websocket, "streamCodexResponsesWebSocket").mockImplementation(async function* () {
				throw new Error("Expected 101 status code");
			});
			spyOn(manager, "getUsage").mockImplementation(async (id) => {
				if (moved) moveCodexAccounts([id], null);
				return { plan_type: "plus", queriedAt: new Date().toISOString() };
			});
			const failure = spyOn(manager, "reportFailure");
			if (moved) await expect(chat(prefix, true)).rejects.toThrow("left group");
			else await chat(prefix, true);
			expect(sent).toEqual(moved ? [] : ["acc-home"]);
			expect(failure).not.toHaveBeenCalled();
		});
	}

	test("a service-tier HTTP retry must not resend after the account leaves", async () => {
		const { prefix } = createCodexAccountGroup({ name: "A", credentialIds: ["home"] });
		onRequest = () => {
			moveCodexAccounts(["home"], null);
			return Response.json({ detail: "Unsupported parameter: service_tier" }, { status: 400 });
		};
		const failure = spyOn(manager, "reportFailure");
		await expect(chat(prefix, false, { serviceTier: "ultrafast" })).rejects.toThrow("left group");
		expect(sent).toEqual(["acc-home"]);
		expect(failure).not.toHaveBeenCalled();
	});

	test("WebSocket rechecks membership before resending", async () => {
		const { prefix } = createCodexAccountGroup({ name: "A", credentialIds: ["home"] });
		spyOn(websocket, "streamCodexResponsesWebSocket").mockImplementation(async function* (opts) {
			opts.validateBeforeDispatch?.();
			sent.push(opts.accountId ?? null);
			moveCodexAccounts(["home"], null);
			opts.validateBeforeDispatch?.();
			sent.push(opts.accountId ?? null);
		});
		await expect(chat(prefix, true)).rejects.toThrow("left group");
		expect(sent).toEqual(["acc-home"]);
	});
});
