import { describe, expect, test } from "bun:test";
import {
	GEN_UI_CARD_HEADER,
	GEN_UI_KIT_CARD_HEIGHT,
	GEN_UI_NOTICE_ROW,
} from "@shared/gen-ui-files";
import { classifyToolDetail } from "@shared/pretext-layout/tool-detail";
import { measureToolBody } from "../narrator/vlist/measure/measure-tool-call";
import { installCanvasStub } from "../narrator/vlist/measure/test-canvas-stub";
import { fileReference } from "./test-fixtures";

installCanvasStub();
describe("GenUI file preview classification", () => {
	for (const action of ["create", "show"]) {
		test(`${action} reserves one small file card, without duplicating tool input/output`, () => {
			const result = classifyToolDetail({
				toolName: "GenUI",
				toolUseId: fileReference.toolUseId,
				category: "generic",
				status: "completed",
				inputJson: { action, prefix: "demo", path: "App.tsx" },
				outputJson: "Done",
				metadata: {
					genUi: { ...fileReference, narratorId: "forged" },
					genUiKit: { state: "builtin", request: { id: "old", kind: "build", state: "pending" } },
				},
			});
			expect(result?.sections).toHaveLength(1);
			const body = result?.sections[0].body;
			expect(body).toEqual({
				kind: "gen-ui",
				file: fileReference,
				stateKey: fileReference.toolUseId,
				contentPx: GEN_UI_CARD_HEADER,
			});
			if (!body) throw new Error("Missing card");
			expect(measureToolBody(body, 360).height).toBe(28);
		});
	}
	test("only a trusted result can promote a display into a stable canvas", () => {
		const classify = (inputJson: object, metadata?: object) =>
			classifyToolDetail({
				toolName: "GenUI",
				category: "generic",
				status: "success",
				toolUseId: fileReference.toolUseId,
				toolCallId: fileReference.toolCallId,
				inputJson,
				metadata,
			})?.sections[0]?.body;
		const file = { ...fileReference, canvasId: "published" };
		for (const action of ["render", "show"]) {
			const input = { action, path: "demo", canvasId: "forged" };
			expect(classify(input, { genUi: file })).toMatchObject({
				kind: "gen-ui",
				canvasId: "published",
				file,
			});
			expect(classify(input, { genUi: fileReference })).not.toHaveProperty("canvasId");
		}
		const input = { action: "render", source: "<Text>Demo</Text>", canvasId: "forged" };
		expect(classify(input)).not.toHaveProperty("canvasId");
		expect(
			classify(input, { genUiInline: { version: 1, kit: "builtin", canvasId: "published" } }),
		).toMatchObject({ canvasId: "published" });
	});
	test("a COW card selects its visible row without rewriting the stored file reference", () => {
		const result = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: fileReference.toolUseId,
			toolCallId: "visible-copy",
			category: "generic",
			metadata: { genUi: fileReference },
		});
		expect(result?.sections[0].body).toEqual({
			kind: "gen-ui",
			file: { ...fileReference, toolCallId: "visible-copy" },
			stateKey: fileReference.toolUseId,
			contentPx: GEN_UI_CARD_HEADER,
		});
		expect(fileReference.toolCallId).toBe("call/1");
	});
	test("remote create without journal exposes a rollback warning in the special card", () => {
		const result = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: fileReference.toolUseId,
			category: "generic",
			metadata: {
				genUi: fileReference,
				fileChangeHistoryUnavailable: true,
				genUiKit: { state: "builtin", request: { id: "old", kind: "build", state: "pending" } },
			},
		});
		expect(result?.sections[0].body).toMatchObject({
			kind: "gen-ui",
			historyUnavailable: true,
			contentPx: GEN_UI_CARD_HEADER + GEN_UI_NOTICE_ROW,
		});
	});
	test("only an explicit build gets room for a multiline authorization prompt", () => {
		const request = { id: "request", kind: "build", state: "pending" };
		const body = (action: string) =>
			classifyToolDetail({
				toolName: "GenUI",
				toolUseId: "kit-call",
				category: "generic",
				status: "success",
				inputJson: { action },
				outputJson: "Kit status",
				metadata: { genUiKit: { state: "unbuilt", request } },
			})?.sections[0]?.body;
		expect(body("kit_status")?.kind).not.toBe("gen-ui");
		const confirmation = body("kit_build");
		if (!confirmation) throw new Error("Missing build confirmation");
		expect(confirmation).toMatchObject({ kind: "gen-ui", kit: { request } });
		expect(measureToolBody(confirmation, 280).height).toBe(GEN_UI_KIT_CARD_HEIGHT);
	});
	test("an inline preview can reopen the exact visible row, not just a reused provider id", () => {
		const body = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "reused",
			toolCallId: "visible-copy",
			category: "generic",
			status: "success",
			inputJson: { action: "render", source: "<Text>Demo</Text>" },
		})?.sections[0].body;
		expect(body).toMatchObject({ kind: "gen-ui", stateKey: "reused", toolCallId: "visible-copy" });
	});
	test("input requests are inert until a successful host receipt; the row never executes input source", () => {
		const input = {
			action: "request",
			title: "Plan",
			size: "md",
			source: "<Button onClick={submit()}>Go</Button>",
		};
		const project = (status: string, requestId?: string) =>
			classifyToolDetail({
				toolName: "GenUI",
				category: "generic",
				toolUseId: "use",
				toolCallId: "row",
				status,
				inputJson: input,
				metadata: { genUiRequest: { version: 1, requestId } },
			})?.sections[0]?.body;
		for (const state of ["running", "pending", "fail"])
			expect(project(state, "req")?.kind).not.toBe("gen-ui");
		expect(project("success", "../wrong")?.kind).not.toBe("gen-ui");
		const partial = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "use",
			category: "generic",
			status: "running",
			isStreaming: true,
			inputJson: { source: input.source },
		});
		expect(partial?.sections[0]?.body.kind).not.toBe("gen-ui");
		expect(project("success", "req")).toMatchObject({
			kind: "gen-ui",
			file: null,
			requestId: "req",
			stateKey: "use",
			toolCallId: "row",
			contentPx: 400,
		});
		expect(project("success", "req")).not.toHaveProperty("text");
	});
	test("a running wait: true render answers its call; a finished one does not", () => {
		const classify = (status?: string) =>
			classifyToolDetail({
				toolName: "GenUI",
				toolUseId: "form-use",
				category: "generic",
				status,
				inputJson: {
					action: "render",
					wait: true,
					source: "<Button onClick={submit()}>Go</Button>",
				},
			})?.sections[0].body;
		expect(classify("running")).toMatchObject({ kind: "gen-ui", formToolUseId: "form-use" });
		// An incomplete stream is never permission to post a waiting answer to chat.
		expect(classify()).toMatchObject({ formToolUseId: "form-use" });
		for (const status of ["denied", "failed", "cancelled"]) {
			expect(classify(status)).toMatchObject({ formEnded: true, file: null });
			expect(classify(status)).not.toHaveProperty("text");
		}
		expect(classify("completed")).not.toHaveProperty("formToolUseId");
		expect(classify("completed")).toMatchObject({
			formEnded: true,
			file: null,
			stateKey: "form-use",
		});
		expect(classify("completed")).not.toHaveProperty("text");
		const endedFile = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "form-use",
			toolCallId: "row1",
			category: "generic",
			status: "success",
			inputJson: { action: "render", path: "prototype", wait: true },
			metadata: { genUi: fileReference, genUiForm: { version: 1, status: "timeout" } },
		})?.sections[0].body;
		expect(endedFile).toMatchObject({ formEnded: true, file: null, toolCallId: "row1" });
		const plain = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "plain-use",
			category: "generic",
			status: "running",
			inputJson: { action: "render", source: "<Stack />" },
		})?.sections[0].body;
		expect(plain).not.toHaveProperty("formToolUseId");
	});
	test("a shown app reserves room to run in the card; a created one stays a small card", () => {
		const shownAt = "2026-10-16T19:00:00.000Z";
		const shown = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: fileReference.toolUseId,
			category: "generic",
			status: "completed",
			inputJson: { action: "show", path: "App.tsx", size: "lg" },
			metadata: { genUi: fileReference, genUiShow: { version: 1, shownAt, size: "lg" } },
		})?.sections[0].body;
		expect(shown).toMatchObject({ kind: "gen-ui", appShownAt: shownAt, contentPx: 580 });
		const created = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: fileReference.toolUseId,
			category: "generic",
			status: "completed",
			inputJson: { action: "create", prefix: "demo" },
			metadata: { genUi: fileReference },
		})?.sections[0].body;
		expect(created).not.toHaveProperty("appShownAt");
		expect(created).toHaveProperty("contentPx", GEN_UI_CARD_HEADER);
	});
	for (const display of ["link", "panel", "inline"] as const) {
		test(`host show(${display}) overrides untrusted input and reserves the actual row height`, () => {
			const shownAt = "2026-10-16T19:00:00.000Z";
			const body = classifyToolDetail({
				toolName: "GenUI",
				toolUseId: fileReference.toolUseId,
				toolCallId: "visible-copy",
				category: "generic",
				status: "success",
				inputJson: { action: "show", path: "demo", display: "inline" },
				metadata: {
					genUi: fileReference,
					genUiShow: { version: 1, shownAt, display, size: "lg" },
					// Old results carried a passive prompt. It must not reserve a blank row.
					genUiKit: { state: "stale", request: { id: "old", kind: "update", state: "pending" } },
				},
			})?.sections[0].body;
			expect(body).toMatchObject({
				kind: "gen-ui",
				display,
				appShownAt: shownAt,
				file: { toolCallId: "visible-copy" },
			});
			if (!body) throw new Error("Missing show receipt");
			expect(body).not.toHaveProperty("kit");
			expect(measureToolBody(body, 360).height).toBe(display === "inline" ? 580 : 28);
		});
	}
	test("legacy render(path) still runs inline after the live stream ends", () => {
		const body = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "use",
			toolCallId: "call",
			category: "generic",
			status: "success",
			inputJson: { action: "render", path: "demo" },
		})?.sections[0].body;
		expect(body).toMatchObject({ kind: "gen-ui", display: "inline", contentPx: 400 });
	});
	test("public summaries never carry a private file reference", () => {
		const result = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "public",
			category: "generic",
			publicSummary: "GEN_UI_PRIVATE",
			metadata: { genUi: fileReference },
		});
		expect(result?.sections[0].body).toEqual({
			kind: "gen-ui",
			file: null,
			publicSummary: true,
		});
	});
	for (const status of ["completed", "error"]) {
		test(`inspect ${status} keeps diagnostics and private screenshots in ordinary media sections`, () => {
			const result = classifyToolDetail({
				toolName: "GenUI",
				toolUseId: "inspect-use",
				category: "generic",
				status,
				inputJson: { action: "inspect" },
				outputJson: {
					_text: "Runtime diagnostics: component failed",
					_images: [
						{ imageId: "shot-1", mediaType: "image/png", uploadNarratorId: "origin" },
						{ imageId: "shot-2", mediaType: "image/png", uploadNarratorId: "origin" },
					],
				},
				metadata: { genUiInspection: { previewUrl: "https://untrusted.invalid/shot.png" } },
			});
			expect(result?.sections).toHaveLength(3);
			expect(result?.sections[0].body).toMatchObject({
				kind: "capped",
				text: "Runtime diagnostics: component failed",
			});
			for (const [index, part] of (result?.sections.slice(1) ?? []).entries()) {
				expect(part.body).toMatchObject({
					kind: "capped",
					cap: "media",
					format: "media",
					source: `output._images.${index}`,
					media: { imageId: `shot-${index + 1}`, uploadNarratorId: "origin" },
				});
				expect(part.body).not.toHaveProperty("media.previewUrl");
				expect(measureToolBody(part.body, 360).height).toBeGreaterThan(0);
			}
		});
	}
	test("inspect metadata and transient bytes never become upload capabilities", () => {
		const result = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "inspect-use",
			category: "generic",
			inputJson: { action: "inspect" },
			outputJson: {
				_text: "No screenshot available",
				_images: [null, {}, { imageId: "inline", mediaType: "image/png", data: "bytes" }],
			},
			metadata: { genUiInspection: { imageId: "forged", uploadNarratorId: "private" } },
		});
		expect(result?.sections).toHaveLength(1);
		expect(result?.sections[0].body).toMatchObject({ text: "No screenshot available" });
	});
	test("inspect public summaries suppress screenshots and private diagnostics", () => {
		const result = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "inspect-use",
			category: "generic",
			publicSummary: "GEN_UI_PRIVATE",
			inputJson: { action: "inspect" },
			outputJson: {
				_text: "private diagnostics",
				_images: [{ imageId: "secret", mediaType: "image/png", uploadNarratorId: "owner" }],
			},
		});
		expect(result?.sections).toHaveLength(1);
		expect(result?.sections[0].body).toEqual({ kind: "gen-ui", file: null, publicSummary: true });
	});
	test("legacy metadata is unavailable, not a compatibility document", () => {
		const result = classifyToolDetail({
			toolName: "GenUI",
			toolUseId: "old",
			category: "generic",
			status: "completed",
			metadata: { genUi: { uiId: "old", revision: "r1" } },
		});
		expect(result?.sections[0].body).toEqual({ kind: "gen-ui", file: null });
	});
	test("incomplete input cannot become a file capability and ordinary Read stays ordinary", () => {
		expect(
			classifyToolDetail({
				toolName: "GenUI",
				toolUseId: "pending",
				category: "generic",
				status: "running",
				inputJson: { genUi: fileReference },
			}),
		).toBeNull();
		const read = classifyToolDetail({
			toolName: "Read",
			toolUseId: "read",
			category: "read",
			status: "completed",
			inputJson: { file_path: ".narrafork/gen_ui/demo-123/App.tsx" },
			outputJson: "export default function App() { return null; }",
		});
		expect(read?.sections.some((part) => part.body.kind === "gen-ui")).toBe(false);
	});
});
