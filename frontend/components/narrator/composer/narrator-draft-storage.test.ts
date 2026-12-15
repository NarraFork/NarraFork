import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
	flush,
	resetSessionStoreForTest,
	SESSION_STORE_LIMITS,
	writeSession,
} from "@frontend/lib/session-store";
import { type ComposerDocument, composerDocumentText } from "@shared/composer-document";
import type { FileReference } from "@shared/file-reference";
import { getDraftImageAttachmentKey } from "./draft-image-attachments";
import { insertFileReference } from "./file-reference-input";
import {
	canHydrateNarratorDraftFromMeta,
	cleanupLegacyNarratorInputStorage,
	getNarratorDraftStorageId,
	getNarratorInputDraftKey,
	getNarratorInputHistoryKey,
	isAcknowledgedNarratorDraft,
	MAX_LOCAL_DRAFT_MIRROR_CHARS,
	persistNarratorInputDraft,
	purgeLegacyNarratorInputStorage,
	readNarratorInputDraft,
	resolveHydratedNarratorDraft,
} from "./narrator-draft-storage";

const globalObject = globalThis as typeof globalThis & { sessionStorage?: Storage };
const originalSessionStorage = globalObject.sessionStorage;
let values = new Map<string, string>();

beforeEach(() => {
	values = new Map();
	Object.defineProperty(globalObject, "sessionStorage", {
		configurable: true,
		value: {
			get length() {
				return values.size;
			},
			clear: () => values.clear(),
			getItem: (key: string) => values.get(key) ?? null,
			key: (index: number) => [...values.keys()][index] ?? null,
			removeItem: (key: string) => values.delete(key),
			setItem: (key: string, value: string) => values.set(key, value),
		} satisfies Storage,
	});
	resetSessionStoreForTest();
});

afterAll(() => {
	if (originalSessionStorage === undefined) {
		Reflect.deleteProperty(globalObject, "sessionStorage");
	} else {
		Object.defineProperty(globalObject, "sessionStorage", {
			configurable: true,
			value: originalSessionStorage,
		});
	}
});

describe("rich draft lifecycle", () => {
	const doc: ComposerDocument = {
		version: 1,
		assets: [
			{ id: "image-resource", kind: "image", name: "a.png", size: 1, mimeType: "image/png" },
		],
		paragraphs: [
			{ children: [{ type: "attachment", id: "image-node", assetId: "image-resource" }] },
		],
	};
	test("mirrors attachment-only layout with its acknowledged revision", () => {
		const input = { ...composerDocumentText(doc), composerDocument: doc };
		expect(
			persistNarratorInputDraft("u", "n", input.text, 3, "now", input.fileReferences, input, doc),
		).toBe(true);
		const stored = readNarratorInputDraft("u", "n");
		expect(stored.composerDocument).toEqual(doc);
		expect(stored.syncedRevision).toBe(3);
		expect(canHydrateNarratorDraftFromMeta(stored, { hasDraft: true, revision: 3 })).toBe(true);
	});
	test("layout-only changes cannot claim an older acknowledgement", () => {
		const moved: ComposerDocument = { ...doc, paragraphs: [{ children: [] }, ...doc.paragraphs] };
		const projection = composerDocumentText(moved);
		persistNarratorInputDraft(
			"u",
			"n",
			projection.text,
			3,
			"now",
			[],
			{ text: projection.text, fileReferences: [], composerDocument: doc },
			moved,
		);
		expect(readNarratorInputDraft("u", "n").unsynced).toBe(true);
	});
	test("new server layout hydrates and a newer clear removes the old one", () => {
		const local = {
			text: "",
			serverRevision: 1,
			serverUpdatedAt: "then",
			syncedRevision: 1,
			composerDocument: doc,
		};
		const hydrated = resolveHydratedNarratorDraft({
			local,
			serverText: "",
			serverComposerDocument: doc,
			serverRevision: 2,
			currentInput: "",
			localChangedSinceRequest: false,
		});
		expect(hydrated.composerDocument).toEqual(doc);
		const cleared = resolveHydratedNarratorDraft({
			local,
			serverText: "",
			serverRevision: 2,
			currentInput: "",
			localChangedSinceRequest: false,
		});
		expect(cleared.composerDocument).toBeUndefined();
	});
	test("late hydrate preserves layout typed during the request", () => {
		const current: ComposerDocument = {
			...doc,
			paragraphs: [
				{
					children: [{ type: "attachment", id: "different-occurrence", assetId: "image-resource" }],
				},
			],
		};
		const result = resolveHydratedNarratorDraft({
			local: { text: "", serverRevision: 1, serverUpdatedAt: "then" },
			serverText: "",
			serverComposerDocument: doc,
			serverRevision: 2,
			currentInput: "",
			currentComposerDocument: current,
			localChangedSinceRequest: true,
		});
		expect(result.composerDocument).toEqual(current);
	});
	test("a stale projection drops the mirror rather than claiming lossless persistence", () => {
		persistNarratorInputDraft("u", "n", "old", 1, "then");
		expect(persistNarratorInputDraft("u", "n", "different", 1, "then", [], null, doc)).toBe(false);
		expect(readNarratorInputDraft("u", "n").text).toBe("");
	});
});

