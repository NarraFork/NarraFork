import { describe, expect, test } from "bun:test";
import type { NarraForkSettings } from "../index";
import { regularSettingsView, regularTokenDanceView } from "../regular-view";

/** Every value the regular view leaves out carries this text. */
const ADMIN_ONLY = "admin-only";
const url = (name: string) => `https://${ADMIN_ONLY}-${name}.invalid/v1`;
const proxy = { mode: "custom" as const, url: url("proxy") };
const connection = (id: string) => ({
	id,
	name: `Name ${id}`,
	prefix: `prefix-${id}`,
	defaultModel: `model-${id}`,
	apiKey: `${ADMIN_ONLY}-key-${id}`,
	baseUrl: url(id),
	proxy,
	extraHeaders: { [`X-${ADMIN_ONLY}`]: ADMIN_ONLY },
	customUserAgent: ADMIN_ONLY,
	codexAccountId: ADMIN_ONLY,
	futureField: ADMIN_ONLY,
});

const source = {
	futureSection: { value: ADMIN_ONLY },
	server: { port: 7778, host: ADMIN_ONLY, tls: { keyFile: ADMIN_ONLY, passphrase: ADMIN_ONLY } },
	paths: { defaultProjectDir: ADMIN_ONLY, extraWritableDirs: [ADMIN_ONLY] },
	auth: {
		jwtSecret: ADMIN_ONLY,
		oidcProviders: [{ id: "sso", clientSecret: ADMIN_ONLY }],
		ldap: { url: url("ldap"), bindPassword: ADMIN_ONLY },
	},
	proxy: { ...proxy, noProxyRules: [{ pattern: ADMIN_ONLY }] },
	clientFingerprint: { installationId: ADMIN_ONLY, claudeDeviceId: ADMIN_ONLY },
	codex: { proxy, extraHeaders: { Authorization: ADMIN_ONLY }, customUserAgent: ADMIN_ONLY },
	mcpServers: [
		{
			id: "mcp",
			name: ADMIN_ONLY,
			command: ADMIN_ONLY,
			args: [ADMIN_ONLY],
			env: { TOKEN: ADMIN_ONLY },
			url: url("mcp"),
			headers: { Authorization: ADMIN_ONLY },
		},
	],
	search: {
		channels: [],
		customProviders: [{ id: "s", baseUrl: url("search"), headers: { "X-Key": ADMIN_ONLY } }],
	},
	speech: { enabled: true, providers: [{ id: "v", baseUrl: url("speech"), apiKey: ADMIN_ONLY }] },
	tokendance: { apiKey: ADMIN_ONLY, disabled: false, generation: 1 },
	vnet: { enabled: true, relayToken: ADMIN_ONLY },
	update: { proxy, serverUrl: url("update") },
	remoteAccess: { coordinatorUrl: url("remote") },
	workspace: { worktreeDisposableFiles: { [ADMIN_ONLY]: [ADMIN_ONLY] } },
	devices: {
		allowPlaintextEnrollmentOnPrivateNetwork: true,
		globalDefaultDeviceId: ADMIN_ONLY,
	},
	customApiProviders: [
		{
			...connection("api"),
			protocol: "openai-responses",
			disabled: true,
			quotaSiteUrl: url("quota"),
			quotaAccessToken: ADMIN_ONLY,
			quotaUserId: ADMIN_ONLY,
		},
	],
	openaiProviders: [connection("openai")],
	anthropicProviders: [connection("anthropic")],
	geminiProviders: [{ ...connection("gemini"), apiKey: "" }],
	nugProviders: [
		{
			...connection("nug"),
			nugUsername: ADMIN_ONLY,
			nugUserId: ADMIN_ONLY,
			oauthClientSecret: ADMIN_ONLY,
			oauthCallbackUrl: url("callback"),
			egressProxyUrl: url("egress"),
		},
	],
	commandCode: {
		disabled: true,
		apiKey: ADMIN_ONLY,
		baseUrl: url("command-code"),
		proxy,
		extraHeaders: { Authorization: ADMIN_ONLY },
	},
	agent: {
		defaultModel: "prefix-openai:model-openai",
		summaryModel: "prefix-nug:model-nug",
		customModels: [{ value: "prefix-openai:own", label: "Own", futureField: ADMIN_ONLY }],
		hiddenModels: ["prefix-openai:hidden"],
		providerOrder: ["prefix-nug"],
		disabledProviders: ["codex"],
		defaultSystemPrompt: "Shared prompt",
		planReflectionAutoApprove: true,
		notificationPolicy: { allowSend: true },
		commandWhitelist: [{ pattern: "git push", enabled: true, selector: ADMIN_ONLY }],
		commandBlacklist: [{ pattern: "rm", denyPrompt: "No", selector: ADMIN_ONLY }],
		webFetchPolicy: {
			allowAll: false,
			whitelist: [{ pattern: "example.com", enabled: true }],
			blacklist: [{ pattern: "example.org", enabled: false }],
			proxy,
		},
		browserProxy: proxy,
		computerUse: { enabled: true, binaryPath: ADMIN_ONLY },
		whitelistDirs: [{ path: ADMIN_ONLY, accessLevel: "full" }],
		blacklistDirs: [{ path: ADMIN_ONLY, denyLevel: "denyAll" }],
		modelRouting: { value: ADMIN_ONLY },
		futureField: ADMIN_ONLY,
	},
} as unknown as NarraForkSettings;

