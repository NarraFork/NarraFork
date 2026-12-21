import { afterAll } from "bun:test";
import { Document as LinkeDocument, Element, HTMLAnchorElement } from "linkedom";

// Floating UI's keyboard/hover handling reads navigator.platform. linkedom
// creates a fresh navigator on every access, so setting a field on it has no effect.
const view = Object.getOwnPropertyDescriptor(LinkeDocument.prototype, "defaultView");
if (view?.get) {
	const getView = view.get;
	Object.defineProperty(LinkeDocument.prototype, "defaultView", {
		...view,
		get(this: Document) {
			const original: Window = getView.call(this);
			const navigator = {
				...original.navigator,
				platform: original.navigator.platform ?? "Linux x86_64",
			};
			const wrapped: Window = new Proxy(original, {
				get(target, key) {
					if (key === "navigator") return navigator;
					if (key === "window" || key === "self") return wrapped;
					return Reflect.get(target, key);
				},
			});
			Object.defineProperty(this, "defaultView", { configurable: true, value: wrapped });
			return wrapped;
		},
	});
}

// Mantine 10's focus trap recognizes native modal dialogs as inert boundaries.
// linkedom has no dialog top layer or :modal; our fixtures use [open] instead.
const closest = Element.prototype.closest;
const anchor = Object.getOwnPropertyDescriptor(globalThis, "HTMLAnchorElement");
if (!anchor) {
	Object.defineProperty(globalThis, "HTMLAnchorElement", {
		configurable: true,
		writable: true,
		value: HTMLAnchorElement,
	});
}
Element.prototype.closest = function (this: Element, selector: string) {
	return closest.call(this, selector.replace("dialog:is(:modal)", "dialog[open]"));
} as typeof closest;

afterAll(() => {
	if (view) Object.defineProperty(LinkeDocument.prototype, "defaultView", view);
	Element.prototype.closest = closest;
	if (!anchor) Reflect.deleteProperty(globalThis, "HTMLAnchorElement");
});
