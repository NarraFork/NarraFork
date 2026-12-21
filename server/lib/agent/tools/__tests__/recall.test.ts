import { beforeEach, expect, mock, test } from "bun:test";
import { z } from "zod/v4";
import {
	RECALL_CONVERSATION_SORTS,
	RECALL_SEARCH_SORTS,
	type RecallMessagePage,
} from "../../../recall-contract";
import { sanitizeGeminiSchema } from "../../gemini-tool-schema";
import {
	ensureNonEmptySchema,
	resolveToolJsonSchema,
} from "../../tool-registry";
import type { ToolResult } from "../../types";
import { recallParameters, recallToolParameters } from "../recall-schema";

const hit = (id: string, createdAt = "2026-01-01T00:00:00.000Z") => ({
	messageId: id,
	narratorId: "self",
	narratorTitle: "Self",
	role: "user",
	origin: "user",
	createdAt,
	snippet: `saved ${id}`,
});
let hits = [hit("message")];
const search = mock(async (_input: Record<string, unknown>) => hits);
const conversation = mock(async (_input: Record<string, unknown>) => ({
	narrator: { id: "self", title: "Self", model: "model" },
	messageMissing: false,
	rows: [
		{
			id: "message",
			role: "user",
			origin: "user",
			content_text: "Original request",
			truncated: true,
			created_at: "2026-01-01",
			seq: 10,
		},
	],
	tools: [],
	pagination: {
		hasOlder: true,
		hasNewer: true,
		olderCursor: { seq: 10, messageId: "message" },
		newerCursor: { seq: 10, messageId: "message" },
	},
}));
let body: RecallMessagePage | null;
const message = mock(async (_input: Record<string, unknown>) => body);
let toolResult: ToolResult | null;
const tool = mock(async (_input: Record<string, unknown>) => toolResult);
mock.module("../../../../services/search/backend", () => ({
	searchStore: { searchRecallMessages: search },
}));
mock.module("../../../../services/search/recall-store", () => ({
	recallConversation: conversation,
	recallMessage: message,
	recallToolCallPage: tool,
}));
type Authority =
	| { principal: { userId: string; isAdmin: boolean } }
	| { denied: string };
const authority = mock(
	async (_scope: Record<string, unknown>): Promise<Authority> => ({
		principal: { userId: "alice", isAdmin: false },
	}),
);
mock.module("../../../../services/search/recall-authority", () => ({
	resolveRecallAuthority: authority,
}));
const listConversations = mock(
	async (
		_input: Record<string, unknown>,
		_principal: Record<string, unknown>,
	) => [
		{
			narratorId: "sub",
			title: "Sub",
			createdAt: "2026-01-01",
			activityAt: "2026-01-02",
			lastMessageAt: null,
			messageCount: 0,
			status: "idle",
			type: "subagent",
			subagentType: "explore",
		},
	],
);
mock.module("../../../../services/search/recall-conversations", () => ({
	listRecallConversations: listConversations,
}));
const { recallTool } = await import("../recall");
function run(
	input: Record<string, unknown>,
	signal = new AbortController().signal,
) {
	return recallTool.execute(input, { narratorId: "self", signal } as never);
}

beforeEach(() => {
	for (const fn of [
		search,
		conversation,
		message,
		tool,
		authority,
		listConversations,
	])
		fn.mockClear();
	authority.mockImplementation(async () => ({
		principal: { userId: "alice", isAdmin: false },
	}));
	hits = [hit("message")];
	search.mockImplementation(async () => hits);
	body = {
		messageId: "message",
		narratorId: "self",
		narratorTitle: "Self",
		seq: 10,
		bodyRevision: 2,
		role: "user",
		origin: "user",
		createdAt: "2026-01-01",
		text: "\u{1F600}中文",
		offset: 8,
		totalChars: 15,
		hasMore: true,
		nextOffset: 11,
		omittedBlocks: ["image"],
	};
	toolResult = {
		output: "Stored answers. permissionDecidedBy=reflection",
		title: "AskUserQuestion",
		metadata: {
			toolUseId: "use",
			toolName: "AskUserQuestion",
			narratorId: "other",
			permissionDecidedBy: "reflection",
			pages: {
				input: { hasMore: true, nextOffset: 8 },
				output: { hasMore: false, nextOffset: null },
			},
		},
	};
});

