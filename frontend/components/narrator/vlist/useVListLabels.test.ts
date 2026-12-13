/**
 * useVListLabels.test.ts — Locks the vlist localization contract.
 *
 * The vlist layers cannot import i18n (CONTRACT.md §0), so every user-visible
 * string reaches them through injection. The regressions this guards against are
 * both silent — a kind renders correct-looking ENGLISH instead of the active
 * language, with no type error and no crash:
 *
 *   1. A render kind that paints chrome but has no entry in `renderLabelsForKind`
 *      (and no explicit branch in the shell's injectRenderLabels).
 *   2. An adapter chrome key with no injected translation, silently falling back
 *      to SYSTEM_LABEL_FALLBACKS.
 *
 * The hook itself needs React + i18next, so these tests exercise the PURE parts:
 * the kind→bundle mapping and the adapter-key coverage (read from the module
 * source, which is what the shell actually passes).
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DANGER_COPY_KEYS } from "@shared/danger-copy";
import {
	reflectionTitleKeyPrefix,
	reflectionTitleKeySuffix,
} from "@shared/pretext-layout/reflection";
import { VLIST_ELEMENT_KINDS } from "./registry";
import { resolveRenderExtra } from "./render-registry";
import { adaptSegments } from "./segment-adapter";
import {
	reflectionTitleLabels,
	renderLabelsForKind,
	type VListRenderLabels,
} from "./useVListLabels";

/** A recognizable stub per bundle so mapping errors are visible. */
const STUB_LABELS = {
	reasoning: { tag: "reasoning" },
	toolCall: { tag: "toolCall" },
	toolCallGroup: { label: "group", statusLabel: "pending" },
	trace: { tag: "trace" },
	subagent: { tag: "subagent" },
	permission: { tag: "permission" },
	askUserQuestion: { tag: "askUserQuestion" },
	askInPassing: { tag: "askInPassing" },
	sidecar: { tag: "sidecar" },
	planCard: "plan",
} as unknown as VListRenderLabels;

/**
 * Kinds that legitimately receive NO `labels` bundle, with the reason. Anything
 * else must map to a bundle — that is the point of the test below.
 */
const NO_LABELS_KINDS: Record<string, string> = {
	// Pure text/geometry: all display text comes from the measured content.
	"message-bubble": "text comes from measured content",
	markdown: "text comes from measured content",
	media: "filenames / images only",
	"web-search": "query text comes from measured content",
	"system-simple": "card text composed by the adapter (ctx.labels)",
	"system-text": "card text composed by the adapter (ctx.labels)",
	"knowledge-hint": "entry titles come from measured content",
	"modeltrace-result": "renderer localizes footnote and empty fallback with useTranslation",
	// Localized through a dedicated shell branch instead of a `labels` bundle.
	"plan-card": "shell injects extra.label",
	// Header chrome (verdict / revision / action label) is composed by the adapter
	// (ctx.labels) and travels as data; the one render-layer string — the note for a body
	// cut at the parse ceiling — arrives as extra.truncatedLabel.
	"review-card": "adapter data + shell injects extra.truncatedLabel",
	// Body is measured markdown (already projected + localized by the adapter); its
	// only chrome is the speaker header node and the trailing note, both built by the
	// integration layer — the render layer imports no avatar and no i18n.
	"injection-bubble": "shell injects extra.header + extra.noteText",
	// Unlike render bundles, communication chrome travels in data.labels from
	// ctx.labels; the adapter → registry test below pins that separate route.
	"communication-bubble": "adapter injects data.labels; registry forwards extra.data",
	"tool-call-group": "shell injects extra.label + extra.statusLabel",
	// Count lines carry adapter-composed header text as DATA (it embeds the live
	// count), mapped onto render labels by resolveRenderExtra.
	"tool-run-count": "header text arrives as adapter data",
	"reasoning-count": "header text arrives as adapter data",
	// Usage rows are composed entirely by the shared formatter (numbers + fixed
	// ASCII units), so there is no translatable chrome to inject.
	"turn-usage": "lines composed by the shared turn-usage formatter",
	// RenderSubagentRecovery declares no `labels` prop: its card text is composed by
	// the adapter (ctx.labels) and its two buttons read the measured block data.
	"subagent-recovery": "card text composed by the adapter (ctx.labels)",
	// RenderRoundGroup receives its composed title via data and localizes button
	// chrome directly with useTranslation("narrator").
	"round-group": "composed title in data + renderer localizes chrome with useTranslation",
	// Team page rows: the team mode provider words the chip and the divider (projects i18n).
	"team-chip": "chip text composed by the team mode provider",
	"team-event": "divider text composed by the team mode provider",
};

