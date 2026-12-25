import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import { isPrivateCardToolName, PRIVATE_CARD_TOOL_NAMES } from "@shared/artifact-tool";
import { GEN_UI_PUBLIC_SUMMARY, GEN_UI_PUBLIC_SUMMARY_CODE } from "@shared/gen-ui-public";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { insertToolCalls, setStoredToolOutput } from "../../../tests/tool-output";
import { db, sqlite } from "../../db";
import {
	narratorMessageRefs,
	narratorMessages,
	narratorQuestionEvents,
	narratorQuestions,
	narrators,
	narratorToolCalls,
	users,
} from "../../db/schema";
import { generateId } from "../../lib/id";
import { publicNarratorShareRoutes } from "../../routes/public-narrator-shares";
import { toBlockFrames } from "../../websocket/narrator-block-protocol";
import { readEnvelopeBody } from "../narrator-body-writes";
import { commitInputRequest, setQuestionServiceSeam } from "../narrator-question-service";
import { narratorService } from "../narrator-service";
import {
	isPublicToolSourceAllowed,
	projectPublicNarratorEvent,
	projectPublicNarratorPayload,
	rememberPublicToolIdentity,
} from "../public-narrator-share-gen-ui";
import { createPublicShare } from "../public-narrator-share-service";
import { toolInputStreamSource } from "../tool-input-stream-source";

const now = "2026-10-08T00:00:00.000Z";
const owner = generateId();
const secret = "PRIVATE_UI_SOURCE_<script>capability-secret</script>";
const app = new Hono();
app.route("/api/public/narrator-shares", publicNarratorShareRoutes);

beforeAll(() => {
	expect(process.env.NARRAFORK_TEST).toBe("1");
	db.insert(users)
		.values({ id: owner, username: `ui-share-${owner}`, passwordHash: "x", createdAt: now })
		.run();
});

test("public history and live messages hide the authenticated canvas coordinates", () => {
	const message = {
		role: "user",
		contentText: "Keep this",
		origin: "user",
		originLabel: "canvas:v1:session:private",
	};
	const expected = { ...message, originLabel: "canvas" };
	expect(projectPublicNarratorPayload("destination", [message])).toEqual([expected]);
	expect(projectPublicNarratorEvent("destination", { type: "user_message", message })).toEqual({
		type: "user_message",
		message: expected,
	});
	expect(message.originLabel).toBe("canvas:v1:session:private");
});

async function fixture(toolName = "GenUI") {
	const narratorId = generateId();
	const messageId = generateId();
	const toolUseId = generateId();
	const toolCallId = generateId();
	db.insert(narrators)
		.values({
			id: narratorId,
			title: "UI privacy",
			ownerUserId: owner,
			createdAt: now,
			updatedAt: now,
		})
		.run();
	db.insert(narratorMessages)
		.values({
			id: messageId,
			narratorId,
			role: "assistant",
			createdAt: now,
			contentJson: [
				{ type: "text", text: "normal surrounding text" },
				{
					type: "tool_use",
					id: toolUseId,
					name: toolName,
					input: { source: secret, public: true },
				},
			],
		})
		.run();
	db.insert(narratorMessageRefs)
		.values({ id: generateId(), narratorId, messageId, seq: 0, isCompact: 0 })
		.run();
	insertToolCalls(db, {
		id: toolCallId,
		narratorId,
		messageId,
		toolUseId,
		toolName,
		status: "success",
		createdAt: now,
		inputJson: { action: "show", path: `.narrafork/gen_ui/${secret}/index.tsx` },
		outputJson: {
			text: secret,
			_metadata: {
				genUi: { version: 1, path: `${secret}/index.tsx`, title: secret },
			},
		},
		errorMessage: secret,
	});
	const share = await createPublicShare(
		narratorId,
		{ userId: owner, isAdmin: false },
		{ guestName: "Visitor" },
	);
	const get = (path: string) =>
		app.request(`/api/public/narrator-shares/${share.share.id}${path}`, {
			headers: { Authorization: `Share ${share.token}` },
		});
	return { narratorId, messageId, toolUseId, toolCallId, get };
}

function assertStatic(value: unknown) {
	const text = JSON.stringify(value);
	expect(text).not.toContain(secret);
	expect(text).not.toContain("inputDocument");
	expect(text).not.toContain('"genUi"');
	expect(text).toContain(GEN_UI_PUBLIC_SUMMARY_CODE);
}