describe("narrator draft browser isolation", () => {
	test("uses different text, history, and image keys for different users", () => {
		expect(getNarratorInputDraftKey("user-a", "narrator-1")).not.toBe(
			getNarratorInputDraftKey("user-b", "narrator-1"),
		);
		expect(getNarratorInputHistoryKey("user-a", "narrator-1")).not.toBe(
			getNarratorInputHistoryKey("user-b", "narrator-1"),
		);
		expect(getDraftImageAttachmentKey("user-a", "narrator-1")).not.toBe(
			getDraftImageAttachmentKey("user-b", "narrator-1"),
		);
		expect(getNarratorInputDraftKey("a_b", "c")).not.toBe(getNarratorInputDraftKey("a", "b_c"));
		expect(getDraftImageAttachmentKey("a_b", "c")).not.toBe(getDraftImageAttachmentKey("a", "b_c"));
	});

	test("does not read another user's stored draft", () => {
		persistNarratorInputDraft("user-a", "narrator-1", "secret-a", 3, "updated-a");
		expect(readNarratorInputDraft("user-a", "narrator-1")).toEqual({
			text: "secret-a",
			serverRevision: 3,
			serverUpdatedAt: "updated-a",
		});
		expect(readNarratorInputDraft("user-b", "narrator-1")).toEqual({
			text: "",
			serverRevision: null,
			serverUpdatedAt: null,
		});
	});

	test("removes legacy narrator-only and pre-facade user-scoped keys", () => {
		values.set("narrafork_draft_narrator-1", "legacy text");
		values.set("narrafork_input_history_narrator-1", '["legacy history"]');
		values.set(getNarratorInputDraftKey("user-a", "narrator-1"), "pre-facade text");
		values.set(getNarratorInputHistoryKey("user-a", "narrator-1"), '["pre-facade"]');
		cleanupLegacyNarratorInputStorage("user-a", "narrator-1");
		expect(values.has("narrafork_draft_narrator-1")).toBe(false);
		expect(values.has("narrafork_input_history_narrator-1")).toBe(false);
		expect(values.has(getNarratorInputDraftKey("user-a", "narrator-1"))).toBe(false);
		expect(values.has(getNarratorInputHistoryKey("user-a", "narrator-1"))).toBe(false);
	});
});