test("provider entry fits one short instruction and no required selector", () => {
	const schema = resolveToolJsonSchema(recallTool);
	const fields = Object.keys(schema.properties as object);
	const description = recallTool.description;
	const size = description.length + JSON.stringify(schema).length;
	console.info("Recall declaration (characters):", {
		fields: fields.length,
		description: description.length,
		total: size,
	});
	expect(fields.slice(0, 3)).toEqual(["query", "message_id", "limit"]);
	expect(fields.length).toBeLessThanOrEqual(9);
	expect(description.length).toBeLessThanOrEqual(250);
	// Count the complete wire declaration, including the actual option enums.
	expect(size).toBeLessThanOrEqual(2300);
	for (const declaration of [schema, sanitizeGeminiSchema(schema)]) {
		const properties = declaration.properties as Record<
			string,
			Record<string, unknown>
		>;
		expect(properties.options.type).toBe("object");
		expect(properties.options.properties).toBeDefined();
		expect(properties.options.description).toContain("sender_kinds");
		expect(JSON.stringify(declaration)).not.toMatch(
			/conversation_cursor|tool_call_cursor|only_with_tools|"origins"|"roles"|"group_by"/,
		);
		// The public examples, not the hidden field definitions, must be enough for routine calls.
		const visible = String(properties.options.description)
			.split("\n")
			.map((line) => JSON.parse(line.slice(line.indexOf("{"))));
		expect(visible).toEqual([
			{ sender_kinds: ["human"], time_range: "7d" },
			{ sort: "oldest" },
			{ direction: "newer" },
			{ title: "layout" },
			{ tool_names: ["Edit"], tool_statuses: ["fail"], path: "src/" },
		]);
		const [people, oldest, fromStart, byTitle, failedEdits] = visible;
		for (const input of [
			{ query: "layout", options: { ...people, ...oldest } },
			{ options: fromStart },
			{ action: "read_message", message_id: "original" },
			{
				action: "list_conversations",
				scope: "project",
				all_narrators: true,
				options: byTitle,
			},
			{ action: "list_tool_calls", options: failedEdits },
			{ action: "read_tool_call", tool_call_id: "tool-id" },
		])
			expect(recallToolParameters.parse(input).action).not.toBe("help");
	}
	expect(schema).not.toHaveProperty("required");
	expect(ensureNonEmptySchema(schema).required).toEqual(["confirm"]);
	for (const args of [
		{},
		{ query: "通知中心" },
		{ message_id: "abc" },
		{ confirm: true, query: "example" },
	]) {
		expect(recallTool.parameters.parse(args)).toMatchObject({
			action: "dialogue",
		});
	}
});

type EnumField = { type: string; enum?: string[]; items?: { enum?: string[] } };
const validationFields = z.toJSONSchema(recallParameters).properties as Record<
	string,
	EnumField
>;

test("directly advertised enums preserve every accepted value and the scalar/array distinction", () => {
	const wire = resolveToolJsonSchema(recallTool);
	for (const declaration of [wire, sanitizeGeminiSchema(wire)]) {
		const root = declaration.properties as Record<string, EnumField> & {
			options: { properties: Record<string, EnumField> };
		};
		const filters = root.options.properties;
		for (const key of [
			"action",
			"scope",
			"sender_kinds",
			"sort",
			"direction",
			"tool_statuses",
			"part",
		]) {
			const actual = root[key] ?? filters[key];
			const expected = validationFields[key];
			expect(actual.type, key).toBe(expected.type);
			const choices = expected.items?.enum ?? expected.enum;
			expect(choices?.length, key).toBeGreaterThan(1);
			if (expected.type === "array") {
				expect(actual.items?.enum, key).toEqual(choices);
				expect(actual.enum).toBeUndefined();
			} else expect(actual.enum, key).toEqual(choices);
		}
		for (const key of ["time_range", "title", "tool_names", "path"])
			expect(filters[key].type).toBe(validationFields[key].type);
	}
});