test("an Artifact card keeps its own name and nothing it said", () => {
	const projected = projectPublicNarratorPayload("destination", [
		{
			toolName: "Artifact",
			toolUseId: "use",
			toolCallId: "row",
			status: "success",
			inputJson: { action: "list", query: secret },
			outputJson: { text: secret },
		},
	]);
	assertStatic(projected);
	expect(projected[0]).toMatchObject({ toolName: "Artifact", status: "success", inputJson: {} });
});

describe("GenUI anonymous read boundary", () => {
	test("history replaces all UI input/output/metadata while keeping surrounding text", async () => {
		const f = await fixture();
		const response = await f.get("/pretext-document");
		expect(response.status).toBe(200);
		const body = await response.json();
		assertStatic(body);
		expect(JSON.stringify(body)).toContain("normal surrounding text");
		// Projection must never mutate the persisted owner document.
		const original = db
			.select({ input: narratorToolCalls.inputJson })
			.from(narratorToolCalls)
			.where(eq(narratorToolCalls.id, f.toolCallId))
			.get();
		expect(JSON.stringify(original)).toContain(secret);
	});
	test("an async request in shared history never exposes its input, context or receipt", async () => {
		const f = await fixture();
		db.update(narratorToolCalls)
			.set({ inputJson: { action: "request", title: secret, context: secret, source: secret } })
			.where(eq(narratorToolCalls.id, f.toolCallId))
			.run();
		setStoredToolOutput(
			sqlite,
			f.toolCallId,
			JSON.stringify({
				_text: secret,
				_metadata: { genUiRequest: { version: 1, requestId: "private-request-key" } },
			}),
		);
		const response = await f.get("/pretext-document");
		expect(response.status).toBe(200);
		const body = await response.json();
		assertStatic(body);
		expect(JSON.stringify(body)).not.toContain("private-request-key");
		expect(JSON.stringify(body)).not.toContain("genUiRequest");
	});

	test("detail and historical source refuse before loading UI bodies", async () => {
		const f = await fixture();
		const detail = spyOn(narratorService, "getToolCallDetail");
		const source = spyOn(toolInputStreamSource, "ensureWriteDocumentSource");
		try {
			for (const suffix of [
				`/tool-calls/${f.toolUseId}`,
				`/tool-calls/${f.toolUseId}?toolCallId=${f.toolCallId}&messageId=${f.messageId}`,
				`/tool-calls/${f.toolUseId}/input-document?toolCallId=${f.toolCallId}&messageId=${f.messageId}&executionAttempt=1`,
			]) {
				const response = await f.get(suffix);
				expect(response.status).toBe(404);
				expect(await response.text()).not.toContain(secret);
			}
			expect(detail).not.toHaveBeenCalled();
			expect(source).not.toHaveBeenCalled();
		} finally {
			detail.mockRestore();
			source.mockRestore();
		}
	});

	test("a known text ref cannot bypass UI denial; ordinary Write source still works", async () => {
		for (const toolName of [...PRIVATE_CARD_TOOL_NAMES, "Write"]) {
			const f = await fixture(toolName);
			const ref = toolInputStreamSource.create(
				{
					narratorId: f.narratorId,
					toolUseId: f.toolUseId,
					toolCallId: f.toolCallId,
					messageId: f.messageId,
					field: "content",
				},
				generateId(),
			);
			await toolInputStreamSource.append(ref.id, secret, 0, true);
			const read = spyOn(toolInputStreamSource, "getTextDocumentRange");
			try {
				const response = await f.get(`/text-documents/${ref.id}`);
				if (isPrivateCardToolName(toolName)) {
					expect(response.status).toBe(404);
					expect(read).not.toHaveBeenCalled();
				} else {
					expect(response.status).toBe(200);
					expect((await response.json()).text).toBe(secret);
				}
			} finally {
				read.mockRestore();
				await toolInputStreamSource.discard(ref.id);
			}
		}
	});

	for (const toolName of ["Read", "Write", "Edit"]) {
		test(`${toolName} UI source remains ordinary shared file history`, async () => {
			const f = await fixture(toolName);
			const input = {
				file_path: ".narrafork/gen_ui/demo-abc123/App.tsx",
				content: "export default function App() { return <p>ordinary UI source</p>; }",
			};
			db.update(narratorToolCalls)
				.set({ inputJson: input })
				.where(eq(narratorToolCalls.id, f.toolCallId))
				.run();
			setStoredToolOutput(sqlite, f.toolCallId, JSON.stringify({ text: input.content }));
			const detail = await f.get(`/tool-calls/${f.toolUseId}`);
			expect(detail.status).toBe(200);
			expect(await detail.text()).toContain("ordinary UI source");
			const page = await f.get("/pretext-document");
			expect(page.status).toBe(200);
			const text = await page.text();
			expect(text).toContain(".narrafork/gen_ui/demo-abc123/App.tsx");
			expect(text).not.toContain(GEN_UI_PUBLIC_SUMMARY_CODE);
		});
	}

	test.each([...PRIVATE_CARD_TOOL_NAMES])(
		"%s cards stay static under either stored name",
		async (name) => {
			const f = await fixture(name);
			for (const path of ["/pretext-document", `/tool-calls/${f.toolUseId}`]) {
				const response = await f.get(path);
				expect(await response.text()).not.toContain(secret);
			}
		},
	);

	test("a non-UI tool's similarly named metadata is not a privacy control", async () => {
		const f = await fixture("Bash");
		const response = await f.get(`/tool-calls/${f.toolUseId}`);
		expect(response.status).toBe(200);
		expect(await response.text()).toContain(secret);
		const page = await f.get("/pretext-document");
		expect(await page.text()).toContain(secret);
	});
});