describe("legacy key purge", () => {
	test("sweeps every accumulated pre-facade draft and history key", () => {
		// The reported hang came from exactly this shape: one draft plus one history
		// entry per narrator the tab had ever opened, with nothing able to expire them.
		for (let i = 0; i < 30; i++) {
			values.set(getNarratorInputDraftKey("user-a", `narrator-${i}`), "x".repeat(1_000));
			values.set(getNarratorInputHistoryKey("user-a", `narrator-${i}`), '["entry"]');
		}
		expect(purgeLegacyNarratorInputStorage()).toBe(60);
		expect(values.size).toBe(0);
	});

	test("leaves unrelated keys alone", () => {
		values.set("narrafork_token", "auth");
		values.set(getNarratorInputDraftKey("user-a", "narrator-1"), "draft");
		purgeLegacyNarratorInputStorage();
		expect(values.get("narrafork_token")).toBe("auth");
	});

	test("MIGRATES input history instead of dropping it", () => {
		// A draft has a server copy (hydration restores it); history does not, so a
		// plain sweep would silently cost the user their up-arrow recall.
		values.set(getNarratorInputHistoryKey("user-a", "narrator-1"), '["second","first"]');
		const migrated: Array<{ storageId: string; entries: string[] }> = [];
		purgeLegacyNarratorInputStorage((storageId, entries) => migrated.push({ storageId, entries }));
		expect(migrated).toEqual([
			{
				storageId: getNarratorDraftStorageId("user-a", "narrator-1"),
				entries: ["second", "first"],
			},
		]);
		// The legacy key is still reclaimed — migration is not a reason to keep it.
		expect(values.has(getNarratorInputHistoryKey("user-a", "narrator-1"))).toBe(false);
	});

	test("does not migrate a DRAFT key, only history", () => {
		values.set(getNarratorInputDraftKey("user-a", "narrator-1"), '{"text":"draft"}');
		const migrated: string[] = [];
		purgeLegacyNarratorInputStorage((storageId) => migrated.push(storageId));
		expect(migrated).toEqual([]);
	});

	test("cannot migrate a pre-user-scoped key: it names no owner", () => {
		// `narrafork_input_history_<narratorId>` has no user in it, so adopting it
		// would file one account's text under an id that means something else.
		values.set("narrafork_input_history_narrator-1", '["orphan"]');
		const migrated: string[] = [];
		expect(purgeLegacyNarratorInputStorage((storageId) => migrated.push(storageId))).toBe(1);
		expect(migrated).toEqual([]);
		expect(values.size).toBe(0);
	});

	test("an unreadable legacy list still frees the quota", () => {
		values.set(getNarratorInputHistoryKey("user-a", "narrator-1"), "not json");
		const migrated: string[] = [];
		expect(purgeLegacyNarratorInputStorage((storageId) => migrated.push(storageId))).toBe(1);
		expect(migrated).toEqual([]);
		expect(values.size).toBe(0);
	});
});

describe("local mirror size limit", () => {
	test("mirrors a draft within the local limit", () => {
		const text = "y".repeat(MAX_LOCAL_DRAFT_MIRROR_CHARS);
		expect(persistNarratorInputDraft("user-a", "narrator-1", text, 1, null)).toBe(true);
		expect(readNarratorInputDraft("user-a", "narrator-1").text).toBe(text);
	});

	test("refuses to mirror a draft past the local limit", () => {
		// The server sync path still carries it; only the browser copy is skipped.
		// Writing bodies this large per keystroke is what saturated the main thread.
		const text = "y".repeat(MAX_LOCAL_DRAFT_MIRROR_CHARS + 1);
		expect(persistNarratorInputDraft("user-a", "narrator-1", text, 1, null)).toBe(false);
	});

	test("a typed draft survives visiting enough other narrators to overflow the cap", () => {
		/*
		 * The reported symptom: type into a narrator, switch narrators a few times,
		 * come back to a BLANK composer that then "restored" an older server copy.
		 *
		 * Every narrator opened mirrors its draft during hydration, and for one nobody
		 * typed into that mirror is empty. Those empty writes were the most recent, so
		 * a recency-only key cap evicted the single mirror that held text. Hydration
		 * then found no local base revision and — correctly, given what it could see —
		 * took the server revision as authoritative.
		 */
		persistNarratorInputDraft("user-a", "narrator-typed", "text the user wrote", 5, "t5");
		flush();
		const cap = SESSION_STORE_LIMITS.NAMESPACE_KEY_CAPS["narrator-draft"];
		for (let i = 0; i < cap + 4; i++) {
			persistNarratorInputDraft("user-a", `narrator-visited-${i}`, "", 0, null);
			flush();
		}
		expect(readNarratorInputDraft("user-a", "narrator-typed")).toEqual({
			text: "text the user wrote",
			serverRevision: 5,
			serverUpdatedAt: "t5",
		});
	});

	test("a cleared draft is still mirrored, so it cannot resurrect on reload", () => {
		// The empty mirror is cheap to evict, NOT skipped: without it, hydration would
		// find the older non-empty copy and put the cleared text back.
		persistNarratorInputDraft("user-a", "narrator-1", "typed", 1, null);
		flush();
		persistNarratorInputDraft("user-a", "narrator-1", "", 2, null);
		flush();
		expect(readNarratorInputDraft("user-a", "narrator-1")).toEqual({
			text: "",
			serverRevision: 2,
			serverUpdatedAt: null,
		});
	});

	test("clears a smaller stored copy when the draft outgrows the limit", () => {
		persistNarratorInputDraft("user-a", "narrator-1", "short", 1, null);
		flush();
		persistNarratorInputDraft(
			"user-a",
			"narrator-1",
			"y".repeat(MAX_LOCAL_DRAFT_MIRROR_CHARS + 1),
			1,
			null,
		);
		flush();
		// A stale prefix would be restored on reload and silently lose the rest.
		expect(readNarratorInputDraft("user-a", "narrator-1").text).toBe("");
	});
});

