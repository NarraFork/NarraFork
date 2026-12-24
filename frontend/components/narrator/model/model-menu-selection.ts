import type { MenuProps } from "@mantine/core";
import type { RuntimeModelSummary } from "@shared/model-runtime";
import { FOLLOW_DEFAULT_MODEL, parseModelSelection } from "@shared/model-selection";
import type { ModelOption } from "../../../lib/constants";
import { groupSelectableModels } from "../../../lib/model-groups";
import {
	createModelQueryMatcher,
	modelProviderPrefix,
	modelSearchText,
} from "../../../lib/model-search";

export { modelProviderPrefix };

/** A configured pin is editable before the first turn, but it isn't usage history. */
export function modelMenuRuntime(
	currentModel: string | null | undefined,
	summary?: Pick<RuntimeModelSummary, "selection" | "state" | "concreteValue" | "routeReason">,
): {
	concrete?: string;
	observedModel?: string;
	observedReason?: RuntimeModelSummary["routeReason"];
} {
	if (!summary || summary.selection.value !== (currentModel?.trim() || FOLLOW_DEFAULT_MODEL))
		return {};
	const concrete = summary.concreteValue;
	if (summary.state === "not-observed" || !concrete || !modelProviderPrefix(concrete)) return {};
	if (summary.state !== "observed") return { concrete };
	return { concrete, observedModel: concrete, observedReason: summary.routeReason };
}

/**
 * Whether a model-menu entry may be written into the instance-wide default or
 * summary model slots. Meta sentinels are excluded: assigning "follow default"
 * as the default model (or "follow summary" as either slot) creates a circular
 * definition the resolver cannot break. "Follow parent" is subagent-only and
 * has no meaning in an instance-wide slot.
 */
export function canAssignGlobalModelRole(value: string | null | undefined): boolean {
	const selection = parseModelSelection(value);
	return !!selection && selection.kind !== "follow";
}

/** The trigger renders the source separately. Strip just its prefix, not a gateway channel. */
export function modelMenuTriggerLabel(value: string, label = value): string {
	const colon = value.indexOf(":");
	return colon > 0 && label === value ? value.slice(colon + 1) : label;
}

/** Distinguish bindings even when a gateway serves the same model on two channels.
 * A closed trigger may have only a runtime summary, not a loaded directory. */
export function modelMenuSourceLabel(
	name: string,
	value: string | null | undefined,
	rows: readonly ModelOption[],
	summary?: Pick<RuntimeModelSummary, "concreteValue" | "channel">,
): string {
	if (!value) return name;
	const channel =
		rows.find((row) => row.value === value)?.channel ??
		(summary?.concreteValue === value ? summary.channel : undefined);
	return channel && channel !== name ? `${name} · ${channel}` : name;
}

/** Resolve a previous automatic ID for display only. Never rewrite the stored draft. */
export function modelMenuSelection(
	currentModel: string | null | undefined,
	aliases?: ReadonlyMap<string, string>,
) {
	const value = currentModel?.trim() || FOLLOW_DEFAULT_MODEL;
	return aliases?.get(value) ?? value;
}

/** Role groups stay pinned above the provider groups independent of UI language. */
const FIXED_MODEL_GROUP_ORDER: readonly string[] = ["__default__", "__summary__", "__auto__"];

/** Group key prefix for auto models of one vendor family (`__auto__:claude`). */
export const AUTO_FAMILY_GROUP_PREFIX = "__auto__:";

/** How the catalog's family ids are written for people; others are title-cased. */
const FAMILY_LABELS: Record<string, string> = {
	gpt: "GPT",
	claude: "Claude",
	gemini: "Gemini",
	glm: "GLM",
	grok: "Grok",
	deepseek: "DeepSeek",
	kimi: "Kimi",
	minimax: "MiniMax",
	cursor: "Cursor",
};

export function familyLabel(family: string): string {
	return FAMILY_LABELS[family] ?? `${family.charAt(0).toUpperCase()}${family.slice(1)}`;
}

/**
 * Order model-menu groups: the fixed role groups first (in
 * FIXED_MODEL_GROUP_ORDER order), then every remaining group alphabetically by
 * its display label.
 *
 * Labels rather than raw provider prefixes are compared, because the list the
 * user reads is the label column: sorting by prefix would put "xiaomi" before
 * "Xiaomi" and scatter gateway ids that do not match their brand name.
 */
export function orderModelGroupEntries<T>(
	entries: ReadonlyArray<readonly [string, T]>,
	labelOf: (provider: string) => string,
): Array<readonly [string, T]> {
	// Vendor groups of auto models (`__auto__:<family>`) take the `__auto__` slot.
	const fixedRank = (provider: string) =>
		FIXED_MODEL_GROUP_ORDER.indexOf(
			provider.startsWith(AUTO_FAMILY_GROUP_PREFIX) ? "__auto__" : provider,
		);
	return [...entries].sort(([a], [b]) => {
		const rankA = fixedRank(a);
		const rankB = fixedRank(b);
		if (rankA !== -1 || rankB !== -1) {
			if (rankA === -1) return 1;
			if (rankB === -1) return -1;
			if (rankA !== rankB) return rankA - rankB;
			// Two vendor groups: by label, with "other models" (no family) last.
			const otherA = a === AUTO_FAMILY_GROUP_PREFIX;
			const otherB = b === AUTO_FAMILY_GROUP_PREFIX;
			if (otherA !== otherB) return otherA ? 1 : -1;
			return labelOf(a).localeCompare(labelOf(b));
		}
		return labelOf(a).localeCompare(labelOf(b));
	});
}