test("each help page lists the exact choices for that action, including infrequent filters", async () => {
	for (const [action, keys] of Object.entries({
		dialogue: ["sender_kinds", "sort", "direction"],
		read_conversation: ["sender_kinds", "roles", "origins", "direction"],
		search: ["sender_kinds", "roles", "origins", "group_by", "sort"],
		list_conversations: ["sort"],
		list_tool_calls: ["tool_statuses"],
		read_tool_call: ["part"],
	})) {
		const { output } = await run({ action: "help", query: action });
		if (action === "list_conversations") {
			for (const value of validationFields.scope.enum ?? [])
				expect(output).toContain(`"${value}"`);
		}
		for (const key of keys) {
			const line =
				output.split("\n").find((s) => s.startsWith(`options.${key}: `)) ?? "";
			const field = validationFields[key];
			const choices = field.enum ?? field.items?.enum ?? [];
			const applicable =
				key !== "sort"
					? choices
					: action === "list_conversations"
						? [...RECALL_CONVERSATION_SORTS]
						: [...RECALL_SEARCH_SORTS];
			expect(
				choices.filter((v) => new RegExp(`\\b${v}\\b`).test(line)),
				`${action}: ${line}`,
			).toEqual(applicable);
		}
	}
	for (const sort of [...RECALL_SEARCH_SORTS, ...RECALL_CONVERSATION_SORTS]) {
		for (const input of [
			{ query: "layout" },
			{ action: "search", query: "layout" },
			{ action: "list_conversations", all_narrators: true },
		]) {
			expect(
				recallToolParameters.safeParse({ ...input, options: { sort } }).success,
			).toBe(
				input.action === "list_conversations"
					? RECALL_CONVERSATION_SORTS.some((value) => value === sort)
					: RECALL_SEARCH_SORTS.some((value) => value === sort),
			);
		}
	}
});

test("help is local, bounded and offers valid examples and only the chosen action’s options", async () => {
	const index = await run({ action: "help" });
	expect(index.isError).not.toBe(true);
	expect(index.output.length).toBeLessThan(950);
	const {
		action: { enum: actions },
	} = resolveToolJsonSchema(recallTool).properties as {
		action: { enum: string[] };
	};
	const examples = index.output.split("\n");
	const covered = [];
	for (const line of examples) {
		const invocation = recallToolParameters.parse(
			JSON.parse(line.slice(line.indexOf("{"))),
		);
		const { action } = invocation;
		covered.push(action);
		if (action === "help") continue;
		const help = await run({ action: "help", query: action });
		expect(help.isError).not.toBe(true);
		expect(help.output.split("\n")[0]).toBe(line);
		expect(help.output.length).toBeLessThan(1300);
		expect(help.output).not.toMatch(
			/undefined|page hint|proof of authorship|unverified|copy from|approval/i,
		);
	}
	expect(covered).toEqual(actions);
	const calls = await run({ action: "help", query: "list_tool_calls" });
	expect(calls.output).toContain("options.tool_statuses:");
	expect(calls.output).not.toContain("sender_kinds");
	const dialogue = await run({ action: "help", query: "dialogue" });
	expect(dialogue.output).toContain("options.sender_kinds:");
	expect(dialogue.output).not.toContain("tool_statuses");
	for (const args of [
		{ query: "constructor" },
		{ query: ["dialogue"] },
		{ narrator_id: "elsewhere" },
		{ all_narrators: true },
		{ options: { limit: 1 } },
	]) {
		expect(await run({ action: "help", ...args })).toMatchObject({
			isError: true,
		});
	}
	for (const fn of [
		search,
		conversation,
		message,
		tool,
		authority,
		listConversations,
	])
		expect(fn).not.toHaveBeenCalled();
});

