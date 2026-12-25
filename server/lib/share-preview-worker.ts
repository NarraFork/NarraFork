import { parentPort } from "node:worker_threads";
import sanitizeHtml from "sanitize-html";
import { SHARE_HTML_MAX_BYTES, SHARE_HTML_OUTPUT_MAX_BYTES } from "../../shared/share-preview";
import { SVG_ATTRS, SVG_TAGS } from "./svg-sanitize";

/*
 * CSS passes through whole: the page renders in a script-less, opaque-origin sandbox whose CSP
 * (`SHARE_HTML_CSP`) blocks every request, so `@import`, `url()` and web fonts load nothing.
 * CSP does not cover link clicks, which navigate the frame itself; `localAnchor` handles those.
 */

// `foreignObject` content goes through the same allow-list as the rest of the page.
const INLINE_SVG_TAGS = [...SVG_TAGS, "foreignObject"];
// In HTML mode htmlparser2 restores SVG's camelCase for tags but lower-cases attributes; the
// browser restores those when it parses the preview.
const INLINE_SVG_ATTRS = SVG_ATTRS.map((attribute) => attribute.toLowerCase());

/** Keep in-page anchors only: any other target would replace the preview when clicked. */
function localAnchor(tagName: string, { href, ...attribs }: sanitizeHtml.Attributes) {
	return { tagName, attribs: href?.startsWith("#") ? { ...attribs, href } : attribs };
}

/** A `<script>` the browser would run, as opposed to a data block such as JSON-LD. */
function isExecutableScript(name: string, attribs: sanitizeHtml.Attributes): boolean {
	return name === "script" && /^$|^module$|javascript|ecmascript/i.test(attribs.type?.trim() ?? "");
}

function sanitizePage(source: string): { html: string; scriptsRemoved: boolean } {
	let scriptsRemoved = false;
	const html = sanitizeHtml(source, {
		allowedTags: [
			...sanitizeHtml.defaults.allowedTags,
			...INLINE_SVG_TAGS,
			"html",
			"head",
			"body",
			"img",
			"button",
			"details",
			"summary",
		],
		allowedAttributes: {
			...Object.fromEntries(INLINE_SVG_TAGS.map((tag) => [tag, INLINE_SVG_ATTRS])),
			// Hooks that stylesheets select on; none of them is active without scripts.
			"*": ["class", "id", "style", "title", "lang", "dir", "role", "hidden", "data-*", "aria-*"],
			a: ["href"],
			button: ["type", "disabled"],
			details: ["open"],
			img: ["src", "alt", "width", "height"],
			ol: ["start"],
			style: ["media", "type"],
			td: ["colspan", "rowspan"],
			th: ["colspan", "rowspan"],
		},
		// `hidden` arrives without a value, which the library otherwise drops.
		nonBooleanAttributes: sanitizeHtml.defaults.nonBooleanAttributes.filter(
			(attribute) => attribute !== "hidden",
		),
		allowedSchemes: ["data"],
		allowProtocolRelative: false,
		// A browser never renders <template> content, so do not unwrap it into the page.
		nonTextTags: ["script", "style", "textarea", "option", "xmp", "template"],
		transformTags: { a: localAnchor },
		parseStyleAttributes: false,
		allowVulnerableTags: true,
		onOpenTag: (name, attribs) => {
			scriptsRemoved ||= isExecutableScript(name, attribs);
		},
	});
	return { html, scriptsRemoved };
}

// One path at a time; the pool reuses this thread. sanitize-html keeps no state between calls.
parentPort?.on("message", async (path: string) => {
	try {
		const file = Bun.file(path);
		if (file.size > SHARE_HTML_MAX_BYTES) throw new Error("HTML preview exceeds 1 MiB");
		const bytes = await file.slice(0, SHARE_HTML_MAX_BYTES + 1).arrayBuffer();
		if (bytes.byteLength > SHARE_HTML_MAX_BYTES) throw new Error("HTML preview exceeds 1 MiB");
		const page = sanitizePage(new TextDecoder().decode(bytes));
		if (Buffer.byteLength(page.html) > SHARE_HTML_OUTPUT_MAX_BYTES)
			throw new Error("HTML preview output exceeds budget");
		parentPort?.postMessage(page);
	} catch (error) {
		parentPort?.postMessage({
			error: error instanceof Error ? error.message : "HTML preview failed",
		});
	}
});
parentPort?.postMessage({ ready: true });