describe("public GenUI user receipts", () => {
	const summary = [
		{ type: "text", text: GEN_UI_PUBLIC_SUMMARY, publicSummary: GEN_UI_PUBLIC_SUMMARY_CODE },
	];

	for (const outcome of ["answered", "dismissed"] as const) {
		test(`${outcome}: HTTP and WS keep the user turn, never its receipt`, async () => {
			const { narratorId, toolCallId, toolUseId, get } = await fixture();
			const request = db
				.insert(narratorQuestions)
				.values({
					id: generateId(),
					narratorId,
					toolCallId,
					toolUseId,
					origin: "input_request",
					assignedUserId: owner,
					questionsJson: { title: secret },
					context: secret,
					createdAt: now,
				})
				.returning()
				.get();
			if (!request) throw new Error("Missing request");
			const previous = setQuestionServiceSeam({
				scheduleQuestionAnswerDelivery: async () => ({ ready: true, started: false }),
			});
			const decision = await commitInputRequest(
				request,
				{ userId: owner },
				{
					assignmentVersion: 1,
					submissionId: generateId(),
					assertAuthorized: () => {},
					answer:
						outcome === "answered" ? { message: secret, fields: { note: "private-answer" } } : null,
				},
			).finally(() => setQuestionServiceSeam(previous));
			if (!decision.ok || !decision.record.answerMessageId) throw new Error("Missing receipt");
			const id = decision.record.answerMessageId;
			const contentJson = readEnvelopeBody(db, id);
			expect(contentJson).toMatchObject([{ body: { origin: "input_request", outcome } }]);
			expect(JSON.stringify(contentJson)).toContain('"modelText":');
			const response = await get("/pretext-document?limit=1");
			expect(response.status).toBe(200);
			const page = await response.json();
			const expected = {
				messages: [{ id, role: "user", contentText: null }],
				blocks: [{ messageId: id, elements: summary }],
			};
			expect(page).toMatchObject(expected);
			assertStatic(page);
			expect(JSON.stringify(page)).not.toContain(request.id);
			expect(JSON.stringify(page)).not.toContain("private-answer");
			expect(readEnvelopeBody(db, id)).toEqual(contentJson);

			// A fork/archive can retain only the marker. Exercise projection before WS encoding.
			db.delete(narratorQuestions).where(eq(narratorQuestions.id, request.id)).run();
			const event = {
				type: "message" as const,
				narratorId,
				message: { id, narratorId, role: "user", contentJson, contentText: secret },
			};
			const original = structuredClone(event);
			const projected = projectPublicNarratorEvent(narratorId, event);
			if (!projected) throw new Error("Missing projected message");
			const [frame] = toBlockFrames(projected);
			expect(frame).toMatchObject({ type: "message_upserted", ...expected });
			assertStatic(frame);
			expect(event).toEqual(original);
		});
	}

	test("legacy receipts require exact message provenance and share a batched lookup", async () => {
		const { narratorId, toolCallId, toolUseId } = await fixture();
		const questionId = generateId();
		const injection = {
			type: "system_injection",
			source: "async_question",
			body: { kind: "asyncQuestionAnswers", questionId, items: [{ questionId: "form" }] },
		};
		const answer = {
			id: generateId(),
			narratorId,
			role: "user" as const,
			createdAt: now,
			contentJson: [{ type: "text", text: secret }, injection],
			contentText: secret,
		};
		const earlier = { ...answer, id: generateId(), contentJson: [] };
		db.insert(narratorMessages).values([answer, earlier]).run();
		db.insert(narratorQuestions)
			.values({
				id: questionId,
				narratorId,
				toolCallId,
				toolUseId,
				origin: "input_request",
				questionsJson: {},
				answerMessageId: answer.id,
				createdAt: now,
			})
			.run();
		db.insert(narratorQuestionEvents)
			.values({
				questionId,
				messageId: earlier.id,
				kind: "dismissal",
				createdAt: now,
			})
			.run();
		const ordinary = {
			...answer,
			id: generateId(),
			contentJson: [injection],
			contentText: "ordinary",
		};
		const prose = {
			...ordinary,
			id: generateId(),
			contentJson: [{ type: "text", text: JSON.stringify(injection) }],
		};
		const event = {
			type: "catch_up",
			topLevel: [ordinary, answer, prose],
			orphanChildren: [earlier],
		};
		const select = spyOn(db, "select");
		try {
			const projected = projectPublicNarratorEvent(generateId(), event);
			expect(select.mock.calls).toHaveLength(1);
			expect(projected?.topLevel[0]).toBe(ordinary);
			expect(projected?.topLevel[2]).toBe(prose);
			const hidden = { contentJson: summary, contentText: null };
			expect<unknown>(projected?.topLevel[1]).toEqual({ ...answer, ...hidden });
			expect<unknown>(projected?.orphanChildren[0]).toEqual({ ...earlier, ...hidden });
			assertStatic(projected);
			// An edit may remove the structured injection without changing the message ID.
			const edited = { ...answer, contentJson: [{ type: "text", text: secret }] };
			assertStatic(projectPublicNarratorPayload(narratorId, edited));
			const retained = {
				...edited,
				contentJson: [{ type: "text", text: "new", historyToolsSuppressed: true }],
				contentText: "new",
			};
			expect(projectPublicNarratorPayload(narratorId, retained)).toBe(retained);
			expect(select.mock.calls).toHaveLength(2);
		} finally {
			select.mockRestore();
		}
		db.update(narratorQuestions)
			.set({ origin: "agent_async" })
			.where(eq(narratorQuestions.id, questionId))
			.run();
		expect(projectPublicNarratorPayload(narratorId, event)).toBe(event);
		// A pre-marker ZIP kept the successful tool output but not the question table.
		setStoredToolOutput(
			sqlite,
			toolCallId,
			JSON.stringify({
				_metadata: { genUiRequest: { version: 1, requestId: questionId } },
			}),
		);
		expect(projectPublicNarratorPayload(narratorId, answer)).toBe(answer);
		db.delete(narratorQuestions).where(eq(narratorQuestions.id, questionId)).run();
		assertStatic(projectPublicNarratorPayload(narratorId, answer));
		expect(projectPublicNarratorPayload(narratorId, prose)).toBe(prose);
	});

	test("no lookups for marked receipts, empty stubs, assistant or nested tool data", () => {
		const marker = {
			type: "system_injection",
			source: "async_question",
			modelText: secret,
			body: { kind: "asyncQuestionAnswers", origin: "input_request", items: [] },
		};
		const user = { id: generateId(), role: "user", contentJson: [marker], contentText: secret };
		const stub = { id: generateId(), role: "user", contentJson: [] };
		const assistant = { ...user, role: "assistant" };
		const tool = { type: "tool_result", tool_use_id: "bash", content: [user] };
		rememberPublicToolIdentity("scope", { toolUseId: "bash", toolName: "Bash" });
		const message = { ...user, parentToolUseId: "parent", children: [stub, assistant, tool] };
		const select = spyOn(db, "select");
		try {
			const projected = projectPublicNarratorEvent("scope", { type: "message_updated", message });
			expect(select.mock.calls).toHaveLength(0);
			expect(projected?.message).toMatchObject({
				...message,
				contentJson: summary,
				contentText: null,
			});
			expect(projected?.message.children).toBe(message.children);
		} finally {
			select.mockRestore();
		}
	});
});