test("unadvertised options remain strict and validation hints do not echo untrusted keys", async () => {
	for (const options of [
		{ privateField: "secret" },
		{ sender_kinds: "human" },
		{ sender_kinds: ["unverified"] },
		{ offset: -1 },
		{ query: "other" },
		{ action: "search" },
		{ tool_names: ["Bash"] },
	]) {
		const result = await run({ query: "topic", options });
		expect(result.isError).toBe(true);
		expect(result.output).not.toMatch(/privateField|secret/);
		expect(result.output).not.toContain('"help"');
		if (result.output.includes("Example: "))
			expect(
				recallToolParameters.parse(
					JSON.parse(result.output.split("Example: ")[1]),
				).action,
			).toBe("dialogue");
		else expect(result.output).toContain("remove it");
	}
	expect(search).not.toHaveBeenCalled();
});

test("advanced filters accept old flat calls but cannot hide scope, override arguments or widen access", async () => {
	const filters = { sender_kinds: ["human"], time_range: "7d" };
	expect(
		recallTool.parameters.parse({ query: "test", options: filters }),
	).toEqual(recallTool.parameters.parse({ query: "test", ...filters }));
	for (const input of [
		{ query: "test", message_id: "m" },
		{ query: "test", limit: 6 },
		{ query: "test", all_narrators: true },
		{ narrator_id: "other" },
		{ options: { narrator_id: "other" } },
		{ options: { all_narrators: true } },
		{ options: { action: "list_tool_calls" } },
		{ options: { scope: "subagents" } },
		{ options: filters, ...filters },
		{ confirm: false },
		{ query: "x", options: { cursor: 0 } },
	]) {
		expect(await run(input)).toMatchObject({ isError: true });
	}
	expect(search).not.toHaveBeenCalled();
	expect(conversation).not.toHaveBeenCalled();
});
test("invalid actions and inappropriate fields fail before any data access", async () => {
	for (const input of [
		{ action: "guess" },
		{ action: "search", query: "request", offset: 3 },
	]) {
		expect(await run(input)).toMatchObject({ isError: true });
	}
	expect(search).not.toHaveBeenCalled();
	expect(conversation).not.toHaveBeenCalled();
});

test("foreign IDs never widen scope without explicit cross-narrator permission", async () => {
	for (const input of [
		{ action: "search", query: "request" },
		{ action: "read_conversation" },
		{ action: "read_message", message_id: "message" },
		{ action: "read_tool_call", tool_call_id: "use" },
	])
		expect(await run({ ...input, narrator_id: "other" })).toMatchObject({
			isError: true,
		});
	for (const fn of [search, conversation, message, tool])
		expect(fn).not.toHaveBeenCalled();
});

test("listing own subagents uses live authority, a per-page recheck, and never implicit admin", async () => {
	const list = (ctx: Record<string, unknown>) =>
		recallTool.execute({ action: "list_conversations", scope: "subagents" }, {
			narratorId: "self",
			signal: new AbortController().signal,
			...ctx,
		} as never);
	const listed = await list({ userId: "alice" });
	expect(listed.isError).not.toBe(true);
	expect(listConversations.mock.calls[0]?.[1]).toEqual({
		userId: "alice",
		isAdmin: false,
	});
	expect(authority.mock.calls.map(([scope]) => scope.pageNarratorIds)).toEqual([
		undefined,
		["sub"],
	]);

	authority.mockClear();
	listConversations.mockClear();
	// A missing execution user is denied by the authority, never listed as admin.
	authority.mockImplementation(async (scope) =>
		scope.userId
			? { principal: { userId: "alice", isAdmin: false } }
			: { denied: "identity" },
	);
	expect(await list({})).toMatchObject({ isError: true });
	expect(listConversations).not.toHaveBeenCalled();

	expect(
		await list({ userId: "alice", crossRecallRestricted: true }),
	).toMatchObject({
		isError: true,
	});
	expect(listConversations).not.toHaveBeenCalled();
});