describe("regular settings view", () => {
	const view = JSON.parse(JSON.stringify(regularSettingsView(source)));

	test("holds only the listed fields", () => {
		expect(JSON.stringify(view)).not.toContain(ADMIN_ONLY);
		expect(Object.keys(view).sort()).toEqual([
			"agent",
			"anthropicProviders",
			"commandCode",
			"customApiProviders",
			"devices",
			"geminiProviders",
			"nugProviders",
			"openaiProviders",
		]);
	});

	test("keeps what model lists and labels read, in the shape of the full view", () => {
		const summary = (id: string) => ({
			id,
			name: `Name ${id}`,
			prefix: `prefix-${id}`,
			defaultModel: `model-${id}`,
			apiKey: "********",
		});
		expect(view.customApiProviders).toEqual([
			{ ...summary("api"), protocol: "openai-responses", disabled: true },
		]);
		expect(view.openaiProviders).toEqual([summary("openai")]);
		expect(view.anthropicProviders).toEqual([summary("anthropic")]);
		// No key stored: the connection is not offered.
		expect(view.geminiProviders).toEqual([{ ...summary("gemini"), apiKey: "" }]);
		expect(view.nugProviders).toEqual([{ ...summary("nug"), baseUrl: "********" }]);
		expect(view.commandCode).toEqual({ disabled: true });
		expect(view.agent).toMatchObject({
			defaultModel: "prefix-openai:model-openai",
			summaryModel: "prefix-nug:model-nug",
			customModels: [{ value: "prefix-openai:own", label: "Own" }],
			hiddenModels: ["prefix-openai:hidden"],
			providerOrder: ["prefix-nug"],
			disabledProviders: ["codex"],
		});
	});

	test("keeps what the routines and devices pages show", () => {
		expect(view.agent).toMatchObject({
			defaultSystemPrompt: "Shared prompt",
			planReflectionAutoApprove: true,
			notificationPolicy: { allowSend: true },
			commandWhitelist: [{ pattern: "git push", enabled: true }],
			commandBlacklist: [{ pattern: "rm", denyPrompt: "No" }],
			webFetchPolicy: {
				allowAll: false,
				whitelist: [{ pattern: "example.com", enabled: true }],
				blacklist: [{ pattern: "example.org", enabled: false }],
			},
		});
		expect(view.devices).toEqual({ allowPlaintextEnrollmentOnPrivateNetwork: true });
	});

	test("TokenDance keeps its connection state and leaves account labels out", () => {
		const connection = regularTokenDanceView({
			connected: true,
			name: "TokenDance",
			disabled: false,
			generation: 3,
			billingInstance: "instance",
			models: [],
			unboundKeys: [{ id: "key", label: ADMIN_ONLY }],
		});
		expect(connection).toMatchObject({
			connected: true,
			name: "TokenDance",
			disabled: false,
			generation: 3,
			models: [],
		});
		expect(connection).not.toHaveProperty("unboundKeys");
	});
});
