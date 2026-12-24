/**
 * Markdown files with a YAML header, as NarraFork writes them under `~/.narrafork`.
 *
 * The body is user text and is never interpreted: writing takes it as opaque content, and
 * reading accepts a YAML header only, opened by a plain `---` (or `---yaml`) line.
 */
import matter from "gray-matter";

const YAML_HEADER = /^---[\t ]*(?:ya?ml)?[\t ]*\r?\n/;

/** Split a file into its YAML header and body. A file with no header is all body. */
export function parseFrontmatter(raw: string): { data: Record<string, unknown>; content: string } {
	const text = raw.replace(/^\uFEFF/, "");
	// Four dashes are a markdown rule, not a header.
	const hasHeader = text.startsWith("---") && text[3] !== "-";
	if (!hasHeader) return { data: {}, content: text };
	if (!YAML_HEADER.test(text)) {
		throw new Error('Unsupported file header: it must be YAML and open with a plain "---" line');
	}
	// Passing options skips gray-matter's process-wide cache, which keeps every text it has
	// parsed and returns a half-parsed entry after a failure.
	const { data, content } = matter(text, {});
	return { data: data as Record<string, unknown>, content };
}

/** Write `data` as a YAML header above `content`, which is stored as it is. */
export function stringifyFrontmatter(content: string, data: Record<string, unknown>): string {
	// A string argument would be parsed as a file of its own, merging any header-like opening
	// lines of the body into `data`; an object is taken as the body.
	return matter.stringify({ content }, data);
}