describe("renderLabelsForKind — every chrome-painting kind is localizable", () => {
	it("maps each registered kind to a bundle or a documented exemption", () => {
		const unmapped: string[] = [];
		for (const kind of VLIST_ELEMENT_KINDS) {
			const labels = renderLabelsForKind(kind, STUB_LABELS);
			if (labels === undefined && !(kind in NO_LABELS_KINDS)) unmapped.push(kind);
		}
		expect(unmapped).toEqual([]);
	});

	it("does not hand a bundle to kinds documented as label-free", () => {
		// A stray mapping would send e.g. reasoning labels to a markdown block.
		for (const kind of Object.keys(NO_LABELS_KINDS)) {
			expect(renderLabelsForKind(kind, STUB_LABELS)).toBeUndefined();
		}
	});

	it("routes each chrome kind to its own bundle (no cross-wiring)", () => {
		expect(renderLabelsForKind("reasoning", STUB_LABELS)).toBe(STUB_LABELS.reasoning);
		expect(renderLabelsForKind("tool-call", STUB_LABELS)).toBe(STUB_LABELS.toolCall);
		expect(renderLabelsForKind("subagent-card", STUB_LABELS)).toBe(STUB_LABELS.subagent);
		expect(renderLabelsForKind("inline-permission", STUB_LABELS)).toBe(STUB_LABELS.permission);
		expect(renderLabelsForKind("ask-user-question", STUB_LABELS)).toBe(STUB_LABELS.askUserQuestion);
		expect(renderLabelsForKind("ask-in-passing", STUB_LABELS)).toBe(STUB_LABELS.askInPassing);
		// The two folded-trace kinds share one bundle (same CollapsibleTrace chrome).
		for (const kind of ["activity-trace", "reasoning-steps"] as const) {
			expect(renderLabelsForKind(kind, STUB_LABELS)).toBe(STUB_LABELS.trace);
		}
	});
});

