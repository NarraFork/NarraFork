/**
 * Who owns an Enter press: the element under the focus, or the window-level shortcuts that act
 * on Enter "anywhere else" — the session panel's waiting-permission shortcut
 * (`usePermissionFocusNav`) and the composer's "Enter returns focus to the chat input"
 * (`NarratorComposer`). Both ask the same question here, so they cannot drift apart.
 *
 * A control keeps its own Enter: a field, a button, a link, anything with a button-like or
 * composite role, a terminal, and everything while a modal dialog is open. The waiting
 * permission's own button row is the one exception, decided by its handler: Enter there runs the
 * highlighted decision (`PERM_BUTTON_BAR_ATTR`). A dialog that itself shows that row (an Agent
 * card's approval) belongs to the permission too, so it does not take Enter from it.
 */

/** Elements (or their insides) whose Enter is theirs. */
export const ENTER_OWNER_SELECTOR = [
	"input",
	"textarea",
	"select",
	"button",
	"a[href]",
	"summary",
	'[contenteditable]:not([contenteditable="false"])',
	'[role="button"]',
	'[role="link"]',
	'[role="menuitem"]',
	'[role="option"]',
	'[role="tab"]',
	'[role="checkbox"]',
	'[role="switch"]',
	'[role="combobox"]',
	'[role="menu"]',
	'[role="listbox"]',
	'[role="dialog"]',
	'[role="alertdialog"]',
	".xterm",
].join(", ");

/**
 * The waiting permission's button row (`PermButtonBar`): `"active"` while it is the one the
 * panel's Enter shortcut decides for.
 */
export const PERM_BUTTON_BAR_ATTR = "data-perm-button-bar";

function asElement(target: EventTarget | null | undefined): Element | null {
	return target && typeof (target as Element).closest === "function" ? (target as Element) : null;
}

/** Whether `el` is a container (the approval dialog) of the waiting permission's active row. */
function showsActivePermission(el: Element): boolean {
	return !!el.querySelector(`[${PERM_BUTTON_BAR_ATTR}="active"]`);
}

/** An open modal dialog other than the waiting permission's own. */
function otherModalOpen(doc: Document): boolean {
	return [...doc.querySelectorAll('[aria-modal="true"]')].some((el) => !showsActivePermission(el));
}

let keptUntil = 0;

/**
 * An answer submitted with Enter locks its field and then removes it, and the focus falls back to
 * the page. The same key pressed again there still means that answer: for `ms`, no shortcut that
 * acts on Enter "anywhere else" may take it (it would approve a waiting permission).
 */
export function keepEnterAfterSubmit(ms = 1_000): void {
	keptUntil = performance.now() + ms;
}

/** Whether Enter at `target` belongs to it (or a modal dialog is open), not to a shortcut. */
export function enterOwnedByTarget(target: EventTarget | null | undefined, doc: Document): boolean {
	if (performance.now() < keptUntil) return true;
	const element = asElement(target);
	// A tabbed-to message is not the bare page, even if it contains an approval form.
	if (element?.matches('[data-content-block][tabindex="0"]')) return true;
	const owner = element?.closest(ENTER_OWNER_SELECTOR);
	if (owner && !showsActivePermission(owner)) return true;
	return otherModalOpen(doc);
}

/** Whether `target` is in the waiting permission's active button row. */
export function inActivePermButtonBar(target: EventTarget | null | undefined): boolean {
	return !!asElement(target)?.closest(`[${PERM_BUTTON_BAR_ATTR}="active"]`);
}

/** A text field: what it does with Enter is its own business (a newline, a submit). */
function isTextField(el: Element): boolean {
	return (
		el.tagName === "INPUT" ||
		el.tagName === "TEXTAREA" ||
		(el as HTMLElement).isContentEditable === true
	);
}

/**
 * Whether the waiting permission's ⏎ hint would lie with the focus where it is: a control
 * outside the permission's button row owns Enter (a link, a tab, a tree's toggle), or a modal
 * dialog is open. Text fields are left alone (the empty composer hands its Enter over; a form's
 * feedback box submits its own).
 */
export function enterTakenFromPermission(doc: Document): boolean {
	const el = doc.activeElement;
	if (otherModalOpen(doc)) return true;
	if (!el || el === doc.body || el === doc.documentElement) return false;
	if (inActivePermButtonBar(el) || isTextField(el)) return false;
	return enterOwnedByTarget(el, doc);
}
