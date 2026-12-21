import { expect, test } from "bun:test";
import { z } from "zod/v4";
import { recallParameters } from "../recall-schema";

const valid = [
	{
		action: "list_conversations",
		all_narrators: true,
		title: "发布 %_",
		from: "2026-09-01",
		to: "2026-09-30",
		conversation_cursor: {
			createdAt: "2026-09-15T12:00:00.000Z",
			narratorId: "last-session",
		},
	},
	{
		action: "search",
		query: "requirements",
		roles: ["user"],
		origins: ["user"],
		sort: "oldest",
	},
	{
		action: "search",
		query: "requirements",
		sort: "newest",
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "message-1" },
	},
	{
		action: "search",
		query: ["requirements", "constraints"],
		narrator_id: "other",
		all_narrators: true,
	},
	{
		action: "read_conversation",
		direction: "newer",
		roles: ["user"],
		origins: ["unknown", "user"],
	},
	{ action: "read_conversation", direction: "older", cursor: 0, limit: 1 },
	{
		action: "read_conversation",
		direction: "newer",
		cursor: { seq: 10, messageId: "tie-a" },
		limit: 1,
	},
	{
		action: "read_conversation",
		message_id: "saved-message",
		include_tool_calls: true,
	},
	{
		action: "read_message",
		message_id: "saved-message",
		offset: 4,
		max_chars: 20000,
	},
	{
		action: "read_tool_call",
		tool_call_id: "saved-use",
		part: "input",
		offset: 8000,
	},
];
for (const example of valid) {
	test(`accepts the documented ${example.action} recipe ${JSON.stringify(example)}`, () => {
		expect(recallParameters.safeParse(example).success).toBe(true);
	});
}

const invalid = [
	{ action: "list_conversations" },
	{
		action: "list_conversations",
		all_narrators: true,
		scheduledTaskId: "forged-task",
	},
	{
		action: "list_conversations",
		all_narrators: true,
		narrator_id: "not-accepted",
	},
	{ action: "list_conversations", all_narrators: true, cursor: 0 },
	{
		action: "list_conversations",
		all_narrators: true,
		conversation_cursor: { createdAt: "2026-01-01", narratorId: "n" },
	},
	{ action: "search", query: "keyword", title: "not-accepted" },
	{ action: "guess" },
	{ action: "search" },
	{ action: "search", query: "" },
	{ action: "search", query: [] },
	{ action: "search", query: Array.from({ length: 11 }, () => "keyword") },
	{ action: "search", query: "x".repeat(513) },
	{ action: "search", query: "keyword", roles: [] },
	{ action: "search", query: "keyword", roles: ["human"] },
	{ action: "search", query: "keyword", origins: [null] },
	{ action: "search", query: "keyword", limit: 1.5 },
	{ action: "search", query: "keyword", limit: 51 },
	{ action: "search", query: "keyword", offset: 1 },
	{ action: "search", query: "keyword", from: "2026-01-01", time_range: "7d" },
	{
		action: "search",
		query: "keyword",
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "m1" },
	},
	{
		action: "search",
		query: "keyword",
		sort: "relevance",
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "m1" },
	},
	{
		action: "search",
		query: ["alpha", "bravo"],
		sort: "newest",
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "m1" },
	},
	{
		action: "search",
		query: "keyword",
		sort: "newest",
		narrator_ids: ["n1"],
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "m1" },
	},
	{
		action: "search",
		query: "keyword",
		sort: "newest",
		group_by: "conversation",
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "m1" },
	},
	{
		action: "search",
		query: "keyword",
		sort: "newest",
		search_cursor: {
			createdAt: "2026-09-15T12:00:00.000Z",
			id: "m1",
			extra: true,
		},
	},
	{
		action: "overview",
		search_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "m1" },
	},
	{ action: "read_conversation", cursor: -1 },
	{ action: "read_conversation", cursor: { seq: 10 } },
	{ action: "read_conversation", cursor: { seq: 10, messageId: "" } },
	{ action: "read_conversation", cursor: { seq: -1, messageId: "tie-a" } },
	{
		action: "read_conversation",
		cursor: { seq: 10, messageId: "tie-a", extra: true },
	},
	{ action: "read_conversation", direction: "around" },
	{ action: "read_conversation", message_id: "anchor", cursor: 3 },
	{ action: "read_conversation", message_id: "anchor", direction: "older" },
	{ action: "read_message" },
	{ action: "read_message", message_id: "anchor", limit: 20 },
	{ action: "read_message", message_id: "anchor", max_chars: 20001 },
	{ action: "read_tool_call" },
	{ action: "read_tool_call", tool_call_id: "tool", query: "keyword" },
	{ action: "read_tool_call", tool_call_id: "tool", part: "answers" },
	{ action: "read_tool_call", tool_call_id: "tool", id: "wrong-field" },
];
for (const example of invalid) {
	test(`rejects ambiguous/invalid arguments ${JSON.stringify(example).slice(0, 150)}`, () => {
		expect(recallParameters.safeParse(example).success).toBe(false);
	});
}