/** Never shrink the dropdown below this, even if the visible area is tiny. */
const MODEL_MENU_MIN_HEIGHT_PX = 96;
/** Upper bound matching the historical fixed cap on large screens. */
const MODEL_MENU_MAX_HEIGHT = "60vh";

/**
 * Clamp a model dropdown's height to the space the viewport actually has.
 *
 * A fixed `60vh` cap is measured against the layout viewport, which the mobile
 * virtual keyboard does not shrink. floating-ui's `size` middleware reads the
 * visual viewport, so `availableHeight` already excludes the keyboard. Clamping
 * the dropdown keeps both the sticky search header and the list on screen.
 */
export function applyModelMenuMaxHeight(floating: HTMLElement, availableHeight: number) {
	const available = Math.max(MODEL_MENU_MIN_HEIGHT_PX, Math.floor(availableHeight));
	floating.style.maxHeight = `min(${MODEL_MENU_MAX_HEIGHT}, ${available}px)`;
}

/**
 * Props shared by every model dropdown `<Menu>`.
 *
 * `preventPositionChangeWhenVisible: false` lets the dropdown flip sides while
 * open: when the keyboard appears the side it opened on may no longer have room,
 * and a placement locked at open time would leave it squeezed under the keyboard
 * even though the other side of the trigger is free.
 */
export const MODEL_MENU_POSITIONING = {
	width: "min(362px, calc(100vw - 16px))",
	preventPositionChangeWhenVisible: false,
	middlewares: {
		flip: true,
		shift: true,
		size: {
			padding: 8,
			apply({ elements, availableHeight }) {
				applyModelMenuMaxHeight(elements.floating, availableHeight);
			},
		},
	},
} satisfies Pick<MenuProps, "width" | "preventPositionChangeWhenVisible" | "middlewares">;

/**
 * Touch devices open the virtual keyboard on focus, which on Android happens even
 * for the programmatic focus that follows a tap. Auto-focusing the search field
 * there would pop the keyboard over the list the user opened the menu to browse.
 */
export function shouldAutoFocusModelFilter(targetWindow: Window = window): boolean {
	return targetWindow.matchMedia?.("(hover: none), (pointer: coarse)").matches !== true;
}

/** Scroll only the dropdown, leaving the page and message list untouched. */
export function centerModelMenuSelection(
	container: HTMLElement,
	item: HTMLElement,
	headerHeight: number,
) {
	const viewport = container.getBoundingClientRect();
	const row = item.getBoundingClientRect();
	const visibleHeight = Math.max(0, container.clientHeight - headerHeight);
	container.scrollTop = Math.max(
		0,
		Math.min(
			container.scrollHeight - container.clientHeight,
			container.scrollTop +
				row.top -
				viewport.top -
				container.clientTop -
				headerHeight -
				(visibleHeight - row.height) / 2,
		),
	);
}

/**
 * Keep keyboard focus visible below the sticky search header. Native `focus()`
 * treats rows behind a sticky sibling as already inside the scrollport and
 * leaves them covered.
 */
export function revealModelMenuItemBelowHeader(
	container: HTMLElement,
	item: HTMLElement,
	headerHeight: number,
) {
	if (headerHeight <= 0) return;
	const viewport = container.getBoundingClientRect();
	const row = item.getBoundingClientRect();
	const visibleTop = viewport.top + container.clientTop + headerHeight;
	if (row.top < visibleTop) {
		container.scrollTop = Math.max(0, container.scrollTop - (visibleTop - row.top));
	}
}

/**
 * Reference price of an `auto:` source, as "$X / 1M tokens" text (input + output per million).
 * Null when the catalog has no price for it; such a source is never shown as free.
 */
export function formatReferencePrice(perMillion: number | undefined): string | null {
	if (perMillion === undefined || !Number.isFinite(perMillion) || perMillion < 0) return null;
	const digits = perMillion >= 10 ? 0 : perMillion >= 1 ? 1 : 2;
	return `$${perMillion.toFixed(digits)}`;
}

/** Both views share one availability check. The concrete and automatic catalogs can
 * refresh independently; neither a stale route nor a manual-only pin revives an auto row. */
