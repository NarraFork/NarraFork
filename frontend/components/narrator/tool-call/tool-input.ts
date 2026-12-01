/**
 * tool-input.ts — 「这份入参到底有没有内容」的判定。
 *
 * `??` 只在 `null` / `undefined` 时继续向后取。一条已经完成、入参却退化成
 * `{}` 的工具调用，会让 `block.inputJson ?? tc.inputJson ?? block.input` 这条
 * 兜底链在第一个 `{}` 处就终止，把后面真正带 `file_path` / `pattern` 的那份
 * 入参彻底跳过——卡片于是只剩工具名（`Read` 没有文件名、`Grep` 变成
 * `Grep · Grep`）。后续再到的真实入参也替换不掉它，因为 `{}` 不是 nullish。
 *
 * 空对象在流式阶段是**合法**的（参数还没开始流），所以这里只提供判定，
 * 不改变任何写入时机：调用方用它把「有内容」和「有键但为空」区分开。
 */

/** 一个可用的工具入参：非 null 的对象，且至少有一个自有键。 */
export function hasToolInputFields(value: unknown): boolean {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.keys(value as Record<string, unknown>).length > 0;
}

/**
 * 按顺序取第一个**有内容**的入参；都没有内容时退回第一个非 nullish 的候选，
 * 保持与原 `a ?? b ?? c` 完全一致的结果，只是不再被空对象提前截断。
 */
export function firstPopulatedInput<T>(
	...candidates: ReadonlyArray<T | null | undefined>
): T | undefined {
	let fallback: T | undefined;
	for (const candidate of candidates) {
		if (candidate == null) continue;
		if (fallback === undefined) fallback = candidate;
		if (hasToolInputFields(candidate)) return candidate;
	}
	return fallback;
}