test("search forwards author, role, exact scope and UTC date bounds before limiting", async () => {
	await run({
		action: "search",
		query: "request",
		narrator_id: "other",
		all_narrators: true,
		roles: ["user"],
		origins: ["user", "unknown"],
		limit: 1,
		from: "2026-01-01",
		to: "2026-01-01",
		sort: "oldest",
	});
	expect(search.mock.calls[0]?.[0]).toMatchObject({
		narratorId: "other",
		roles: ["user"],
		origins: ["user", "unknown"],
		limit: 2,
		createdFrom: "2026-01-01T00:00:00.000Z",
		createdTo: "2026-01-01T23:59:59.999Z",
		sort: "oldest",
	});
});

test("batch alternatives share a total budget, deduplicate hits and preserve match provenance", async () => {
	search.mockImplementation(async (input) =>
		input.text === "alpha"
			? [hit("shared"), hit("alpha-only"), hit("alpha-more")]
			: [hit("shared"), hit("bravo-only"), hit("bravo-more")],
	);
	const result = await run({
		action: "search",
		query: ["alpha", "bravo", "alpha"],
		limit: 2,
	});
	const metadata = result.metadata as {
		results: { id: string; matchedQueries: string[] }[];
		hasMore: boolean;
	};
	expect(metadata.results).toHaveLength(2);
	expect(new Set(metadata.results.map((row) => row.id)).size).toBe(2);
	expect(metadata.results[0]).toMatchObject({
		id: "shared",
		matchedQueries: ["alpha", "bravo"],
	});
	expect(metadata.hasMore).toBe(true);
	expect(search).toHaveBeenCalledTimes(2);
	expect(result.output).toContain("Total result limit: 2");
});

test("batch search deduplicates queries that sanitize to the same text while preserving provenance", async () => {
	search.mockResolvedValue([hit("m1")]);
	const result = await run({
		action: "search",
		query: ["USER@", "USER", "user!"],
		limit: 5,
	});
	expect(search).toHaveBeenCalledTimes(1);
	const metadata = result.metadata as {
		results: { id: string; matchedQueries: string[] }[];
	};
	expect(metadata.results[0]).toMatchObject({
		id: "m1",
		matchedQueries: ["USER@", "USER", "user!"],
	});
});

test("search uses global scope only when explicitly requested without a target", async () => {
	await run({ action: "search", query: "request", all_narrators: true });
	expect(search.mock.calls[0]?.[0].narratorId).toBeNull();
});

test("time-sorted search returns a keyset nextCursor and forwards search_cursor", async () => {
	hits = [
		hit("m2", "2026-01-02T00:00:00.000Z"),
		hit("m1", "2026-01-01T00:00:00.000Z"),
	];
	const first = await run({
		action: "search",
		query: "request",
		sort: "newest",
		limit: 1,
	});
	expect(search.mock.calls[0]?.[0]).toMatchObject({
		limit: 2,
		sort: "newest",
		cursorPaging: true,
	});
	const metadata = first.metadata as {
		hasMore: boolean;
		nextCursor?: { createdAt: string; id: string };
	};
	expect(metadata.nextCursor).toEqual({
		createdAt: "2026-01-02T00:00:00.000Z",
		id: "m2",
	});
	expect(metadata.hasMore).toBe(true);
	expect(first.output).not.toContain("More matches exist");
	const nextLine = first.output
		.split("\n")
		.find((line) => line.startsWith("Next page: "));
	if (!nextLine) throw new Error("missing Next page line");
	const nextArgs = JSON.parse(nextLine.slice("Next page: ".length));
	expect(nextArgs).toMatchObject({
		action: "search",
		query: "request",
		sort: "newest",
		search_cursor: { createdAt: "2026-01-02T00:00:00.000Z", id: "m2" },
		limit: 1,
	});
	expect(recallParameters.safeParse(nextArgs).success).toBe(true);

	search.mockClear();
	hits = [hit("m1", "2026-01-01T00:00:00.000Z")];
	const second = await run(nextArgs);
	expect(search.mock.calls[0]?.[0]).toMatchObject({
		cursor: { createdAt: "2026-01-02T00:00:00.000Z", id: "m2" },
		limit: 2,
	});
	expect(
		(second.metadata as { nextCursor?: unknown }).nextCursor,
	).toBeUndefined();
	expect(second.output).not.toContain("Next page:");
});

