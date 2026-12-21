// Keep file names on a single header line without obscuring ordinary UTF-8 paths.
function patchName(name: string): string {
	return /[\t\r\n"\\]/.test(name) ? JSON.stringify(name) : name;
}

/**
 * Render the API's existing unified format from the native hunks. Bun.diff.createPatch
 * would omit the Index/=== prefix, empty patches and counts of one. Drafts also return
 * these same hunks as data, so we don't diff twice or parse display text back as input.
 */
export function formatUnifiedPatch(
	hunks: readonly Bun.diff.Hunk[],
	oldFileName: string,
	newFileName: string,
	oldHeader: string,
	newHeader: string,
): string {
	const oldName = patchName(oldFileName);
	const newName = patchName(newFileName);
	const parts = [
		oldFileName === newFileName ? `Index: ${oldName}\n` : "",
		`${"=".repeat(67)}\n--- ${oldName}\t${oldHeader}\n+++ ${newName}\t${newHeader}\n`,
	];
	for (const { oldStart, oldLines, newStart, newLines, lines } of hunks) {
		// Unified zero-length ranges refer to the line BEFORE the insertion/deletion.
		const from = oldLines ? oldStart : oldStart - 1;
		const to = newLines ? newStart : newStart - 1;
		parts.push(`@@ -${from},${oldLines} +${to},${newLines} @@\n`, lines.join("\n"), "\n");
	}
	return parts.join("");
}
