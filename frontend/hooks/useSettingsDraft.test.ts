import { expect, test } from "bun:test";
import { draftsLostByLeaving, type SettingsDraftRef } from "./useSettingsDraft";

const draft = (path: string, dirty = true): SettingsDraftRef => ({
	current: { path, dirty, save: async () => true, discard: () => {} },
});

test("实例草稿只在离开设置时丢失，页面草稿离开那一页就丢失", () => {
	const instance = draft("/settings");
	const providers = draft("/settings/providers");
	const drafts = [instance, providers];
	expect(draftsLostByLeaving(drafts, "/settings/providers/add")).toEqual([]);
	expect(draftsLostByLeaving(drafts, "/settings/models")).toEqual([providers]);
	expect(draftsLostByLeaving(drafts, "/settings")).toEqual([providers]);
	expect(draftsLostByLeaving(drafts, "/settings-other")).toEqual(drafts);
	expect(draftsLostByLeaving(drafts, "/narrators")).toEqual(drafts);
});

test("没有改动的草稿不拦", () => {
	expect(draftsLostByLeaving([draft("/settings/search", false)], "/")).toEqual([]);
});
