/**
 * Command rules (allow / deny lists) match word by word from the start of the command and know
 * one wildcard, `*` (server/services/execution-policy/command-policy.ts). This tells whether a
 * pattern reads like a regular expression instead, so the editors can point out that it is
 * taken literally.
 *
 * Deliberately conservative: `rm *.log`, `rm foo.*` and `C:\bin\tool.exe` are ordinary patterns.
 */
export function looksLikeRegexCommandPattern(pattern: string): boolean {
	const text = pattern.trim();
	if (!text) return false;
	if (text.startsWith("^") || text.endsWith("$") || text.includes("|")) return true;
	return text.split(/\s+/u).some(
		(word, index) =>
			// `.*` as a whole word, or glued to the command name (`npm.*`).
			word === ".*" ||
			word === ".+" ||
			(index === 0 && word.includes(".*")) ||
			// A word boundary at either end (`\bgit\b`), or a repeated class (`git\s+push`).
			/^\\b|\\b$|\\[sdw][+*]/u.test(word),
	);
}