describe("storage id scoping", () => {
	test("cannot collide across user/narrator boundaries", () => {
		expect(getNarratorDraftStorageId("a_b", "c")).not.toBe(getNarratorDraftStorageId("a", "b_c"));
	});
});

describe("acknowledged draft revision metadata", () => {
	test("only a valid matching revision without dirty state is an acknowledged baseline", () => {
		const local = { text: "", serverRevision: 0, syncedRevision: 0, serverUpdatedAt: null };
		expect(isAcknowledgedNarratorDraft(local)).toBe(true);
		expect(isAcknowledgedNarratorDraft({ ...local, unsynced: true })).toBe(false);
		expect(isAcknowledgedNarratorDraft({ ...local, syncedRevision: undefined })).toBe(false);
		expect(isAcknowledgedNarratorDraft({ ...local, serverRevision: null })).toBe(false);
		for (const revision of [-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(
				isAcknowledgedNarratorDraft({
					...local,
					serverRevision: revision,
					syncedRevision: revision,
				}),
			).toBe(false);
		}
	});

	test("an explicitly unknown dirty baseline retains an unsynced empty tombstone", () => {
		persistNarratorInputDraft("user-a", "n1", "", 4, "t4", [], null);
		const local = readNarratorInputDraft("user-a", "n1");
		expect(local.unsynced).toBe(true);
		expect(local.syncedRevision).toBeUndefined();
		expect(canHydrateNarratorDraftFromMeta(local, { hasDraft: false, revision: 4 })).toBe(false);
	});

	test("edits before a server revision is known remain explicitly unsynced", () => {
		persistNarratorInputDraft("user-a", "n1", "", null, null, [], {
			text: "cleared locally",
			fileReferences: [],
		});
		expect(readNarratorInputDraft("user-a", "n1").unsynced).toBe(true);
		expect(readNarratorInputDraft("user-a", "n1").syncedRevision).toBeUndefined();
	});

	test("only an exact acknowledged text/reference snapshot skips a body read", () => {
		const synced = { text: "ack", fileReferences: [] };
		persistNarratorInputDraft("user-a", "n1", "ack", 4, "t4", [], synced);
		const local = readNarratorInputDraft("user-a", "n1");
		expect(local.syncedRevision).toBe(4);
		expect(canHydrateNarratorDraftFromMeta(local, { hasDraft: true, revision: 4 })).toBe(true);
		expect(canHydrateNarratorDraftFromMeta(local, { hasDraft: true, revision: 5 })).toBe(false);
		expect(canHydrateNarratorDraftFromMeta(local, { hasDraft: false, revision: 4 })).toBe(false);
		persistNarratorInputDraft("user-a", "n1", "dirty", 4, "t4", [], synced);
		const dirty = readNarratorInputDraft("user-a", "n1");
		expect(dirty.syncedRevision).toBeUndefined();
		expect(dirty.unsynced).toBe(true);
		expect(canHydrateNarratorDraftFromMeta(dirty, { hasDraft: true, revision: 4 })).toBe(false);
	});

	test("legacy base revisions without an acknowledgement cannot skip the body", () => {
		persistNarratorInputDraft("user-a", "n1", "legacy", 4, "t4");
		expect(
			canHydrateNarratorDraftFromMeta(readNarratorInputDraft("user-a", "n1"), {
				hasDraft: true,
				revision: 4,
			}),
		).toBe(false);
	});

	test("a stale unsynced clear yields to a newer server draft", () => {
		const local = { text: "", serverRevision: 4, serverUpdatedAt: "t4", unsynced: true as const };
		expect(
			resolveHydratedNarratorDraft({
				local,
				serverText: "new elsewhere",
				serverRevision: 5,
				currentInput: "",
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "new elsewhere" });
	});
});

describe("narrator draft hydration resolution", () => {
	test("keeps unsynced local edits based on the current server revision", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: {
					text: "local unsynced",
					serverRevision: 1,
					serverUpdatedAt: "updated-1",
				},
				serverText: "server old",
				serverRevision: 1,
				currentInput: "local unsynced",
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "local unsynced" });
	});

	test("accepts a newer server clear instead of resurrecting stale local text", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: { text: "stale text", serverRevision: 1, serverUpdatedAt: "updated-1" },
				serverText: "",
				serverRevision: 2,
				currentInput: "stale text",
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "" });
	});

	test("preserves input typed while the server request is in flight", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: { text: "before", serverRevision: 1, serverUpdatedAt: "updated-1" },
				serverText: "server newer",
				serverRevision: 2,
				currentInput: "typed during request",
				localChangedSinceRequest: true,
			}),
		).toEqual({ text: "typed during request" });
	});

	test("sets a version-1 local draft aside against a nonempty server", () => {
		// A v1 envelope can still be present under the CURRENT storage id: the
		// envelope version and the key shape moved independently, so the reader must
		// keep honouring version 1 rather than assuming the id implies version 2.
		writeSession(
			"narrator-draft",
			getNarratorDraftStorageId("user-a", "narrator-1"),
			JSON.stringify({ version: 1, text: "legacy local", serverUpdatedAt: "old" }),
		);
		flush();
		const local = readNarratorInputDraft("user-a", "narrator-1");
		expect(local).toEqual({
			text: "legacy local",
			serverRevision: null,
			serverUpdatedAt: "old",
		});
		expect(
			resolveHydratedNarratorDraft({
				local,
				serverText: "server",
				serverRevision: 4,
				currentInput: local.text,
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "server", staleLocal: { text: "legacy local" } });
		expect(
			resolveHydratedNarratorDraft({
				local,
				serverText: "",
				serverRevision: 4,
				currentInput: local.text,
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "legacy local" });
	});

	test("offers unsynced edits back when the server moved past their base", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: {
					text: "typed on the old tab",
					serverRevision: 1,
					serverUpdatedAt: "updated-1",
					unsynced: true,
				},
				serverText: "newer elsewhere",
				serverRevision: 2,
				currentInput: "typed on the old tab",
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "newer elsewhere", staleLocal: { text: "typed on the old tab" } });
	});

	test("keeps unsynced edits over a newer revision this tab wrote itself", () => {
		// A save from before a narrator switch landed after the composer remounted.
		expect(
			resolveHydratedNarratorDraft({
				local: {
					text: "hello, newer",
					serverRevision: 1,
					serverUpdatedAt: "updated-1",
					unsynced: true,
				},
				serverText: "hello",
				serverRevision: 2,
				currentInput: "hello, newer",
				localChangedSinceRequest: false,
				serverWrittenHere: true,
			}),
		).toEqual({ text: "hello, newer" });
	});
});

