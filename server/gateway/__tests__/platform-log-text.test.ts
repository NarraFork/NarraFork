import { afterEach, beforeEach, expect, type Mock, spyOn, test } from "bun:test";
import type TelegramBot from "node-telegram-bot-api";
import type { TelegramMessage } from "node-telegram-bot-api";
import { logger } from "../../lib/logger";
import type { ImageRef } from "../../lib/uploads";
import { gateway } from "../gateway";
import { QQBotAdapter } from "../platforms/qqbot";
import { TelegramAdapter } from "../platforms/telegram";
import type { InboundMessage, PlatformConfigUnion } from "../types";

interface GatewayTestAccess {
	convertImages(
		narratorId: string,
		images: InboundMessage["images"],
		config?: PlatformConfigUnion,
	): Promise<ImageRef[]>;
}
interface AdapterTestAccess {
	bot: Partial<TelegramBot> | null;
	handleTelegramMessage(msg: TelegramMessage): Promise<void>;
}

const TOKEN = "123456:abcdefghijklmnop";
const telegram = {
	platform: "telegram",
	enabled: true,
	token: TOKEN,
	allowedUsers: ["7"],
} as const;
const FILE_URL = `https://api.telegram.org/file/bot${TOKEN}/photos/file_1.jpg`;
const images = [{ url: FILE_URL, mediaType: "image/jpeg", filename: "photo.jpg" }];

let warn: Mock<typeof logger.warn>;
let fetchSpy: Mock<typeof fetch>;
beforeEach(() => {
	warn = spyOn(logger, "warn").mockImplementation(() => {});
	fetchSpy = spyOn(globalThis, "fetch");
});
afterEach(() => {
	warn.mockRestore();
	fetchSpy.mockRestore();
});

const convert = (config?: PlatformConfigUnion) =>
	(gateway as unknown as GatewayTestAccess).convertImages("narrator", images, config);

test.each([[{ ...telegram, allowedUsers: ["7"] }], [undefined]])(
	"a refused image download logs the host and the status",
	async (config) => {
		fetchSpy.mockImplementation(
			(async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
		);

		expect(await convert(config)).toEqual([]);
		expect(warn).toHaveBeenCalledWith("[gateway] Failed to download image", {
			url: "https://api.telegram.org",
			status: 404,
		});
		expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
	},
);

test("a failed image download logs the cause and the host", async () => {
	fetchSpy.mockImplementation((async () => {
		throw new Error(`connection reset: ${FILE_URL}`);
	}) as unknown as typeof fetch);

	expect(await convert({ ...telegram, allowedUsers: ["7"] })).toEqual([]);
	expect(warn).toHaveBeenCalledWith("[gateway] Image conversion failed", {
		error: "connection reset: https://api.telegram.org",
	});
});

test("adapter errors keep the cause and drop the request address", async () => {
	const failure = new Error(`EFATAL: 502 from https://api.telegram.org/bot${TOKEN}/getFile`);
	const reject = async () => {
		throw failure;
	};
	const adapter = new TelegramAdapter({ ...telegram, allowedUsers: ["7"] });
	const access = adapter as unknown as AdapterTestAccess;
	access.bot = { getFileLink: reject, sendMessage: reject, editMessageText: reject };
	const error = "EFATAL: 502 from https://api.telegram.org";

	const from = { id: 7, username: "ada" };
	await access.handleTelegramMessage({ from, chat: { id: 1 }, photo: [{ file_id: "p" }] });
	await access.handleTelegramMessage({
		from,
		chat: { id: 1 },
		document: { file_id: "d", mime_type: "image/png" },
	});
	expect(warn.mock.calls).toEqual([
		["[telegram] Failed to get photo file link", { error }],
		["[telegram] Failed to get document file link", { error }],
	]);

	expect(await adapter.sendAndGetId("1", "hi")).toEqual({ success: false, error });
	expect(await adapter.editMessage("1", "2", "hi")).toEqual({ success: false, error });
	await expect(adapter.send("1", "hi")).rejects.toThrow(new Error(error));
});

test("QQ media downloads log the host and the status", async () => {
	const adapter = new QQBotAdapter({
		platform: "qqbot",
		enabled: true,
		appId: "app",
		clientSecret: "client-secret",
	});
	const access = adapter as unknown as {
		ensureToken(): Promise<string>;
		downloadMedia(url: string): Promise<ArrayBuffer | null>;
	};
	access.ensureToken = async () => "access";
	const url = "https://multimedia.nt.qq.com/download?rkey=abcdef";

	fetchSpy.mockImplementation(
		(async () => new Response(null, { status: 403 })) as unknown as typeof fetch,
	);
	expect(await access.downloadMedia(url)).toBeNull();
	fetchSpy.mockImplementation((async () => {
		throw new Error(`timed out: ${url}`);
	}) as unknown as typeof fetch);
	expect(await access.downloadMedia(url)).toBeNull();

	expect(warn.mock.calls).toEqual([
		["[qqbot] Media download failed", { url: "https://multimedia.nt.qq.com", status: 403 }],
		["[qqbot] Media download error", { error: "timed out: https://multimedia.nt.qq.com" }],
	]);
});
