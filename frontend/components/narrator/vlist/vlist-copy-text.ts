/**
 * vlist-copy-text.ts — Put the rebuilt source text on the clipboard.
 *
 * This runs on `copy` (and `cut`) over the list container and rewrites
 * `clipboardData`. `copy` + `setData` needs no secure context, unlike
 * `navigator.clipboard.*`, so it works over plain HTTP — which matters because the
 * list is served that way in self-hosted deployments.
 *
 * What the text is, and why the browser cannot produce it: content/selection-copy-text.ts.
 */

import { buildSelectionCopyText } from "../content/selection-copy-text";

/**
 * Install the copy/cut interceptor on the list's scroll container.
 *
 * Returns a disposer. Safe to call when `root` is null (no-op), so callers can wire it
 * straight into a ref effect.
 */
export function installVListCopyHandler(root: Element | null): () => void {
	if (!root) return () => {};
	const doc = root.ownerDocument;
	const onCopy = (event: Event) => {
		const clipboardEvent = event as ClipboardEvent;
		const data = clipboardEvent.clipboardData;
		if (!data) return;
		const selection = doc.getSelection();
		if (!selection || selection.isCollapsed || selection.rangeCount === 0) return;
		const range = selection.getRangeAt(0);
		// Only touch selections that actually live in this list.
		const anchor = range.commonAncestorContainer;
		const anchorEl = anchor.nodeType === 1 ? (anchor as Element) : anchor.parentElement;
		if (!anchorEl || !root.contains(anchorEl)) return;

		const text = buildSelectionCopyText(range, root);
		if (text == null) return;
		data.setData("text/plain", text);
		// Keep the rich flavour consistent with the plain one instead of leaving the
		// browser's structurally-wrong HTML behind.
		data.setData("text/html", copyHtml(text));
		event.preventDefault();
	};
	root.addEventListener("copy", onCopy);
	root.addEventListener("cut", onCopy);
	return () => {
		root.removeEventListener("copy", onCopy);
		root.removeEventListener("cut", onCopy);
	};
}

function copyHtml(text: string): string {
	const escaped = text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/\n/g, "<br>");
	// HTML collapses runs of white space; a rich editor must paste the same characters.
	return `<span style="white-space:pre-wrap">${escaped}</span>`;
}