describe("adapter chrome keys — every fallback has an injected translation", () => {
	it("keeps translation out of the per-tool summary resolver", () => {
		// This integration shell also owns queries, scrolling and subscriptions; the
		// real hook/summary behavior is exercised in useVListLabels.hook.test.tsx.
		const source = readFileSync(join(import.meta.dir, "PretextExactMessageList.tsx"), "utf8");
		const start = source.indexOf("const resolveExactToolSummary = useCallback(");
		const end = source.indexOf("const resolveExactSubagentRecentSummary", start);
		expect(start).toBeGreaterThan(0);
		expect(end).toBeGreaterThan(start);
		const resolver = source.slice(start, end);
		expect(resolver).not.toMatch(/\bt\(/);
		expect(resolver).toContain(
			"getSummary(call.toolName, call.inputJson, summaryMetadata, vlistLabels)",
		);
		expect(resolver).toContain("[vlistLabels]");
		expect(source.indexOf("= useVListLabels()")).toBeLessThan(start);
	});

	it("forwards communication chrome and receipt labels through adapter data", () => {
		const keys = [
			"sendAwaitReply",
			"communicationReceived",
			"communicationReplyReceived",
			"communicationTimeout",
			"communicationBroadcast",
			"communicationRecipientUnknown",
			"communicationRunning",
			"communicationNoRecipients",
			"communicationSuccess",
			"communicationError",
			"communicationCancelled",
			"communicationWaiting",
			"communicationViewFull",
			"communicationReceiptLegacy",
			"communicationReceiptUnavailable",
			"communicationReceiptError",
		];
		const labels = Object.fromEntries(keys.map((key) => [key, `localized:${key}`]));
		const [spec] = adaptSegments(
			[
				{
					kind: "tool-run",
					items: [
						{
							blockIndex: 0,
							isSubagent: false,
							tc: {
								toolUseId: "send-labels",
								toolName: "Send",
								status: "success",
								inputJson: { id: "worker", message: "hello" },
							},
						},
					],
					sourceMessages: [],
				},
			],
			{ lod: 5, labels },
		);
		expect(spec?.kind).toBe("communication-bubble");
		if (!spec) throw new Error("missing communication bubble");
		expect(resolveRenderExtra(spec).data).toMatchObject({ labels });
		const source = readFileSync(join(import.meta.dir, "useVListLabels.ts"), "utf8");
		for (const key of keys) expect(source).toContain(`${key}: t("${key}")`);
	});

	it("injects every SYSTEM_LABEL_FALLBACKS key", () => {
		// The adapter falls back to English for any key the shell fails to inject,
		// so the fallback table is the authoritative list of what must be injected.
		const adapterSrc = readFileSync(
			join(import.meta.dir, "../../../../shared/pretext-layout/segment-adapter.ts"),
			"utf8",
		);
		const table = adapterSrc.slice(
			adapterSrc.indexOf("const SYSTEM_LABEL_FALLBACKS"),
			adapterSrc.indexOf("/** Resolve a system-card chrome label"),
		);
		// Underscored keys (`reviewVerdict_*`, `communicationWarning_*`, `status_*`) are
		// matched too: they are built by concatenation in the adapter, which makes a
		// dropped injection MORE likely to go unnoticed, not less.
		const fallbackKeys = [...table.matchAll(/^\t([A-Za-z][A-Za-z0-9_]*):/gm)].map((m) => m[1]);
		// Sanity-check the extraction itself before asserting on it.
		expect(fallbackKeys.length).toBeGreaterThan(20);
		expect(fallbackKeys).toContain("activityTraceCount");

		const hookSrc = readFileSync(join(import.meta.dir, "useVListLabels.ts"), "utf8");
		const injected = hookSrc.slice(
			hookSrc.indexOf("const adapterLabels"),
			hookSrc.indexOf("const renderLabels"),
		);
		// The reflection titles and danger assessment copy are injected as generated
		// matrices rather than one literal entry each, so ask the real generators
		// which keys they cover. A key dropped from those matrices still fails this
		// guard via the literal-entry check below.
		const generated = new Set(Object.keys(reflectionTitleLabels((key) => key)));
		for (const key of DANGER_COPY_KEYS) generated.add(key);
		const missing = fallbackKeys.filter(
			(key) => !generated.has(key) && !new RegExp(`\\b${key}:`).test(injected),
		);
		expect(missing).toEqual([]);
		// Generated matrices must actually be spread into the hook, not merely defined.
		expect(hookSrc).toContain("...dangerCopyLabels(t)");
		expect(hookSrc).toContain("...reflectionTitleLabels(t)");
	});

	it("generates a title for every reflection kind × status the adapter can request", () => {
		// The adapter builds `${prefix}Reflection${Suffix}` from the shared helpers,
		// so the generated bundle must cover their full cross product — a missing key
		// would silently measure the English fallback while painting it too.
		const labels = reflectionTitleLabels((key) => key);
		const kinds = [
			"danger_reflection",
			"plan_reflection",
			"question_reflection",
			"task_reflection",
		] as const;
		const statuses = ["running", "awaiting_user", "confirmed", "cancelled", "aborted"] as const;
		for (const kind of kinds) {
			for (const status of statuses) {
				const key = `${reflectionTitleKeyPrefix(kind)}Reflection${reflectionTitleKeySuffix(status)}`;
				expect(labels[key]).toBe(key);
			}
		}
	});
});