test("a truncated scan returns its window edge even when the page has no hits", async () => {
	hits = Object.assign([] as typeof hits, {
		scanTruncated: true,
		nextCursor: { createdAt: "2025-12-01T00:00:00.000Z", id: "edge" },
	});
	const result = await run({
		action: "search",
		query: "request",
		sort: "oldest",
		limit: 5,
	});
	const metadata = result.metadata as {
		hasMore: boolean;
		scanTruncated?: boolean;
		nextCursor?: { createdAt: string; id: string };
	};
	expect(metadata.nextCursor).toEqual({
		createdAt: "2025-12-01T00:00:00.000Z",
		id: "edge",
	});
	expect(metadata.hasMore).toBe(true);
	expect(metadata.scanTruncated).toBe(true);
	expect(result.output).toContain("Next page: ");
	expect(result.output).not.toContain("Search bound reached");
});

test("relevance and multi-target searches stay top-K without a cursor", async () => {
	hits = [
		hit("m2", "2026-01-02T00:00:00.000Z"),
		hit("m1", "2026-01-01T00:00:00.000Z"),
	];
	const relevance = await run({ action: "search", query: "request", limit: 1 });
	expect(search.mock.calls[0]?.[0].cursorPaging).toBe(false);
	expect(
		(relevance.metadata as { hasMore: boolean; nextCursor?: unknown })
			.nextCursor,
	).toBeUndefined();
	expect((relevance.metadata as { hasMore: boolean }).hasMore).toBe(true);
	expect(relevance.output).toContain('rerun with sort "newest" or "oldest"');
	expect(relevance.output).not.toContain("Next page:");

	hits = Object.assign([hit("m2", "2026-01-02T00:00:00.000Z")], {
		scanTruncated: true,
	});
	const truncated = await run({ action: "search", query: "request", limit: 1 });
	expect(truncated.output).toContain("Search bound reached");
	expect(truncated.output).toContain('Rerun with sort "newest" or "oldest"');

	search.mockClear();
	hits = [
		hit("m2", "2026-01-02T00:00:00.000Z"),
		hit("m1", "2026-01-01T00:00:00.000Z"),
	];
	const multi = await run({
		action: "search",
		query: "request",
		narrator_ids: ["self", "other"],
		all_narrators: true,
		sort: "newest",
		limit: 1,
	});
	expect(search).toHaveBeenCalledTimes(2);
	expect(search.mock.calls[0]?.[0].cursorPaging).toBe(false);
	expect(
		(multi.metadata as { nextCursor?: unknown }).nextCursor,
	).toBeUndefined();
	expect(multi.output).not.toContain("Next page:");
});

test("Next page arguments carry an absolute time window and remain schema-valid for a foreign target", async () => {
	hits = [
		hit("m2", "2026-01-02T00:00:00.000Z"),
		hit("m1", "2026-01-01T00:00:00.000Z"),
	];
	const result = await run({
		action: "search",
		query: "request",
		narrator_id: "other",
		all_narrators: true,
		sort: "newest",
		limit: 1,
		time_range: "24h",
	});
	const nextLine = result.output
		.split("\n")
		.find((line) => line.startsWith("Next page: "));
	if (!nextLine) throw new Error("missing Next page line");
	const nextArgs = JSON.parse(nextLine.slice("Next page: ".length));
	expect(nextArgs).toMatchObject({
		action: "search",
		narrator_id: "other",
		all_narrators: true,
		sort: "newest",
		limit: 1,
	});
	expect(typeof nextArgs.from).toBe("string");
	expect(typeof nextArgs.to).toBe("string");
	expect(nextArgs.time_range).toBeUndefined();
	expect(recallParameters.safeParse(nextArgs).success).toBe(true);
	expect(search.mock.calls[0]?.[0]).toMatchObject({
		narratorId: "other",
		createdFrom: nextArgs.from,
		createdTo: nextArgs.to,
	});
});

