import { describe, expect, test } from "bun:test";
import { RECENT_TAB_FOLDER_TITLE_MAX_CHARS } from "@shared/recent-tabs";
import { defaultFolderTitle } from "./recent-tab-folders";
import type { RecentTab } from "./recent-tabs-utils";

const tab = (id: string, subtitle?: string): RecentTab => ({
	type: "narrator",
	id,
	title: id,
	lastVisitedAt: 1,
	...(subtitle === undefined ? {} : { subtitle }),
});

describe("defaultFolderTitle", () => {
	test("names the folder after the directory its sessions share", () => {
		expect(
			defaultFolderTitle([tab("a", "/home/me/repoA"), tab("b", "/home/me/repoA/")], "New"),
		).toBe("repoA");
		expect(defaultFolderTitle([tab("a", "C:\\work\\repoB")], "New")).toBe("repoB");
		const long = "d".repeat(RECENT_TAB_FOLDER_TITLE_MAX_CHARS + 20);
		expect(defaultFolderTitle([tab("a", `/x/${long}`)], "New")).toHaveLength(
			RECENT_TAB_FOLDER_TITLE_MAX_CHARS,
		);
		const padded = `${" ".repeat(RECENT_TAB_FOLDER_TITLE_MAX_CHARS)}repoC`;
		expect(defaultFolderTitle([tab("a", `/x/${padded}`)], "New")).toBe("repoC");
		expect(defaultFolderTitle([tab("a", "/x/   ")], "New")).toBe("New");
	});

	test("falls back when the directories differ or are unknown", () => {
		expect(defaultFolderTitle([tab("a", "/x/repoA"), tab("b", "/x/repoB")], "New")).toBe("New");
		expect(defaultFolderTitle([tab("a"), tab("b")], "New")).toBe("New");
		expect(defaultFolderTitle([tab("a", "/x/repoA"), tab("b")], "New")).toBe("New");
		expect(defaultFolderTitle([], "New")).toBe("New");
	});
});