const ref: FileReference = {
	id: "file-occurrence",
	deviceId: "remote-A",
	path: "/work/src/a.ts",
	label: "src/a.ts",
};

describe("file references share the draft revision", () => {
	test("mirrors and reloads complete reference metadata without a snapshot", () => {
		const state = insertFileReference({ text: "read ", fileReferences: [] }, ref);
		expect(
			persistNarratorInputDraft("user-a", "n1", state.text, 4, "t4", state.fileReferences),
		).toBe(true);
		flush();
		expect(readNarratorInputDraft("user-a", "n1")).toEqual({
			text: state.text,
			fileReferences: state.fileReferences,
			serverRevision: 4,
			serverUpdatedAt: "t4",
		});
		expect(readNarratorInputDraft("user-b", "n1").fileReferences).toBeUndefined();
	});
	test("keeps a reference-only draft durable and records an explicit clear tombstone", () => {
		persistNarratorInputDraft("user-a", "n1", "", 1, "t1", [ref]);
		flush();
		const cap = SESSION_STORE_LIMITS.NAMESPACE_KEY_CAPS["narrator-draft"];
		for (let i = 0; i < cap + 3; i++) {
			persistNarratorInputDraft("user-a", `empty${i}`, "", 0, null);
			flush();
		}
		expect(readNarratorInputDraft("user-a", "n1").fileReferences).toEqual([ref]);
		persistNarratorInputDraft("user-a", "n1", "", 2, "t2", []);
		flush();
		expect(readNarratorInputDraft("user-a", "n1")).toEqual({
			text: "",
			serverRevision: 2,
			serverUpdatedAt: "t2",
		});
	});
	test("keeps metadata-only unsynced edits on the same revision", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: { text: "same", fileReferences: [ref], serverRevision: 7, serverUpdatedAt: null },
				serverText: "same",
				serverFileReferences: [],
				serverRevision: 7,
				currentInput: "same",
				currentFileReferences: [ref],
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "same", fileReferences: [ref] });
	});
	test("metadata typed while loading survives even when the text is unchanged", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: { text: "same", serverRevision: 7, serverUpdatedAt: null },
				serverText: "same",
				serverFileReferences: [{ ...ref, deviceId: "remote-B" }],
				serverRevision: 8,
				currentInput: "same",
				currentFileReferences: [ref],
				localChangedSinceRequest: true,
			}),
		).toEqual({ text: "same", fileReferences: [ref] });
	});
	test("identical text and refs advanced elsewhere hydrate to the same content", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: { text: "same", serverRevision: 7, serverUpdatedAt: null },
				serverText: "same",
				serverFileReferences: [ref],
				serverRevision: 8,
				currentInput: "same",
				currentFileReferences: [ref],
				localChangedSinceRequest: true,
			}),
		).toEqual({ text: "same", fileReferences: [ref] });
	});
	test("a newer clear removes stale reference-only drafts", () => {
		expect(
			resolveHydratedNarratorDraft({
				local: { text: "", fileReferences: [ref], serverRevision: 7, serverUpdatedAt: null },
				serverText: "",
				serverFileReferences: [],
				serverRevision: 8,
				currentInput: "",
				currentFileReferences: [ref],
				localChangedSinceRequest: false,
			}),
		).toEqual({ text: "" });
	});
	test("old string-only envelopes restore no implicit #file references", () => {
		writeSession(
			"narrator-draft",
			getNarratorDraftStorageId("user-a", "n1"),
			JSON.stringify({
				version: 2,
				text: "#file:src/a.ts",
				serverRevision: 1,
				serverUpdatedAt: null,
			}),
		);
		expect(readNarratorInputDraft("user-a", "n1").fileReferences).toBeUndefined();
	});
	test("oversized reference metadata removes stale mirrors, not just its reference prefix", () => {
		persistNarratorInputDraft("user-a", "n1", "short", 1, null);
		expect(
			persistNarratorInputDraft(
				"user-a",
				"n1",
				"short",
				1,
				null,
				Array.from({ length: 17 }, (_, i) => ({ ...ref, id: String(i) })),
			),
		).toBe(false);
		expect(readNarratorInputDraft("user-a", "n1").text).toBe("");
	});
});