test("invalid dates and empty sanitized queries are actionable errors, not unfiltered searches", async () => {
	for (const input of [
		{ action: "search", query: "request", from: "2026-02-31" },
		{
			action: "search",
			query: "request",
			from: "2026-02-02",
			to: "2026-01-01",
		},
		{ action: "search", query: "@@@" },
	])
		expect(await run(input)).toMatchObject({ isError: true });
	expect(search).not.toHaveBeenCalled();
});

test("turn cancellation stops later batch searches", async () => {
	const controller = new AbortController();
	search.mockImplementation(async () => {
		controller.abort();
		return [];
	});
	await expect(
		run({ action: "search", query: ["alpha", "bravo"] }, controller.signal),
	).rejects.toThrow();
	expect(search).toHaveBeenCalledTimes(1);
});

test("conversation defaults are quiet and its continuation preserves filters without the anchor", async () => {
	const result = await run({
		action: "read_conversation",
		message_id: "message",
		roles: ["user"],
		origins: ["user"],
		time_range: "7d",
		limit: 1,
	});
	expect(conversation.mock.calls[0]?.[0]).toMatchObject({
		narratorId: "self",
		messageId: "message",
		direction: "around",
		includeToolCalls: false,
		limit: 1,
		roles: ["user"],
		origins: ["user"],
	});
	expect(result.output).toContain("Preview truncated");
	const olderLine = result.output
		.split("\n")
		.find((line) => line.startsWith("Older page: "));
	const next = recallToolParameters.parse(
		JSON.parse(olderLine?.slice("Older page: ".length) ?? "{}"),
	);
	expect(next).toMatchObject({
		action: "read_conversation",
		narrator_id: "self",
		direction: "older",
		cursor: { seq: 10, messageId: "message" },
		roles: ["user"],
		origins: ["user"],
		limit: 1,
	});
	expect(next).not.toHaveProperty("message_id");
	expect(next).not.toHaveProperty("time_range");
	expect(next.from).toBeString();
	expect(next.to).toBeString();
});

test("message pages use Unicode code points and retain source text without sender prefixes", async () => {
	const result = await run({
		action: "read_message",
		message_id: "message",
		offset: 8,
	});
	expect(result.output).toContain("[8, 11) of 15");
	expect(result.output).toContain('"offset":11');
	expect(result.metadata?.text).toBe("\u{1F600}中文");
	expect(result.output).not.toContain("<sender");
	expect(result.output).toContain("Non-text blocks: image");
});

test("missing referenced messages fail instead of pretending the original body is empty", async () => {
	body = null;
	expect(
		await run({ action: "read_message", message_id: "message" }),
	).toMatchObject({
		isError: true,
	});
});

test("tool continuation follows each field and retains cross-scope/decision provenance", async () => {
	const result = await run({
		action: "read_tool_call",
		tool_call_id: "use",
		all_narrators: true,
	});
	expect(tool.mock.calls[0]?.[0]).toMatchObject({
		narratorId: null,
		part: "both",
		offset: 0,
		maxChars: 8000,
	});
	expect(result.metadata?.permissionDecidedBy).toBe("reflection");
	const line = result.output
		.split("\n")
		.find((value) => value.startsWith("Continue input: "));
	expect(
		recallToolParameters.parse(
			JSON.parse(line?.slice("Continue input: ".length) ?? "{}"),
		),
	).toMatchObject({
		action: "read_tool_call",
		tool_call_id: "use",
		narrator_id: "other",
		all_narrators: true,
		part: "input",
		offset: 8,
	});
	expect(result.output).not.toContain("Continue output:");
});

test("long async answers remain reachable when the original tool input is already complete", async () => {
	toolResult = {
		output: "Saved async answers (truncated)",
		metadata: {
			narratorId: "self",
			toolUseId: "use",
			pages: { input: { hasMore: false, nextOffset: null } },
			question: { answers: { hasMore: true, nextOffset: 8000 } },
		},
	};
	const result = await run({ action: "read_tool_call", tool_call_id: "use" });
	const line = result.output
		.split("\n")
		.find((value) => value.startsWith("Continue saved answers: "));
	expect(
		recallToolParameters.parse(
			JSON.parse(line?.slice("Continue saved answers: ".length) ?? "{}"),
		),
	).toMatchObject({
		action: "read_tool_call",
		tool_call_id: "use",
		narrator_id: "self",
		part: "input",
		offset: 8000,
	});
});