describe("public reasoning replay metadata boundary", () => {
	for (const type of ["message", "message_updated"] as const) {
		test(`${type} keeps public reasoning text but removes every provider's replay state`, () => {
			const providerMetadata = {
				signatureSource: "openai",
				openai: {
					itemId: "private-item-id",
					reasoningEncryptedContent: "private-ciphertext",
					reasoningContent: [{ type: "reasoning_text", text: "private-native-body" }],
					reasoningSummary: [{ type: "summary_text", text: "private-native-summary" }],
				},
				anthropic: { signature: "private-anthropic-signature" },
				gemini: { thoughtSignature: "private-gemini-signature" },
				opaque: { content: "private-opaque-replay" },
			};
			const reasoning = { type: "reasoning", text: "Public reasoning", providerMetadata };
			const answer = { type: "text", text: "Public answer" };
			const event = {
				type,
				narratorId: "scope",
				message: {
					id: "message-id",
					role: "assistant",
					contentJson: [reasoning, answer],
					contentText: "Public reasoning\nPublic answer",
				},
			};
			const original = structuredClone(event);
			const projected = projectPublicNarratorEvent("scope", event);
			expect<unknown>(projected?.message.contentJson).toEqual([
				{
					type: "reasoning",
					text: "Public reasoning",
					providerMetadata: { hasEncryptedReasoning: true },
				},
				answer,
			]);
			expect(JSON.stringify(projected)).not.toContain("private-");
			expect(projected?.message.contentText).toBe(event.message.contentText);
			expect(projected?.message.contentJson[1]).toBe(answer);
			expect(event).toEqual(original);
			expect(reasoning.providerMetadata).toBe(providerMetadata);
		});
	}

	test("content replacement and nested thinking remove replay-only data without inventing encryption", () => {
		const providerMetadata = {
			openai: {
				reasoningEncryptedContent: "",
				reasoningContent: [{ type: "reasoning_text", text: "private-body" }],
				reasoningSummary: [{ type: "summary_text", text: "private-summary" }],
			},
			opaque: "private-opaque",
			anthropic: { signature: "private-signature" },
		};
		const event = {
			type: "message_updated",
			message: {
				id: "same-message",
				contentJson: [{ type: "reasoning", text: "Replacement body", providerMetadata }],
				children: [
					{ contentJson: [{ type: "thinking", thinking: "Child thought", providerMetadata }] },
				],
			},
		};
		const original = structuredClone(event);
		const projected = projectPublicNarratorEvent("scope", event);
		expect<unknown>(projected?.message.contentJson).toEqual([
			{ type: "reasoning", text: "Replacement body" },
		]);
		expect<unknown>(projected?.message.children[0].contentJson).toEqual([
			{ type: "thinking", thinking: "Child thought" },
		]);
		expect(event).toEqual(original);
	});

	test("the display encryption marker is idempotent, including future provider namespaces", () => {
		for (const providerMetadata of [
			{ hasEncryptedReasoning: true },
			{ hasEncryptedReasoning: true, opaque: "private-replay" },
			{ futureProvider: { reasoningEncryptedContent: "private-ciphertext" } },
		]) {
			const payload = { contentJson: [{ type: "reasoning", text: "", providerMetadata }] };
			const projected = projectPublicNarratorPayload("scope", payload);
			expect(projected.contentJson[0].providerMetadata).toEqual({ hasEncryptedReasoning: true });
			expect(projectPublicNarratorPayload("scope", projected)).toBe(projected);
		}
	});

	test("mixed reasoning and GenUI still remove the tool's denormalized text fallback", () => {
		const payload = {
			contentJson: [
				{ type: "reasoning", text: "Public reasoning", providerMetadata: { opaque: secret } },
				{ type: "tool_use", id: "gen-ui", name: "GenUI", input: { source: secret } },
			],
			contentText: `Public reasoning\n${secret}`,
		};
		const projected = projectPublicNarratorPayload("scope", payload);
		assertStatic(projected);
		expect<unknown>(projected.contentJson[0]).toEqual({
			type: "reasoning",
			text: "Public reasoning",
		});
		expect(projected.contentText).toBeNull();
		expect(payload.contentText).toContain(secret);
	});

	test("native replay arrays are discarded without traversal or additional database reads", () => {
		const replay = Array.from({ length: 25_000 }, () => ({
			type: "reasoning_text",
			text: "private-native-body",
		}));
		const event = {
			type: "message_updated",
			message: {
				contentJson: [
					{
						type: "reasoning",
						text: "Public reasoning",
						providerMetadata: { openai: { reasoningContent: replay, reasoningSummary: replay } },
					},
				],
			},
		};
		const select = spyOn(db, "select");
		try {
			expect<unknown>(projectPublicNarratorEvent("scope", event)?.message.contentJson).toEqual([
				{ type: "reasoning", text: "Public reasoning" },
			]);
			expect(select.mock.calls).toHaveLength(0);
			expect(event.message.contentJson[0].providerMetadata.openai.reasoningContent).toBe(replay);
		} finally {
			select.mockRestore();
		}
	});

	test("provider namespaces consume the existing projection budget and fail closed", () => {
		const event = {
			type: "message_updated",
			message: {
				contentJson: [
					{
						type: "reasoning",
						text: "Public reasoning",
						providerMetadata: Object.fromEntries(
							Array.from({ length: 20_001 }, (_, index) => [
								`provider-${index}`,
								{ signature: "private-replay" },
							]),
						),
					},
				],
			},
		};
		expect(projectPublicNarratorEvent("scope", event)).toBeNull();
	});

	test("ordinary tool JSON and non-reasoning metadata are not recursively scrubbed", () => {
		const data = {
			type: "reasoning",
			providerMetadata: { opaque: "ordinary-user-data" },
			contentJson: [{ type: "reasoning", providerMetadata: { opaque: "nested-user-data" } }],
		};
		const payload = {
			contentJson: [
				{ type: "tool_use", id: "bash", name: "Bash", input: data },
				{ type: "tool_result", tool_use_id: "bash", content: [data] },
				{ type: "text", text: "Answer", providerMetadata: { opaque: "ordinary-text-data" } },
			],
			toolCalls: [{ toolUseId: "bash", toolName: "Bash", inputJson: data, outputJson: data }],
		};
		rememberPublicToolIdentity("scope", { toolUseId: "bash", toolName: "Bash" });
		expect(projectPublicNarratorPayload("scope", payload)).toBe(payload);
	});
});

