import { describe, expect, it } from "bun:test";
import { DRAWIO_MAX_CHANGED_CELL_IDS } from "@shared/drawio";
import {
	buildConfigureMessage,
	buildLoadMessage,
	createDebouncer,
	DRAWIO_EDITOR_CONFIG,
	decideAfterAutosave,
	decideOnRemoteChange,
	parseEmbedMessage,
	serializeEmbedCommand,
	shouldAutoOpen,
} from "./drawio-session-sync";

describe("parseEmbedMessage", () => {
	it("recognises the lifecycle events the panel drives on", () => {
		expect(parseEmbedMessage({ event: "init" })).toEqual({ kind: "init" });
		expect(parseEmbedMessage({ event: "configure" })).toEqual({ kind: "configure" });
	});

	it("carries the xml of save and autosave", () => {
		expect(parseEmbedMessage({ event: "save", xml: "<mxfile/>" })).toEqual({
			kind: "save",
			xml: "<mxfile/>",
		});
		expect(parseEmbedMessage({ event: "autosave", xml: "<mxfile>a</mxfile>" })).toEqual({
			kind: "autosave",
			xml: "<mxfile>a</mxfile>",
		});
	});

	it("parses export results", () => {
		expect(parseEmbedMessage({ event: "export", data: "base64…", format: "png" })).toEqual({
			kind: "export",
			data: "base64…",
			format: "png",
		});
	});

	it("passes unknown-but-named events through instead of dropping them", () => {
		const parsed = parseEmbedMessage({ event: "shapeSelected", data: { id: "a" } });
		expect(parsed.kind).toBe("event");
		if (parsed.kind !== "event") throw new Error("unreachable");
		expect(parsed.name).toBe("shapeSelected");
	});

	it("parses JSON-stringified messages emitted by draw.io proto=json", () => {
		expect(parseEmbedMessage(JSON.stringify({ event: "configure" }))).toEqual({
			kind: "configure",
		});
		expect(parseEmbedMessage(JSON.stringify({ event: "init" }))).toEqual({ kind: "init" });
		expect(
			parseEmbedMessage(JSON.stringify({ event: "autosave", xml: "<mxfile>s</mxfile>" })),
		).toEqual({ kind: "autosave", xml: "<mxfile>s</mxfile>" });
		expect(parseEmbedMessage("{not-valid-json")).toEqual({ kind: "unknown" });
	});

	it("returns unknown for malformed input rather than throwing", () => {
		for (const raw of [null, undefined, 42, "init", [], {}, { event: 7 }]) {
			expect(parseEmbedMessage(raw)).toEqual({ kind: "unknown" });
		}
	});

	it("treats save/autosave without a usable xml as unknown", () => {
		// A missing xml must not become an empty document: that would overwrite the server.
		for (const event of ["save", "autosave"]) {
			expect(parseEmbedMessage({ event })).toEqual({ kind: "unknown" });
			expect(parseEmbedMessage({ event, xml: 12 })).toEqual({ kind: "unknown" });
		}
	});
});

describe("outbound messages", () => {
	it("builds a load message with autosave on", () => {
		expect(buildLoadMessage("<mxfile/>")).toEqual({
			action: "load",
			xml: "<mxfile/>",
			autosave: true,
		});
		expect(buildLoadMessage("<mxfile/>", false).autosave).toBe(false);
	});

	it("disables every outbound integration in the configure payload", () => {
		const message = buildConfigureMessage();
		expect(message.action).toBe("configure");
		// Cloud storage, anonymous stats and the update checker are what leak content or
		// nag the user; each must be explicitly off, not merely absent.
		expect(message.config.enableSync).toBe(false);
		expect(message.config.googleAppId).toBe("");
		expect(message.config.enableGoogle).toBe(false);
		expect(message.config.enableMicrosoft).toBe(false);
		expect(message.config.enableDropbox).toBe(false);
		expect(message.config.enableOneDrive).toBe(false);
		expect(message.config.enableGapi).toBe(false);
		expect(message.config.enableGraph).toBe(false);
		expect(message.config.update).toBe(false);
		expect(message.config.checkUpdate).toBe(false);
		expect(message.config.enableUsageStats).toBe(false);
		expect(message.config.defaultFonts).toBe("");
		expect(message.config.libraries).toBe(false);
	});

	it("serializes outbound commands as JSON strings for proto=json", () => {
		const raw = serializeEmbedCommand(buildLoadMessage("<mxfile/>"));
		expect(typeof raw).toBe("string");
		expect(JSON.parse(raw)).toEqual({ action: "load", xml: "<mxfile/>", autosave: true });
	});

	it("pins background and grid so exports do not follow the theme", () => {
		expect(DRAWIO_EDITOR_CONFIG.background).toBe("#ffffff");
		expect(DRAWIO_EDITOR_CONFIG.grid).toBe(true);
		expect(DRAWIO_EDITOR_CONFIG.noSaveBtn).toBe(true);
		expect(DRAWIO_EDITOR_CONFIG.noExitBtn).toBe(true);
	});
});

