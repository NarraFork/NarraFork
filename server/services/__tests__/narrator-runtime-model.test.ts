import { describe, expect, test } from "bun:test";
import { eventBus } from "../../lib/event-bus";
import {
	type ActiveNarrator,
	activeNarrators,
	clearNarratorRuntimeModel,
	getNarratorRuntimeModel,
	prepareRuntimeModelObservation,
	recordNarratorRuntimeModel,
	resetActiveUpstreamSession,
} from "../narrator-session-state";

describe("narrator runtime model cache", () => {
	test("attributes the latest concrete source to the auto selection, not a pin to that source", () => {
		const narratorId = `runtime-model-${crypto.randomUUID()}`;
		const selection = "auto:gpt-5.4";
		const pin = "gateway:codex:gpt-5.4";
		try {
			recordNarratorRuntimeModel(narratorId, selection, "openai", "gpt-5.4", "openai:gpt-5.4");
			recordNarratorRuntimeModel(narratorId, selection, "gateway", "codex:gpt-5.4", pin);
			// A stale HTTP read of a different selection must not delete the newer runtime fact.
			expect(getNarratorRuntimeModel(narratorId, pin)).toBeNull();
			expect(getNarratorRuntimeModel(narratorId, selection)).toMatchObject({
				requestedModel: selection,
				provider: "gateway",
				model: "codex:gpt-5.4",
				concreteValue: pin,
			});
		} finally {
			clearNarratorRuntimeModel(narratorId);
		}
	});

	test("emits data-free source markers for unknown to B to C, not timestamp-only records", () => {
		const narratorId = `runtime-markers-${crypto.randomUUID()}`;
		const other = `other-${crypto.randomUUID()}`;
		const frames: unknown[] = [];
		const listener = (event: { narratorId: string; message: unknown }) => {
			if (event.narratorId === narratorId) frames.push(event.message);
		};
		eventBus.on("narrator:ws_broadcast", listener);
		try {
			recordNarratorRuntimeModel(narratorId, "auto:example", "B", "example", "B:example", 1);
			expect(frames).toEqual([{ type: "runtime_model_changed", narratorId }]);
			recordNarratorRuntimeModel(narratorId, "auto:example", "B", "example", "B:example", 2);
			expect(frames).toHaveLength(1);
			recordNarratorRuntimeModel(other, "auto:example", "C", "example", "C:example", 2);
			expect(frames).toHaveLength(1);
			recordNarratorRuntimeModel(narratorId, "auto:example", "C", "example", "C:example", 2);
			expect(frames).toEqual([
				{ type: "runtime_model_changed", narratorId },
				{ type: "runtime_model_changed", narratorId },
			]);
		} finally {
			eventBus.off("narrator:ws_broadcast", listener);
			clearNarratorRuntimeModel(narratorId);
			clearNarratorRuntimeModel(other);
		}
	});

	test("dispatch verifies a frozen source and compact fences off late callbacks", () => {
		const narratorId = `runtime-epoch-${crypto.randomUUID()}`;
		const selection = "auto:example";
		const active = {
			narratorId,
			alive: true,
			_modelSelectionRef: selection,
			_settingsRevision: 1,
			model: "gateway:channel:model",
			provider: "gateway",
			_autoRoute: { value: "gateway:channel:model", reason: "price" },
		} as ActiveNarrator;
		const read = () => getNarratorRuntimeModel(narratorId, selection);
		activeNarrators.set(narratorId, active);
		try {
			const start = prepareRuntimeModelObservation(active);
			start({ provider: "other", model: "channel:model" });
			start({ provider: "gateway", model: "different" });
			expect(read()).toBeNull();
			// A new selection made during asynchronous preparation cannot rewrite the old one.
			active._modelSelectionRef = "manual:next";
			active._autoRoute = undefined;
			active._settingsRevision = 2;
			active.provider = "manual";
			active.model = "manual:next";
			start({ provider: "gateway", model: "channel:model" });
			expect(read()).toMatchObject({
				model: "channel:model",
				provider: "gateway",
				concreteValue: "gateway:channel:model",
				routeReason: "price",
				settingsRevision: 1,
			});
			expect(getNarratorRuntimeModel(narratorId, "manual:next")).toBeNull();
			expect(resetActiveUpstreamSession(narratorId)).toBe(true);
			start({ provider: "gateway", model: "gateway:channel:model" });
			expect(read()).toBeNull();
			expect(active._lastRequestProvider).toBeUndefined();
		} finally {
			activeNarrators.delete(narratorId);
			clearNarratorRuntimeModel(narratorId);
		}
	});

	test("reason changes invalidate the summary even on the same source", () => {
		const narratorId = `runtime-reason-${crypto.randomUUID()}`;
		const frames: unknown[] = [];
		const listener = (event: { narratorId: string; message: unknown }) => {
			if (event.narratorId === narratorId) frames.push(event.message);
		};
		eventBus.on("narrator:ws_broadcast", listener);
		try {
			for (const reason of ["order", "sticky", "sticky"] as const) {
				recordNarratorRuntimeModel(narratorId, "auto:m", "A", "m", "A:m", 1, reason);
			}
			expect(resetActiveUpstreamSession(narratorId)).toBe(false);
			expect(getNarratorRuntimeModel(narratorId, "auto:m")).toBeNull();
			expect(frames).toEqual(Array(3).fill({ type: "runtime_model_changed", narratorId }));
		} finally {
			eventBus.off("narrator:ws_broadcast", listener);
			clearNarratorRuntimeModel(narratorId);
		}
	});

	test("evicts the oldest entries when the bounded cache is full", () => {
		const prefix = `runtime-model-bound-${crypto.randomUUID()}`;
		for (let index = 0; index <= 256; index++) {
			recordNarratorRuntimeModel(`${prefix}-${index}`, "__default__", "openai", `model-${index}`);
		}

		expect(getNarratorRuntimeModel(`${prefix}-0`, "__default__")).toBeNull();
		expect(getNarratorRuntimeModel(`${prefix}-256`, "__default__")?.model).toBe("model-256");
		for (let index = 0; index <= 256; index++) {
			clearNarratorRuntimeModel(`${prefix}-${index}`);
		}
	});
});
