import { expect, test } from "bun:test";
import { getBuiltinToolNames, getBuiltinToolRoutines } from "../../builtin-routines";
import { searchToolDocuments, tokenizeToolSearch, type ToolSearchHit } from "../tool-search-index";
import { selectToolSearchHits } from "../tools/tool-search";

test("tokenizes camel case, English fields and Chinese words", () => {
	expect(tokenizeToolSearch("ReadCalendar event_id 搜索日历")).toEqual(
		expect.arrayContaining(["read", "calendar", "event", "id", "搜索", "日历"]),
	);
});
test("ranks members then deduplicates by group before limit", async () => {
	const docs = [
		{ id: "calendar", text: "calendar meetings" },
		{ id: "calendar", text: "calendar dates" },
		{ id: "mail", text: "calendar invitations" },
		{ id: "unrelated", text: "browser screenshot" },
	];
	expect((await searchToolDocuments(docs, "calendar", 2)).map((hit) => hit.id)).toEqual([
		"calendar",
		"mail",
	]);
	expect(await searchToolDocuments(docs, "不存在")).toEqual([]);
});
test("exact member and server IDs win over textual frequency, fresh queries still cancel", async () => {
	const docs = [
		{ id: "text", text: "calendar calendar calendar" },
		{ id: "exact", text: "unrelated", exactNames: ["calendar"] },
	];
	expect((await searchToolDocuments(docs, "calendar", 1))[0]?.id).toBe("exact");
	await expect(searchToolDocuments(docs, "calendar", 1, AbortSignal.abort())).rejects.toThrow();
});
test("does not stringify the whole document catalog for a cache key", async () => {
	const documents = [
		{
			id: "calendar",
			text: "calendar meetings",
			toJSON: () => {
				throw new Error("catalog must not be stringified");
			},
		},
	];
	expect((await searchToolDocuments(documents, "calendar"))[0]?.id).toBe("calendar");
});

test("indexes Chinese, invalidates changed documents and observes cancellation", async () => {
	expect((await searchToolDocuments([{ id: "a", text: "搜索日历会议" }], "日历"))[0]?.id).toBe("a");
	expect(await searchToolDocuments([{ id: "a", text: "邮件" }], "日历")).toEqual([]);
	await expect(
		searchToolDocuments(
			[{ id: "cancel", text: "new unique document" }],
			"unique",
			3,
			AbortSignal.abort(),
		),
	).rejects.toThrow();
});

test("drops filler words and matches Chinese by overlapping pairs", () => {
	expect(tokenizeToolSearch("how do I use the")).toEqual([]);
	expect(tokenizeToolSearch("帮我把那个的")).toEqual([]);
	expect(tokenizeToolSearch("后台任务")).toEqual(["后台", "台任", "任务"]);
	expect(tokenizeToolSearch("schedules scheduling")).toEqual(
		tokenizeToolSearch("schedule scheduled"),
	);
});

test("a list of names is exact for each; a sentence containing a name is not", async () => {
	const docs = [
		{ id: "stop", text: "cancel a background task", exactNames: ["Stop"] },
		{ id: "web_fetch", text: "read a page", exactNames: ["WebFetch"] },
		{ id: "browser", text: "web pages", exactNames: ["Browser"] },
	];
	const exact = async (query: string) =>
		(await searchToolDocuments(docs, query, 5)).filter((hit) => hit.exact).map((hit) => hit.id);
	expect((await exact("Stop, webfetch")).sort()).toEqual(["stop", "web_fetch"]);
	expect(await exact("stop the browser")).toEqual([]);
});

test("loads a clear winner, named tools, or as many as asked for", () => {
	const hit = (id: string, score: number, exact = false): ToolSearchHit => ({ id, score, exact });
	const ids = (hits: ToolSearchHit[], limit = 1) =>
		selectToolSearchHits(hits, limit).map((item) => item.id);
	expect(ids([])).toEqual([]);
	expect(ids([hit("a", 1)])).toEqual(["a"]);
	expect(ids([hit("a", 5), hit("b", 2)])).toEqual(["a"]);
	expect(ids([hit("a", 5), hit("b", 4.8)])).toEqual([]);
	expect(ids([hit("a", 5), hit("b", 4.8)], 2)).toEqual(["a", "b"]);
	expect(ids([hit("a", 1e6, true), hit("b", 1e6, true), hit("c", 3)])).toEqual(["a", "b"]);
});

test("built-in tools are found by what people ask for, in both languages", async () => {
	const documents = getBuiltinToolRoutines().flatMap(({ id, tool }) =>
		tool
			? [
					{
						id,
						text: `${getBuiltinToolNames(tool).join(" ")} ${tool.descriptionEn} ${tool.descriptionZh} ${tool.searchKeywords}`,
					},
				]
			: [],
	);
	for (const [query, expected] of [
		["打开这个链接看看写了什么", "web_fetch"],
		["搜索历史会话", "recall"],
		["换到另一个项目文件夹", "switch_working_directory"],
		["把后台跑着的那个命令停掉", "stop"],
		["给同事发钉钉消息", "notification"],
		["画一张 logo", "image_gen"],
		["kill background job", "stop"],
		["click a button on a web page", "browser"],
		["copy file to remote machine", "transfer_file"],
		["search past conversations", "recall"],
	])
		expect((await searchToolDocuments(documents, query, 1))[0]?.id, query).toBe(expected);
});
