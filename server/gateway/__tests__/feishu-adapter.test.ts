import { beforeEach, expect, mock, test } from "bun:test";
import type { InboundMessage } from "../types";

type MessageHandler = (data: unknown) => void;
interface WsParams {
	onReady?: () => void;
	onError?: (err: Error) => void;
}

const sdk = {
	outcome: "ready" as "ready" | "error" | "invalid_app_id",
	closed: [] as unknown[],
	receive: null as MessageHandler | null,
};

mock.module("@larksuiteoapi/node-sdk", () => ({
	AppType: { SelfBuild: 0 },
	LoggerLevel: { warn: 2 },
	defaultHttpInstance: { defaults: {} },
	Client: class {
		contact = { user: { get: async () => ({}) } };
	},
	// Like the real client: `start()` resolves before the connection is made.
	WSClient: class {
		private state = "idle";
		constructor(private readonly params: WsParams) {}
		async start({ eventDispatcher }: { eventDispatcher: { receive: MessageHandler } }) {
			if (sdk.outcome === "invalid_app_id") return;
			this.state = "connecting";
			sdk.receive = eventDispatcher.receive;
			setTimeout(() => {
				if (sdk.outcome === "ready") this.params.onReady?.();
				else this.params.onError?.(new Error("code=10014, msg=app secret invalid"));
			}, 0);
		}
		getConnectionStatus() {
			return { state: this.state };
		}
		close(params: unknown) {
			sdk.closed.push(params);
		}
	},
	EventDispatcher: class {
		register(handles: Record<string, MessageHandler>) {
			return { receive: handles["im.message.receive_v1"] };
		}
	},
}));

const { FeishuAdapter } = await import("../platforms/feishu");

/** An `im.message.receive_v1` event as the SDK hands it over. */
function textEvent(openId: string, text: string) {
	return {
		schema: "2.0",
		event_id: "5e3702a84e847582be8db7fb73283c02",
		event_type: "im.message.receive_v1",
		sender: {
			sender_id: { union_id: "on_8ed6aa67826108097d9ee143816345", open_id: openId },
			sender_type: "user",
			tenant_key: "736588c9260f175e",
		},
		message: {
			message_id: "om_5ce6d572455d361153b7cb51da133945",
			create_time: "1609073151345",
			chat_id: "oc_5ce6d572455d361153b7xx51da133945",
			chat_type: "group",
			message_type: "text",
			content: JSON.stringify({ text }),
			mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" }, name: "Bot" }],
		},
	};
}

function createAdapter() {
	const received: InboundMessage[] = [];
	const adapter = new FeishuAdapter({
		platform: "feishu",
		enabled: true,
		appId: "cli_0123456789abcdef",
		appSecret: "app-secret",
		allowedUsers: ["ou_allowed"],
		proxy: { mode: "direct" },
	});
	adapter.onMessage((msg) => {
		received.push(msg);
	});
	return { adapter, received };
}

beforeEach(() => {
	sdk.outcome = "ready";
	sdk.closed = [];
	sdk.receive = null;
});

test("a listed sender's message is delivered, others are not", async () => {
	const { adapter, received } = createAdapter();
	expect(await adapter.connect()).toBe(true);

	sdk.receive?.(textEvent("ou_allowed", "@_user_1 run the tests"));
	sdk.receive?.(textEvent("ou_someone_else", "@_user_1 hello"));
	await Bun.sleep(0);

	expect(received).toHaveLength(1);
	expect(received[0]).toMatchObject({
		platform: "feishu",
		chatId: "oc_5ce6d572455d361153b7xx51da133945",
		userId: "ou_allowed",
		username: "on_8ed6aa67826108097d9ee143816345",
		text: "run the tests",
	});
	await adapter.disconnect();
});

test("disconnecting closes the event connection and ignores late events", async () => {
	const { adapter, received } = createAdapter();
	await adapter.connect();
	await adapter.disconnect();
	expect(sdk.closed).toEqual([{ force: true }]);

	sdk.receive?.(textEvent("ou_allowed", "late"));
	await Bun.sleep(0);
	expect(received).toHaveLength(0);
});

test("a refused or malformed App ID counts as not connected and keeps the cause", async () => {
	sdk.outcome = "error";
	const refused = createAdapter().adapter;
	expect(await refused.connect()).toBe(false);
	expect(refused.lastError).toBe("code=10014, msg=app secret invalid");
	await refused.disconnect();

	sdk.outcome = "invalid_app_id";
	const malformed = createAdapter().adapter;
	expect(await malformed.connect()).toBe(false);
	expect(malformed.lastError).toBe("Invalid App ID");
	await malformed.disconnect();
});