export function modelMenuOptions(options: ModelOption[]) {
	const byValue = new Map<string, ModelOption>();
	for (const model of options) {
		if (parseModelSelection(model.value)) byValue.set(model.value, model);
	}
	for (const model of byValue.values()) {
		if (!model.autoSources) continue;
		const sources = model.autoSources.map((source) => {
			const item = byValue.get(source.value);
			// `inputLimited` only sorts a source last for automatic routing; it can still serve.
			const available = source.available && item?.available !== false && !item?.catalogMissing;
			if (!item || !available) {
				byValue.set(source.value, {
					...(item ?? { value: source.value, provider: source.provider, label: model.label }),
					available,
				});
			}
			return available === source.available ? source : { ...source, available };
		});
		if (
			sources.some((source, i) => source !== model.autoSources?.[i]) ||
			!sources.some((source) => source.available)
		) {
			byValue.set(model.value, {
				...model,
				autoSources: sources,
				available: model.available !== false && sources.some((source) => source.available),
			});
		}
	}
	return byValue;
}

const normalizeSearch = (value: string) => value.trim().toLowerCase().replace(/\s+/gu, " ");

/** Provider intent is exact, unlike the normal substring filter. The index links a pin
 * only to its own logical name, not to the names of the model's other providers. */
export function createModelMenuSearch(
	byValue: ReadonlyMap<string, ModelOption>,
	labels: Record<string, string>,
) {
	const providers = new Set<string>();
	const concreteIds = new Set<string>();
	const modelNames = new Set<string>();
	const index = new Map<string, string>();
	const bindings = new Map<string, ModelOption>();
	for (const model of byValue.values()) {
		const prefix = modelProviderPrefix(model.value);
		if (prefix) {
			providers.add(prefix);
			concreteIds.add(normalizeSearch(model.value));
		}
		if (model.family) modelNames.add(normalizeSearch(model.family));
		if (!model.autoSources) continue;
		const id = normalizeSearch(model.value.slice("auto:".length));
		modelNames.add(id);
		modelNames.add(normalizeSearch(model.label));
		for (const word of id.split(/[-_./:]+/u)) modelNames.add(word);
		for (const source of model.autoSources) bindings.set(source.value, model);
		for (const value of model.manualSources ?? []) bindings.set(value, model);
	}
	for (const model of byValue.values()) {
		const parts = [modelSearchText(model, { providerLabels: labels })];
		const parent = bindings.get(model.value);
		if (parent) parts.push(parent.label, parent.family ?? "", parent.value.slice("auto:".length));
		if (model.autoSources) {
			parts.push(labels[`${AUTO_FAMILY_GROUP_PREFIX}${model.family ?? ""}`] ?? "");
			for (const key of [
				...model.autoSources.map((source) => source.value),
				...(model.manualSources ?? []),
			]) {
				const source = byValue.get(key);
				if (source) parts.push(modelSearchText(source, { providerLabels: labels }));
			}
		}
		index.set(model.value, normalizeSearch(parts.join(" ")));
	}
	const aliases = [...providers].flatMap((prefix) =>
		[prefix, labels[prefix]]
			.filter(Boolean)
			.map((name) => ({ prefix, name: normalizeSearch(name) })),
	);
	return (filter: string) => {
		const query = normalizeSearch(filter);
		const words = ` ${query} `;
		// A whole qualified value wins over a longer variant with the same prefix.
		const exact = concreteIds.has(query);
		const precise = exact && byValue.has(filter.trim());
		const qualified = [...providers].filter((prefix) =>
			words.includes(` ${normalizeSearch(prefix)}:`),
		);
		// A model family can also be a provider name. Require 'prefix:' to disambiguate it.
		const mentioned = aliases.filter(
			({ name }) => !modelNames.has(name) && words.includes(` ${name} `),
		);
		const longest = mentioned.reduce((n, item) => Math.max(n, item.name.length), 0);
		const names = mentioned.filter(({ name }) => name.length === longest);
		const prefixes = names.filter(({ prefix, name }) => name === normalizeSearch(prefix));
		const scoped = new Set(
			qualified.length
				? qualified
				: (prefixes.length ? prefixes : names).map(({ prefix }) => prefix),
		);
		const matches = createModelQueryMatcher(query);
		return {
			concrete: scoped.size > 0,
			matches(model: ModelOption) {
				if (exact)
					return precise ? model.value === filter.trim() : normalizeSearch(model.value) === query;
				if (!canAssignGlobalModelRole(model.value)) return false;
				if (scoped.size && !scoped.has(modelProviderPrefix(model.value) ?? "")) return false;
				return (
					matches(index.get(model.value) ?? "") ||
					(!model.autoSources &&
						!!model.manualSources?.some((value) => matches(index.get(value) ?? "")))
				);
			},
		};
	};
}

/** Auto sources stay reachable from their logical model, never twice in the list. */
export function groupModelOptions(options: readonly ModelOption[]): Map<string, ModelOption[]> {
	const groups = new Map<string, ModelOption[]>();
	for (const option of groupSelectableModels(options)) {
		const key =
			option.autoSources || (option.family && modelProviderPrefix(option.value))
				? `${AUTO_FAMILY_GROUP_PREFIX}${option.family ?? ""}`
				: (option.provider ?? "unknown");
		const list = groups.get(key);
		if (list) list.push(option);
		else groups.set(key, [option]);
	}
	return groups;
}