test("display-only sender labels are not sent to model text or result metadata", async () => {
	if (!body) throw new Error("Missing message fixture");
	Object.assign(body, {
		originLabel: "Telegram @private-handle / OAuth integration",
	});
	const result = await run({ action: "read_message", message_id: "message" });
	expect(result.output).not.toContain("Telegram");
	expect(result.output).not.toContain("@private-handle");
	expect(result.metadata).not.toHaveProperty("originLabel");
	expect(result.metadata?.text).toBe(body.text);
});

test("dialogue stays within its default Unicode budget across disjoint hits and preserves their focus", async () => {
	hits = [hit("a"), hit("b"), hit("c")];
	const row = (id: string, seq: number) => ({
		id,
		seq,
		role: "assistant",
		origin: "assistant",
		truncated: false,
		content_text: `context ${id}` + "\n\u{20000}".repeat(245),
		created_at: "2026-01-01",
	});
	conversation
		.mockImplementationOnce(async (input) => page(input))
		.mockImplementationOnce(async (input) => page(input))
		.mockImplementationOnce(async (input) => page(input));
	function page(input: Record<string, unknown>) {
		const id = String(input.messageId);
		const base = id.charCodeAt(0) * 100;
		const rows = Array.from({ length: 9 }, (_, i) =>
			row(i === 4 ? id : `${id}${i}`, base + i),
		);
		return {
			narrator: { id: "self", title: "Self", model: "model" },
			messageMissing: false,
			rows,
			tools: [],
			pagination: {
				hasOlder: true,
				hasNewer: true,
				olderCursor: { seq: base, messageId: rows[0].id },
				newerCursor: { seq: base + 8, messageId: rows[8].id },
			},
		};
	}
	const result = await run({ query: "context" });
	expect(result.isError).not.toBe(true);
	expect([...result.output].length).toBeLessThanOrEqual(8000);
	expect(result.output.isWellFormed()).toBe(true);
	for (const id of ["a", "b", "c"])
		expect(result.output).toContain(`AI ${id}] context ${id}`);
	expect(result.output.match(/\n…\n/g)).toHaveLength(2);
	expect(search.mock.calls[0]?.[0]).toMatchObject({
		dialogue: true,
		narratorId: "self",
	});
	expect(conversation).toHaveBeenCalledTimes(3);
});

test("three quote-heavy windows spend their shared budget on replies before adjacent quotations", async () => {
	hits = [hit("x"), hit("y"), hit("z")];
	const quote = "> [quote] Plan @@m:outside\n> " + "q".repeat(390) + "\n\n";
	const reply =
		"Keep the layout but remove notifications before publishing. Instruction ";
	for (const [window, focus] of hits.entries()) {
		const base = window * 100;
		const rows = Array.from({ length: 9 }, (_, i) => ({
			id: i === 4 ? focus.messageId : `r${base + i}`,
			seq: base + i,
			role: "user",
			origin: "user",
			truncated: false,
			content_text:
				(i > 0 && i < 8 && i !== 4 ? quote : "") + reply + (base + i),
			created_at: "2026-01-01",
		}));
		conversation.mockResolvedValueOnce({
			narrator: { id: "self", title: "Self", model: "model" },
			messageMissing: false,
			rows,
			tools: [],
			pagination: {
				hasOlder: false,
				hasNewer: false,
				olderCursor: { seq: base, messageId: rows[0].id },
				newerCursor: { seq: base + 8, messageId: rows[8].id },
			},
		});
	}
	const { output } = await run({ query: "Instruction" });
	expect(output.match(/Instruction \d+/g)).toHaveLength(27);
	expect(output.match(/Quoted: qqq/g)).toHaveLength(18);
	expect([...output].length).toBeLessThanOrEqual(8000);
	expect(message).not.toHaveBeenCalled();
});
