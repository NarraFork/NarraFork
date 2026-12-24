/**
 * 把输入框里的内容提交成数字：空白或不是数字时返回 null（调用方恢复原值），
 * 超出范围时收进范围内。
 */
export function draftNumber(
	draft: number | string,
	{ min = Number.NEGATIVE_INFINITY, max = Number.POSITIVE_INFINITY } = {},
): number | null {
	const parsed =
		typeof draft === "number" ? draft : draft.trim() === "" ? Number.NaN : Number(draft);
	if (!Number.isFinite(parsed)) return null;
	return Math.min(max, Math.max(min, parsed));
}

/** 提醒间隔：-1 是关闭，最小有效值是 5；填 0 到 4 时，调大就取 5，调小就关闭。 */
export function reminderInterval(next: number, current: number): number {
	const clamped = Math.max(-1, Math.min(1000, Math.trunc(next)));
	if (clamped < 0 || clamped > 4) return clamped;
	return current < clamped ? 5 : -1;
}
