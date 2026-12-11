/**
 * 版本快照的追加与裁剪。
 *
 * 历史只追加：restore 不是「回到旧版本」而是「把旧内容写成新版本」。这样
 * revision 永远单调递增，`baseRevision` 的语义不会因为恢复而出现歧义。
 */

import {
	DRAWIO_MAX_VERSIONS,
	type DrawioUpdatedBy,
	type DrawioVersionSummary,
} from "../../../shared/drawio";
import type { StoredVersion } from "./store";
import { diffCells } from "./xml";

let versionCounter = 0;

/**
 * 短随机版本 id。
 *
 * 用进程内计数器 + 随机后缀：既不会在同一进程内碰撞，也不会在重启后与新
 * 进程生成的 id 撞车（历史里可能已有旧 id）。
 */
export function createVersionId(): string {
	versionCounter += 1;
	const random = Math.floor(Math.random() * 0xffff)
		.toString(36)
		.padStart(3, "0");
	return `v-${versionCounter.toString(36)}${random}`;
}

/** 仅供测试：重置计数器，让 id 可预测。 */
export function resetVersionCounterForTests(): void {
	versionCounter = 0;
}

export interface BuildVersionInput {
	revision: number;
	author: DrawioUpdatedBy;
	/** 新内容。 */
	xml: string;
	/** 上一版内容；undefined 表示首个版本，全部算新增。 */
	previousXml?: string;
	label?: string;
	at?: number;
}

/** 用一个新快照构造版本记录，added/updated/removed 由 `diffCells` 得出。 */
export function createVersion(input: BuildVersionInput): StoredVersion {
	const diff =
		input.previousXml === undefined ? undefined : diffCells(input.previousXml, input.xml);
	const version: StoredVersion = {
		id: createVersionId(),
		revision: input.revision,
		at: input.at ?? Date.now(),
		author: input.author,
		xml: input.xml,
		added: diff ? diff.added.length : 0,
		updated: diff ? diff.updated.length : 0,
		removed: diff ? diff.removed.length : 0,
	};
	if (input.label !== undefined && input.label !== "") version.label = input.label;
	return version;
}

/** 追加到头部（列表是新→旧）并裁到 `DRAWIO_MAX_VERSIONS`，返回被保留下来的列表。 */
export function appendVersion(
	versions: readonly StoredVersion[],
	version: StoredVersion,
): StoredVersion[] {
	const next = [version, ...versions];
	if (next.length <= DRAWIO_MAX_VERSIONS) return next;
	return next.slice(0, DRAWIO_MAX_VERSIONS);
}

/** 摘要化；快照本身不进列表（体积）。 */
export function toVersionSummary(version: StoredVersion): DrawioVersionSummary {
	const summary: DrawioVersionSummary = {
		id: version.id,
		revision: version.revision,
		at: version.at,
		author: version.author,
		added: version.added,
		updated: version.updated,
		removed: version.removed,
	};
	if (version.label !== undefined) summary.label = version.label;
	return summary;
}

/** 在版本列表里查找；找不到返回 undefined。 */
export function findVersion(
	versions: readonly StoredVersion[],
	versionId: string,
): StoredVersion | undefined {
	return versions.find((version) => version.id === versionId);
}
