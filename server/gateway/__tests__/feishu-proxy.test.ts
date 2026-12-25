import { expect, mock, test } from "bun:test";

let wsOptions: Record<string, unknown> = {};
const httpInstance = { defaults: {} as Record<string, unknown> };

mock.module("@larksuiteoapi/node-sdk", () => ({
	AppType: {},
	LoggerLevel: {},
	defaultHttpInstance: httpInstance,
	Client: class {
		contact = { user: { get: async () => ({}) } };
	},
	EventDispatcher: class {
		register() {
			return this;
		}
	},
	WSClient: class {
		constructor(private readonly options: { onReady: () => void }) {
			wsOptions = options as unknown as Record<string, unknown>;
		}
		async start() {
			this.options.onReady();
		}
		getConnectionStatus() {
			return { state: "connected" };
		}
		close() {}
	},
}));

const { FeishuAdapter } = await import("../platforms/feishu");
const base = { platform: "feishu", enabled: true, appId: "cli_test", appSecret: "secret" } as const;

test("requests and the event connection share the platform's proxy", async () => {
	const adapter = new FeishuAdapter({
		...base,
		proxy: { mode: "custom", url: "http://127.0.0.1:3128" },
	});
	expect(await adapter.connect()).toBe(true);
	expect(wsOptions.agent).toBeDefined();
	expect(wsOptions.agent).toBe(httpInstance.defaults.httpsAgent);
	await adapter.disconnect();
});

test("without a proxy the event connection is direct", async () => {
	const adapter = new FeishuAdapter({ ...base, proxy: { mode: "direct" } });
	expect(await adapter.connect()).toBe(true);
	expect(wsOptions).not.toHaveProperty("agent");
	await adapter.disconnect();
});