test("the normalized validation schema retains integer budgets and provenance enums", () => {
	const schema = z.toJSONSchema(recallParameters);
	expect(schema.type).toBe("object");
	expect(schema).not.toHaveProperty("anyOf");
	expect(schema).not.toHaveProperty("oneOf");
	expect(schema).not.toHaveProperty("allOf");
	expect(schema.additionalProperties).toBe(false);
	expect(schema.properties?.limit).toMatchObject({
		type: "integer",
		minimum: 1,
		maximum: 50,
	});
	expect(schema.properties?.max_chars).toMatchObject({
		type: "integer",
		maximum: 20000,
	});
	expect(schema.properties?.origins).toMatchObject({
		type: "array",
		items: { enum: ["user", "assistant", "system", "unknown"] },
	});
});

test("accepts Recall optimization actions and filters", () => {
	for (const input of [
		{ action: "overview" },
		{ action: "overview", narrator_id: "other", all_narrators: true },
		{ action: "list_conversations", scope: "subagents" },
		{
			action: "list_conversations",
			all_narrators: true,
			scope: "project",
			sort: "recent_activity",
			conversation_cursor: {
				activityAt: "2026-09-15T12:00:00.000Z",
				narratorId: "n1",
			},
		},
		{
			action: "list_tool_calls",
			tool_names: ["Bash", "Edit"],
			tool_statuses: ["fail"],
			path: "src/app.ts",
			query: "timeout",
			tool_call_cursor: { createdAt: "2026-09-15T12:00:00.000Z", id: "tc-1" },
		},
		{
			action: "search",
			query: "requirements",
			sender_kinds: ["human"],
			sender_ids: ["alice"],
			narrator_ids: ["n1", "n2"],
			all_narrators: true,
			group_by: "conversation",
		},
		{
			action: "read_conversation",
			sender_kinds: ["human", "agent"],
			tool_names: ["Bash"],
			only_with_tools: true,
		},
		{ action: "read_message", message_ids: ["m1", "m2"] },
		{ action: "read_tool_call", tool_call_ids: ["tc1", "tc2"], part: "output" },
	]) {
		expect(
			recallParameters.safeParse(input).success,
			JSON.stringify(input),
		).toBe(true);
	}
});

test("rejects conflicting or out-of-bounds Recall optimization arguments", () => {
	for (const input of [
		{ action: "overview", query: "not-allowed" },
		{ action: "list_conversations", scope: "project" },
		{ action: "list_conversations", all_narrators: true, sort: "oldest" },
		{ action: "list_tool_calls", query: ["a", "b"] },
		{
			action: "search",
			query: "x",
			narrator_id: "n1",
			narrator_ids: ["n2"],
			all_narrators: true,
		},
		{ action: "search", query: "x", sort: "recent_activity" },
		{ action: "read_message", message_id: "m1", message_ids: ["m2"] },
		{ action: "read_message", message_ids: ["m1", "m2"], offset: 10 },
		{
			action: "read_message",
			message_ids: ["m1", "m2", "m3", "m4", "m5", "m6"],
		},
		{ action: "read_tool_call", tool_call_id: "t1", tool_call_ids: ["t2"] },
		{ action: "read_tool_call", tool_call_ids: ["t1"], offset: 10 },
		{
			action: "read_tool_call",
			tool_call_ids: ["t1", "t2", "t3", "t4", "t5", "t6"],
		},
	]) {
		expect(
			recallParameters.safeParse(input).success,
			JSON.stringify(input),
		).toBe(false);
	}
});