describe("decideAfterAutosave", () => {
	it("applies the new revision on 200", () => {
		expect(decideAfterAutosave({ conflict: false, revision: 5 })).toEqual({
			action: "apply-local",
			revision: 5,
		});
	});

	it("reloads the server document on 409", () => {
		expect(decideAfterAutosave({ conflict: true, revision: 6, updatedBy: "agent" })).toEqual({
			action: "reload-server",
			reason: "conflict",
			revision: 6,
			updatedBy: "agent",
		});
	});

	it("defaults a conflicting author to agent when the server omits it", () => {
		const decision = decideAfterAutosave({ conflict: true, revision: 2 });
		expect(decision).toMatchObject({ action: "reload-server", updatedBy: "agent" });
	});
});

describe("decideOnRemoteChange", () => {
	const base = { sessionId: "s1", updatedBy: "agent" };

	it("ignores a repeat of the revision already held", () => {
		expect(
			decideOnRemoteChange({
				incoming: { ...base, revision: 3 },
				localRevision: 3,
				pendingEdit: false,
			}),
		).toEqual({ action: "ignore", reason: "same-revision" });
	});

	it("waits out a pending edit before deciding", () => {
		// Our own broadcast must not reload the canvas under the user's cursor.
		expect(
			decideOnRemoteChange({
				incoming: { ...base, revision: 9, changedCellIds: ["a"] },
				localRevision: 3,
				pendingEdit: true,
			}),
		).toEqual({ action: "ignore", reason: "pending-edit" });
	});

	it("reloads on a newer revision and forwards the changed cells", () => {
		const decision = decideOnRemoteChange({
			incoming: { ...base, revision: 4, changedCellIds: ["a", "b"] },
			localRevision: 3,
			pendingEdit: false,
		});
		expect(decision).toEqual({
			action: "reload",
			revision: 4,
			updatedBy: "agent",
			changedCellIds: ["a", "b"],
			highlight: true,
		});
	});

	it("reloads without highlight when the server sent no changed cells", () => {
		const decision = decideOnRemoteChange({
			incoming: { ...base, revision: 4 },
			localRevision: 3,
			pendingEdit: false,
		});
		expect(decision).toMatchObject({ action: "reload", changedCellIds: [], highlight: false });
	});

	it("truncates changed cell ids to the wire budget", () => {
		const many = Array.from({ length: DRAWIO_MAX_CHANGED_CELL_IDS + 25 }, (_, i) => `c${i}`);
		const decision = decideOnRemoteChange({
			incoming: { ...base, revision: 4, changedCellIds: many },
			localRevision: 3,
			pendingEdit: false,
		});
		if (decision.action !== "reload") throw new Error("expected reload");
		expect(decision.changedCellIds).toHaveLength(DRAWIO_MAX_CHANGED_CELL_IDS);
		expect(decision.changedCellIds[0]).toBe("c0");
	});

	it("drops empty ids before truncating", () => {
		const decision = decideOnRemoteChange({
			incoming: { ...base, revision: 4, changedCellIds: ["", "a", ""] },
			localRevision: 3,
			pendingEdit: false,
		});
		if (decision.action !== "reload") throw new Error("expected reload");
		expect(decision.changedCellIds).toEqual(["a"]);
	});

	it("asks for a resync when the server is behind the local baseline", () => {
		// Silence here would leave the panel showing a document the server no longer has.
		expect(
			decideOnRemoteChange({
				incoming: { ...base, revision: 2 },
				localRevision: 5,
				pendingEdit: false,
			}),
		).toEqual({ action: "resync", localRevision: 5, serverRevision: 2 });
	});

	it("reloads for a same-source other window (updatedBy user) too", () => {
		const decision = decideOnRemoteChange({
			incoming: { sessionId: "s1", revision: 4, updatedBy: "user" },
			localRevision: 3,
			pendingEdit: false,
		});
		expect(decision).toMatchObject({ action: "reload", updatedBy: "user" });
	});
});

