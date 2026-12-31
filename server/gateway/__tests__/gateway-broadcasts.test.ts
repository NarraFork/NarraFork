import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { eventBus } from "../../lib/event-bus";
import type { NarratorServerMessage } from "../../websocket/narrator-ws-types";
import * as configModule from "../config";
import { gateway } from "../gateway";
import type { PlatformAdapter, PlatformConfigUnion } from "../types";

/** Records what a chat ends up showing: an edit replaces the message it edits. */
class RecordingAdapter implements PlatformAdapter {
	readonly maxMessageLength = 4000;
	readonly chat: string[] = [];
	hold: Promise<void> | undefined;
	private readonly positions = new Map<string, number>();

	constructor(
		readonly platform: PlatformAdapter["platform"],
		readonly supportsEdit: boolean,
	) {}
	async connect() {
		return true;
	}
	async disconnect() {}
	async send(_chatId: string, text: string) {
		await this.hold;
		this.chat.push(text);
	}
	async sendAndGetId(_chatId: string, text: string) {
		const messageId = `m${this.chat.push(text)}`;
		this.positions.set(messageId, this.chat.length - 1);
		return { success: true, messageId };
	}
	async editMessage(_chatId: string, messageId: string, text: string) {
		this.chat[this.positions.get(messageId) as number] = text;
		return { success: true };
	}
	async sendTyping() {}
	onMessage() {}
}

interface GatewayAccess {
	createAdapter(config: PlatformConfigUnion): Promise<PlatformAdapter | null>;
	findMappingByNarrator(narratorId: string): Promise<unknown>;
	resolveLocaleForAppUser(userId: string | null): Promise<string>;
	isTeamSession(narratorId: string): boolean;
	setupStreamConsumer(narratorId: string, adapter: PlatformAdapter, chatId: string): void;
	trackWork(run: () => Promise<void>): Promise<void>;
	pendingWork: Set<Promise<void>>;
}
const access = gateway as unknown as GatewayAccess;

let adapters: Record<"telegram" | "discord", RecordingAdapter>;
const spies = [
	spyOn(configModule, "loadGatewayConfig").mockImplementation(async () => ({
		enabled: true,
		rateLimitPerMinute: 0,
		streaming: true,
		platforms: [
			{ platform: "telegram", enabled: true, token: "123456:abcdefghijklmnop" },
			{ platform: "discord", enabled: true, token: "discord-token" },
		],
	})),
	spyOn(access, "createAdapter").mockImplementation(
		async ({ platform }) => adapters[platform as "telegram" | "discord"],
	),
	// "streaming" is bound to Telegram, "plain" to Discord, any other narrator to no chat.
	spyOn(access, "findMappingByNarrator").mockImplementation(async (narratorId) =>
		narratorId === "streaming" || narratorId === "plain"
			? {
					platform: narratorId === "streaming" ? "telegram" : "discord",
					chatId: "chat",
					appUserId: null,
				}
			: undefined,
	),
	spyOn(access, "resolveLocaleForAppUser").mockImplementation(async () => "en"),
	spyOn(access, "isTeamSession").mockReturnValue(false),
];
const tasks = spyOn(access, "trackWork");

beforeEach(async () => {
	adapters = {
		telegram: new RecordingAdapter("telegram", true),
		discord: new RecordingAdapter("discord", false),
	};
	await gateway.start();
	tasks.mockClear();
});
afterEach(() => gateway.stop());
afterAll(() => {
	for (const spy of [...spies, tasks]) spy.mockRestore();
});

const emit = (message: { type: string; [key: string]: unknown }, narratorId = "streaming") =>
	eventBus.emit({
		type: "narrator:message_broadcast",
		narratorId,
		message: { ...message, narratorId } as unknown as NarratorServerMessage,
	});
const text = (value: string) => ({
	type: "stream_event",
	event: { type: "content_block_delta", delta: { type: "text_delta", text: value } },
});
const saved = (role: string, contentText: string) => ({
	type: "message",
	message: { role, contentText },
});
const settle = async () => {
	while (access.pendingWork.size) await Promise.all([...access.pendingWork]);
};

test("broadcasts no chat is told about never become tasks", async () => {
	emit(text("no chat follows this narrator"), "elsewhere");
	emit(text("bound, but this turn did not come from the chat"));
	access.setupStreamConsumer("streaming", adapters.telegram, "chat");
	emit({ type: "stream_event", event: { type: "message_start" } });
	emit({
		type: "stream_event",
		event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "{" } },
	});
	emit({ type: "tool_output", toolUseId: "t", output: "line" }, "plain");
	emit({ type: "message_updated", message: {} }, "plain");
	emit(saved("user", "a question"), "plain");
	emit(saved("assistant", "  "), "plain");
	expect(tasks).not.toHaveBeenCalled();
	expect(access.pendingWork.size).toBe(0);
	expect(adapters.discord.chat).toEqual([]);
});

test("streamed text and tool notices reach the chat complete and in order", async () => {
	access.setupStreamConsumer("streaming", adapters.telegram, "chat");
	// All in one go: the tool call must not overtake the text before it.
	emit(text("Reading "));
	emit(text("the file."));
	emit({ type: "tool_started", toolUseId: "t", toolName: "Read", input: { file_path: "/a" } });
	await settle();
	await Bun.sleep(1); // The finished segment is sent.
	emit(text("Do"));
	emit(text("ne."));
	emit({ type: "tool_completed", toolUseId: "t", toolName: "Read", status: "success" });
	await settle();
	eventBus.emit({ type: "narrator:status_changed", narratorId: "streaming", status: "idle" });
	await settle();
	const { chat } = adapters.telegram;
	const replies = chat.filter((line) => /Reading|Done/.test(line));
	expect(replies).toEqual(["Reading the file.", "Done."]);
	expect(chat).toHaveLength(4);
});

test("a platform without editing gets saved assistant messages, tools and permission requests", async () => {
	emit(saved("assistant", "First answer"), "plain");
	emit({ type: "tool_started", toolUseId: "t", toolName: "Read", input: {} }, "plain");
	emit(
		{ type: "permission_request", request: { id: "req1", toolName: "Bash", inputJson: {} } },
		"plain",
	);
	emit(saved("assistant", "Second answer"), "plain");
	await settle();
	const { chat } = adapters.discord;
	expect(chat).toHaveLength(4);
	expect(chat.filter((line) => line.includes("answer"))).toEqual(["First answer", "Second answer"]);
	expect(chat.filter((line) => line.includes("[perm:req1]"))).toHaveLength(1);
});

test("a restart delivers each broadcast once, and stopping waits for what is being sent", async () => {
	await gateway.reload();
	await gateway.reload();
	emit(saved("assistant", "once"), "plain");
	await settle();
	expect(adapters.discord.chat).toEqual(["once"]);

	let release = () => {};
	adapters.discord.hold = new Promise((resolve) => {
		release = resolve;
	});
	emit(saved("assistant", "in flight"), "plain");
	let stopped = false;
	const stopping = gateway.stop().then(() => {
		stopped = true;
	});
	await Bun.sleep(5);
	emit(saved("assistant", "too late"), "plain");
	expect(stopped).toBe(false);
	release();
	await stopping;
	expect(adapters.discord.chat).toEqual(["once", "in flight"]);
});