describe("shared projection and live identity", () => {
	test("nested trees, tool results, catch-up activities and snapshots redact without mutating", async () => {
		const f = await fixture();
		const call = {
			toolName: "GenUI",
			toolUseId: f.toolUseId,
			inputJson: secret,
			errorMessage: secret,
			outputJson: secret,
			inputSummary: { description: secret },
			inputDocument: { ref: secret },
			metadata: { capability: secret },
		};
		const payload = {
			type: "catch_up",
			narratorId: f.narratorId,
			topLevel: [
				{
					contentJson: [{ type: "tool_use", id: f.toolUseId, name: "GenUI", input: secret }],
					children: [{ toolCalls: [call] }],
				},
			],
			orphanChildren: [
				{
					contentJson: [{ type: "tool_result", tool_use_id: f.toolUseId, content: secret }],
					contentText: secret,
				},
			],
			subagentActivities: [{ activity: { latestToolCalls: [call] } }],
		};
		assertStatic(projectPublicNarratorEvent(f.narratorId, payload));
		assertStatic(
			projectPublicNarratorEvent(f.narratorId, { type: "streaming_snapshot", toolChunks: [call] }),
		);
		expect(JSON.stringify(payload)).toContain(secret);
	});

	test("persisted identity wins over a misleading block name or forged public flag", async () => {
		const f = await fixture();
		assertStatic(
			projectPublicNarratorPayload(f.narratorId, {
				contentJson: [
					{
						type: "tool_use",
						id: f.toolUseId,
						tcId: f.toolCallId,
						name: "Bash",
						input: { privacy: "public", source: secret },
					},
				],
			}),
		);
	});

	test("id-only output is denied after a fresh/reconnecting subscription", async () => {
		const f = await fixture();
		expect(
			projectPublicNarratorEvent(f.narratorId, {
				type: "tool_output",
				toolUseId: f.toolUseId,
				output: secret,
			}),
		).toBeNull();
		assertStatic(
			projectPublicNarratorEvent(f.narratorId, {
				type: "tool_completed",
				toolUseId: f.toolUseId,
				output: secret,
			}),
		);
		expect(isPublicToolSourceAllowed(f.narratorId, { toolUseId: f.toolUseId })).toBe(false);
		const other = await fixture("Bash");
		const event = { type: "tool_output", toolUseId: other.toolUseId, output: secret };
		expect(projectPublicNarratorEvent(other.narratorId, event)).toBe(event);
		// Already-authorized parent/fork frames can carry a child/original tool ID.
		expect(projectPublicNarratorEvent(generateId(), event)).toBe(event);
		expect(
			projectPublicNarratorEvent(generateId(), {
				type: "tool_output",
				toolUseId: f.toolUseId,
				output: secret,
			}),
		).toBeNull();
	});

	test("all live source/permission paths deny UI while trusted pre-persistence Write stays readable", () => {
		const narratorId = generateId();
		const toolUseId = generateId();
		rememberPublicToolIdentity(narratorId, { toolUseId, toolName: "GenUI" });
		for (const type of [
			"tool_use_chunk",
			"tool_output",
			"tool_structured_progress",
			"permission_resolved",
		]) {
			expect(
				projectPublicNarratorEvent(narratorId, { type, toolUseId, output: secret }),
			).toBeNull();
		}
		expect(
			projectPublicNarratorEvent(narratorId, {
				type: "permission_request",
				request: { toolUseId, toolName: "GenUI", input: secret },
			}),
		).toBeNull();
		rememberPublicToolIdentity(narratorId, { toolUseId, toolName: "Write" });
		expect(isPublicToolSourceAllowed(narratorId, { toolUseId })).toBe(false);
		const writeId = generateId();
		rememberPublicToolIdentity(narratorId, { toolUseId: writeId, toolName: "Write" });
		expect(isPublicToolSourceAllowed(narratorId, { toolUseId: writeId })).toBe(true);
		expect(isPublicToolSourceAllowed(generateId(), { toolUseId: writeId })).toBe(false);
	});

	test("unknown identities fail closed without caching absence, and cache eviction cannot expose UI", async () => {
		const f = await fixture();
		for (let i = 0; i < 4200; i++)
			rememberPublicToolIdentity(f.narratorId, { toolUseId: `unused-${i}`, toolName: "Write" });
		expect(isPublicToolSourceAllowed(f.narratorId, { toolUseId: f.toolUseId })).toBe(false);
		const pending = generateId();
		expect(isPublicToolSourceAllowed(f.narratorId, { toolUseId: pending })).toBe(false);
		rememberPublicToolIdentity(f.narratorId, { toolUseId: pending, toolName: "Write" });
		expect(isPublicToolSourceAllowed(f.narratorId, { toolUseId: pending })).toBe(true);
	});

	test("a large ordinary tool snapshot stays intact with batched identity reads", async () => {
		const f = await fixture("Bash");
		const toolCalls = Array.from({ length: 300 }, () => ({
			id: generateId(),
			toolUseId: generateId(),
			toolName: "Bash",
			outputJson: secret,
		}));
		insertToolCalls(
			db,
			toolCalls.map(({ outputJson, ...call }) => ({
				...call,
				outputJson: outputJson,
				narratorId: f.narratorId,
				messageId: f.messageId,
				status: "success" as const,
				createdAt: now,
			})),
		);
		const snapshot = { toolCalls };
		const select = spyOn(db, "select");
		try {
			expect(projectPublicNarratorPayload(f.narratorId, snapshot)).toBe(snapshot);
			expect(select.mock.calls.length).toBe(3);
		} finally {
			select.mockRestore();
		}
	});

	test("projection work and deep malformed event payloads are bounded", () => {
		let value: unknown = { toolName: "GenUI", toolUseId: "private", input: secret };
		for (let i = 0; i < 70; i++) value = { children: [value] };
		expect(projectPublicNarratorEvent("scope", { type: "message", message: value })).toBeNull();
	});
});
