import { describe, expect, test } from "bun:test";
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
	});

	test("falls back when the directories differ or are unknown", () => {
		expect(defaultFolderTitle([tab("a", "/x/repoA"), tab("b", "/x/repoB")], "New")).toBe("New");
		expect(defaultFolderTitle([tab("a"), tab("b")], "New")).toBe("New");
		expect(defaultFolderTitle([tab("a", "/x/repoA"), tab("b")], "New")).toBe("New");
		expect(defaultFolderTitle([], "New")).toBe("New");
	});
});
