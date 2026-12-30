import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeToolOutput } from "@shared/agent-protocol/tool-output";
import type { SideCarOmittedMedia } from "@shared/sidecar-body";
import { setUploadsDirForTests } from "../../uploads";
import { buildAdapterHistory } from "../history-build";
import { OpenAIProvider } from "../openai-provider";
import {
	encodedPayloadLengths,
	listProjectedMedia,
	MEDIA_OMITTED_SOURCE,
	omittedMediaOf,
	type ProjectedMedia,
	selectMediaToOmit,
} from "../projection/omitted-media";
import type { DbMessage } from "../provider";

const OWNER = "omitted-owner";
let uploads = "";

beforeEach(() => {
	uploads = mkdtempSync(join(tmpdir(), "narrafork-omitted-media-"));
	mkdirSync(join(uploads, OWNER));
	setUploadsDirForTests(uploads);
});
afterEach(() => {
	setUploadsDirForTests(null);
	rmSync(uploads, { recursive: true, force: true });
});

/** A PNG header and `size` bytes in all, so each image has its own length on the wire. */
function saveImage(imageId: string, size: number): string {
	const bytes = Buffer.alloc(size, imageId);
	Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ", "base64").copy(bytes);
	writeFileSync(join(uploads, OWNER, `${imageId}.png`), bytes);
	return bytes.toString("base64");
}

function row(id: string, role: DbMessage["role"], extra: Partial<DbMessage>): DbMessage {
	return {
		id,
		narratorId: OWNER,
		role,
		contentJson: [],
		contentText: null,
		parentToolUseId: null,
		messageUuid: null,
		toolCalls: [],
		...extra,
	};
}
const userImage = (id: string, imageId: string, text = "look") =>
	row(id, "user", {
		contentText: text,
		contentJson: [
			{ type: "text", text },
			{ type: "image", imageId, filename: `${imageId}.png`, mediaType: "image/png" },
		],
	});
const readImage = (id: string, imageId: string) =>
	row(id, "assistant", {
		contentJson: [{ type: "tool_use", id: `call-${id}`, name: "Read", input: {} }],
		toolCalls: [
			{
				toolUseId: `call-${id}`,
				toolName: "Read",
				inputJson: { file_path: `/work/${imageId}.png` },
				outputJson: encodeToolOutput(`[Image: ${imageId}]`, {
					images: [{ imageId, mediaType: "image/png", uploadNarratorId: OWNER }],
				}),
				status: "success",
			},
		],
	});
const notice = (id: string, items: SideCarOmittedMedia[], role: DbMessage["role"] = "sys") =>
	row(id, role, {
		contentText: "left out",
		contentJson: [
			{
				type: "system_injection",
				source: MEDIA_OMITTED_SOURCE,
				modelText: "left out",
				body: { kind: "mediaOmitted", items },
			},
		],
	});

function provider(toolResultImages: "off" | "inline" = "inline"): OpenAIProvider {
	return new OpenAIProvider({
		id: "omitted",
		name: "omitted",
		prefix: "omitted",
		apiKey: "k",
		baseUrl: "https://api.invalid/v1",
		apiMode: "completions",
		toolResultImages,
	} as never);
}
const build = async (rows: DbMessage[], adapter = provider()) =>
	(
		await buildAdapterHistory(
			adapter,
			rows,
			{ provider: "omitted", model: "m" },
			{ narratorId: OWNER },
		)
	).history;

describe("media left out of requests", () => {
	test("a notice replaces exactly the media it names, and later requests repeat the bytes", async () => {
		const first = saveImage("first", 300);
		const second = saveImage("second", 330);
		const third = saveImage("third", 360);
		const rows = [
			userImage("u1", "first"),
			readImage("a1", "second"),
			readImage("a2", "third"),
			notice("n1", [
				{ id: "first", type: "image" },
				{ id: "second", type: "image" },
			]),
		];
		const history = await build(rows);
		const wire = JSON.stringify(history);
		expect(wire).not.toContain(first);
		expect(wire).not.toContain(second);
		expect(wire).toContain(third);
		expect(wire).toContain("No longer attached");
		expect(wire).toContain('image \\"first.png\\"');
		expect(wire).toContain("Run the call again if you need them.");
		// Stored rows are untouched, and what was sent stays a prefix of what comes next.
		expect(rows[0].contentJson).toHaveLength(2);
		const later = await build([...rows, row("u2", "user", { contentText: "go on" })]);
		expect(JSON.stringify(later.slice(0, history.length))).toBe(wire);
	});

	test("without the notice (reverted, compacted away) the media is sent again", async () => {
		const image = saveImage("back", 300);
		expect(JSON.stringify(await build([userImage("u1", "back")]))).toContain(image);
	});

	test("tells the model when it never received the media", async () => {
		saveImage("tail", 300);
		saveImage("read", 330);
		const wire = JSON.stringify(
			await build([
				readImage("a1", "read"),
				userImage("u1", "tail"),
				notice("n1", [
					{ id: "tail", type: "image", undelivered: true },
					{ id: "read", type: "image", undelivered: true },
				]),
			]),
		);
		expect(wire).toContain("Not delivered to you");
		expect(wire).toContain("were not delivered to you");
	});

	test("only host rows can leave media out", () => {
		const items: SideCarOmittedMedia[] = [{ id: "x", type: "image" }];
		expect([...omittedMediaOf([notice("n", items)]).keys()]).toEqual(["x"]);
		expect(omittedMediaOf([notice("n", items, "user")]).size).toBe(0);
	});

	test("lists what the request carries, oldest first, with what the model has not seen", async () => {
		saveImage("gone", 300);
		saveImage("old", 330);
		saveImage("tool", 360);
		saveImage("tail", 390);
		const rows = [
			userImage("u0", "gone"),
			userImage("u1", "old"),
			notice("n1", [{ id: "gone", type: "image" }]),
			readImage("a1", "tool"),
			userImage("u2", "tail"),
		];
		const list = async (adapter?: OpenAIProvider) =>
			listProjectedMedia(rows, OWNER, encodedPayloadLengths(await build(rows, adapter)));
		expect(await list()).toEqual([
			{ id: "old", type: "image", name: "old.png", bytes: 440 },
			{ id: "tool", type: "image", name: "Read: tool.png", undelivered: true, bytes: 480 },
			{ id: "tail", type: "image", name: "tail.png", undelivered: true, bytes: 520 },
		]);
		// A protocol that does not send tool images has nothing to gain from leaving them out.
		expect((await list(provider("off"))).map((item) => item.id)).toEqual(["old", "tail"]);
	});

	test("takes the oldest half, delivered media first, until nothing is left", () => {
		const media = (ids: string, undelivered = false): ProjectedMedia[] =>
			[...ids].map((id) => ({
				id,
				type: "image",
				bytes: 100,
				...(undelivered ? { undelivered } : {}),
			}));
		const picked = (list: ProjectedMedia[]) => selectMediaToOmit(list).map((item) => item.id);
		expect(picked(media("abcde"))).toEqual(["a", "b", "c"]);
		expect(picked([...media("a"), ...media("bcde", true)])).toEqual(["a"]);
		expect(picked(media("bcde", true))).toEqual(["b", "c"]);
		expect(picked(media("e", true))).toEqual(["e"]);
		expect(picked([])).toEqual([]);
	});
});
