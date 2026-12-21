// @tanstack/router-utils only consumes diffWords for optional Vite debug logging.
// Keep this build-only override small; application code must not import it.
exports.diffWords = (before, after) => {
	if (globalThis.Bun) return Bun.diff.words(before, after);

	// Vite also runs under Node. Older supported Node versions lack util.diff;
	// show both sources rather than dropping a change from the debug log.
	const { diff } = require("node:util");
	if (!diff)
		return [
			{ value: before, removed: true },
			{ value: after, added: true },
		];
	const tokens = /[\p{L}\p{N}_]+|\s+|./gu;
	return diff(before.match(tokens) ?? [], after.match(tokens) ?? []).map(([kind, value]) => ({
		value,
		removed: kind === 1,
		added: kind === -1,
	}));
};