describe("shouldAutoOpen", () => {
	it("opens a session the panel has never seen", () => {
		expect(shouldAutoOpen(new Set(), "s1")).toBe(true);
	});

	it("never reopens a session the user already dismissed", () => {
		expect(shouldAutoOpen(new Set(["s1"]), "s1")).toBe(false);
	});

	it("ignores an empty session id", () => {
		expect(shouldAutoOpen(new Set(), "")).toBe(false);
	});
});

describe("createDebouncer", () => {
	/** A controllable clock, so the tests do not sleep. */
	function fakeTimers() {
		const timers = new Map<number, () => void>();
		let next = 1;
		return {
			setTimeout: (fn: () => void) => {
				const id = next++;
				timers.set(id, fn);
				return id as unknown as ReturnType<typeof setTimeout>;
			},
			clearTimeout: (id: ReturnType<typeof setTimeout>) => {
				timers.delete(id as unknown as number);
			},
			runAll: () => {
				const pending = [...timers.entries()];
				timers.clear();
				for (const [, fn] of pending) fn();
			},
			size: () => timers.size,
		};
	}

	function withFakeTimers<T>(body: (timers: ReturnType<typeof fakeTimers>) => T): T {
		const timers = fakeTimers();
		const originalSet = globalThis.setTimeout;
		const originalClear = globalThis.clearTimeout;
		// biome-ignore lint/suspicious/noExplicitAny: swapping the timer implementation
		globalThis.setTimeout = timers.setTimeout as any;
		// biome-ignore lint/suspicious/noExplicitAny: swapping the timer implementation
		globalThis.clearTimeout = timers.clearTimeout as any;
		try {
			return body(timers);
		} finally {
			globalThis.setTimeout = originalSet;
			globalThis.clearTimeout = originalClear;
		}
	}

	it("collapses a burst into the last argument", () => {
		withFakeTimers((timers) => {
			const calls: string[] = [];
			const debounced = createDebouncer<[string]>(600, (value) => calls.push(value));
			debounced("a");
			debounced("b");
			debounced("c");
			expect(calls).toEqual([]);
			expect(debounced.pending()).toBe(true);
			timers.runAll();
			expect(calls).toEqual(["c"]);
			expect(debounced.pending()).toBe(false);
		});
	});

	it("cancel drops the pending call", () => {
		withFakeTimers((timers) => {
			const calls: string[] = [];
			const debounced = createDebouncer<[string]>(600, (value) => calls.push(value));
			debounced("a");
			debounced.cancel();
			expect(timers.size()).toBe(0);
			expect(debounced.pending()).toBe(false);
			timers.runAll();
			expect(calls).toEqual([]);
		});
	});

	it("flush sends the last edit before a teardown", () => {
		// The edit inside the debounce window must not be lost when the panel unmounts.
		withFakeTimers(() => {
			const calls: string[] = [];
			const debounced = createDebouncer<[string]>(600, (value) => calls.push(value));
			debounced("last");
			debounced.flush();
			expect(calls).toEqual(["last"]);
			expect(debounced.pending()).toBe(false);
		});
	});

	it("flush without a pending call is a no-op", () => {
		withFakeTimers(() => {
			const calls: string[] = [];
			const debounced = createDebouncer<[string]>(600, (value) => calls.push(value));
			debounced.flush();
			expect(calls).toEqual([]);
		});
	});
});
