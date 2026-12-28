import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import {
	CONTEXT_UPDATE_DETAIL_MAX_CHARS,
	contextUpdateOf,
	renderContextUpdate,
} from "@shared/prefix-context";
import { serializeWorkspaceContext } from "@shared/workspace-context";
import { eq } from "drizzle-orm";
import { z } from "zod/v4";
import { db } from "../../db";
import {
	narratorBlockAssets,
	narratorBlocks,
	narratorMessageRefs,
	narrators,
} from "../../db/schema";
import { epochRecordOf } from "../../lib/agent/tool-loading";
import { generateId } from "../../lib/id";
import { settings } from "../../lib/settings";
import { safeSpawn } from "../../lib/spawn";
import { resolveNarratorGitTarget } from "../git-workspace";
import { enterNarratorPlanMode } from "../narrator-plan-mode";
import * as prefixSnapshots from "../narrator-prefix-snapshots";
import {
	cleanupPrefixSnapshots,
	closePrefixSnapshotStore,
	getPrefixToolDefinitions,
} from "../narrator-prefix-snapshots";
import { buildEffectiveSystemPrompt } from "../narrator-prompt";
import { workspaceContextService } from "../workspace-context-service";

// The normal test preload supplies an isolated on-disk SQLite database. Do not
// replace the DB module: the history/snapshot workers must see the same database.
const { narratorService } = await import("../narrator-service");
const { drainNarratorPurge } = await import("../narrator-purge");
const { loadContextUpdate, PrefixContextChangedError, reconcileEpoch } =
	await import("../narrator-epochs");
const { narratorStore } = await import("../narrator-store");
const { readContextUpdateDetail } = await import("../context-update-detail");
const { narratorPersistence } = await import("../narrator-persistence");
const { buildRuntimeHistory } = await import("../agent-runtime/history");
const originalProviders = settings.anthropicProviders;
const provider = "prefix-epoch-tests";
beforeEach(() => {
	settings.anthropicProviders = [
		...(originalProviders ?? []),
		{
			id: provider,
			name: "Prefix epochs",
			prefix: provider,
			apiKey: "isolated-no-network",
			baseUrl: "https://example.invalid/v1",
			defaultModel: "claude-sonnet-5-5",
			officialApi: false,
		},
	];
});
afterAll(() => {
	settings.anthropicProviders = originalProviders;
});

const baseTool = {
	name: "PrefixRead",
	description: "Read original",
	parameters: z.object({}),
	rawJsonSchema: { type: "object", properties: {} },
	execute: async () => ({ output: "ok" }),
};
const optionalTool = { ...baseTool, name: "PrefixOptional", description: "Optional original" };
async function fixture() {
	const narratorId = generateId();
	const now = new Date().toISOString();
	await db
		.insert(narrators)
		.values({ id: narratorId, cwd: "/tmp", createdAt: now, updatedAt: now });
	const input = {
		narratorId,
		messages: [],
		managed: new Set([optionalTool.name]),
		current: [] as string[],
		candidates: [baseTool, optionalTool],
		model: "claude-sonnet-5-5",
		provider,
		registryRevision: "initial-registry",
		prompt: { contract: "Fixed safety contract", parts: [{ key: "workspace", text: "/repo/a" }] },
		noticeText: (kind: "tool_loaded" | "tool_unloaded", names: readonly string[]) =>
			`${kind}: ${names.join(",")}`,
		resolveTarget: (model: string, provider: string) => ({
			fingerprint: `${provider}:${model}`,
			cacheTtlMs: 1,
		}),
	};
	return { narratorId, input };
}
const history = (id: string) => narratorService.getModelHistorySinceLastCompact(id);
const updates = async (id: string) => {
	const records = (await history(id)).flatMap((message) =>
		Array.isArray(message.contentJson)
			? message.contentJson.flatMap((block) => {
					const update = contextUpdateOf(block);
					return update ? [{ message, update }] : [];
				})
			: [],
	);
	return Promise.all(
		records.map(async ({ message, update }) => ({
			message,
			update: await loadContextUpdate(update),
		})),
	);
};

describe("unified prefix epochs with real SQLite history", () => {
	test("Git discovery after a worktree switch cannot append workspace again when entering plan mode", async () => {
		const root = await mkdtemp(join(tmpdir(), "prefix-workspace-"));
		const checkout = join(root, "checkout");
		const git = async (...args: string[]) => {
			const result = await safeSpawn({
				cmd: [
					"git",
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@example.invalid",
					...args,
				],
				cwd: root,
				timeout: 5000,
				maxOutputBytes: 128 * 1024,
			});
			if (result.exitCode) throw new Error(result.stderr);
		};
		try {
			await git("init", "-b", "main");
			await git("commit", "--allow-empty", "-m", "fixture");
			await git("worktree", "add", "-b", "context-target", checkout);
			const { narratorId, input } = await fixture();
			await db
				.update(narrators)
				.set({ cwd: root, permissionMode: "bypassPermissions" })
				.where(eq(narrators.id, narratorId));
			const prepare = async () => {
				const workspace = await workspaceContextService.get(narratorId);
				const row = await narratorService.getById(narratorId);
				const planMode = row.traits.includes("plan");
				const built = await buildEffectiveSystemPrompt({
					basePrompt: "Workspace regression",
					cwd: workspace.cwd,
					locale: "en",
					planMode,
					planFileId: row.planFileId ?? undefined,
					workspaceContext: serializeWorkspaceContext(workspace),
					modeContext: JSON.stringify({ planMode }),
				});
				return reconcileEpoch({
					...input,
					prompt: {
						contract: built.contract,
						parts: built.parts.filter(({ key }) => key === "workspace" || key === "mode"),
					},
				});
			};
			const initial = await prepare();
			const switchTo = async (cwd: string) => {
				const current = await workspaceContextService.get(narratorId);
				return workspaceContextService.switch(
					narratorId,
					{
						expectedRevision: current.revision,
						requestId: generateId(),
						target: { deviceId: "local", cwd },
					},
					{ origin: "http" },
				);
			};
			await switchTo(checkout);
			await prepare();
			const moved = await workspaceContextService.get(narratorId);
			// This is the real Git refresh path used by the workspace UI, including its DB cache write.
			await resolveNarratorGitTarget(narratorId);
			expect(await workspaceContextService.get(narratorId)).toEqual(moved);
			await enterNarratorPlanMode(narratorId);
			const planned = await prepare();
			expect(planned.epoch?.markerId).toBe(initial.epoch?.markerId);
			expect(planned.systemPrompt).toBe(initial.systemPrompt);
			expect(
				(await updates(narratorId)).map(({ update }) => update.changes.map(({ key }) => key)),
			).toEqual([["workspace"], ["mode"]]);
			await resolveNarratorGitTarget(narratorId);
			expect((await prepare()).changed).toBe(false);
			// A real second switch must still notify the model, without opening another epoch.
			await switchTo(root);
			const returned = await prepare();
			expect(returned.epoch?.markerId).toBe(initial.epoch?.markerId);
			expect(
				(await updates(narratorId)).map(({ update }) => update.changes.map(({ key }) => key)),
			).toEqual([["workspace"], ["mode"], ["workspace"]]);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	}, 15000);

	test("16 independent narrators persist concurrent context updates without queue rejection", async () => {
		const sessions = [];
		for (let index = 0; index < 16; index++) {
			const { narratorId, input } = await fixture();
			const initial = await reconcileEpoch(input);
			const changes = [{ key: "workspace", value: `/repo/resumed-${index}` }];
			sessions.push({ narratorId, input, initial, changes });
		}
		// Align admission so fast workers cannot hide the waiting-byte accounting bug.
		const gate = Promise.withResolvers<void>();
		const putJson = prefixSnapshots.putPrefixJson;
		let arrivals = 0;
		const writer = spyOn(prefixSnapshots, "putPrefixJson").mockImplementation(async (...args) => {
			if (++arrivals === sessions.length) gate.resolve();
			await gate.promise;
			return putJson(...args);
		});
		try {
			const results = await Promise.all(
				sessions.map(({ input, changes }) =>
					reconcileEpoch({
						...input,
						prompt: {
							...input.prompt,
							parts: changes.map(({ key, value }) => ({ key, text: value })),
						},
					}),
				),
			);
			for (let index = 0; index < sessions.length; index++) {
				const { narratorId, initial, changes } = sessions[index];
				expect(results[index]).toMatchObject({ changed: true, opened: false });
				expect(results[index].epoch?.markerId).toBe(initial.epoch?.markerId);
				const persisted = await updates(narratorId);
				expect(persisted).toHaveLength(1);
				expect(persisted[0].update).toMatchObject({
					changes,
					modelText: renderContextUpdate(changes),
				});
			}
		} finally {
			gate.resolve();
			writer.mockRestore();
		}
	}, 15000);

	test("initial baseline is durable; concurrent changes and retries append only once", async () => {
		const { narratorId, input } = await fixture();
		const initial = await reconcileEpoch(input);
		expect(initial).toMatchObject({ changed: true, opened: true, epoch: { reason: "initial" } });
		expect(initial.epoch?.prefix).toBeDefined();
		expect(initial.systemPrompt).toContain("/repo/a");
		expect((await history(narratorId)).filter((message) => message.role === "system")).toHaveLength(
			1,
		);
		const moved = {
			...input,
			prompt: { ...input.prompt, parts: [{ key: "workspace", text: "/repo/b" }] },
		};
		const concurrent = await Promise.all([reconcileEpoch(moved), reconcileEpoch(moved)]);
		expect(concurrent.map((result) => result.changed).sort()).toEqual([false, true]);
		for (const result of concurrent) {
			expect(result.epoch?.markerId).toBe(initial.epoch?.markerId);
			expect(result.systemPrompt).toBe(initial.systemPrompt);
		}
		const persisted = await updates(narratorId);
		expect(persisted).toHaveLength(1);
		expect(persisted[0].update).toMatchObject({
			epochId: initial.epoch?.markerId,
			changes: [{ key: "workspace", value: "/repo/b" }],
		});
		expect(persisted[0].update.modelText ?? persisted[0].message.contentText).toBe(
			renderContextUpdate(persisted[0].update.changes),
		);
		expect((await reconcileEpoch(moved)).changed).toBe(false);
		expect((await updates(narratorId)).map(({ message }) => message.id)).toEqual([
			persisted[0].message.id,
		]);
		await reconcileEpoch(input);
		expect((await updates(narratorId)).map(({ update }) => update.changes)).toEqual([
			[{ key: "workspace", value: "/repo/b" }],
			[{ key: "workspace", value: "/repo/a" }],
		]);
	});

	test("large replacements remain complete through snapshot hydration and provider history", async () => {
		const { narratorId, input } = await fixture();
		const baseline = await reconcileEpoch(input);
		const content = "完整项目指令\n".repeat(50_000);
		const changed = await reconcileEpoch({
			...input,
			prompt: {
				...input.prompt,
				parts: [...input.prompt.parts, { key: "instructions.project", text: content }],
			},
		});
		const [persisted] = await updates(narratorId);
		expect(persisted.update.changes).toEqual([{ key: "instructions.project", value: content }]);
		expect(persisted.update.snapshotRef).toBeString();
		const assets = await db
			.select({ assetId: narratorBlockAssets.assetId, role: narratorBlockAssets.role })
			.from(narratorBlockAssets)
			.innerJoin(narratorBlocks, eq(narratorBlocks.id, narratorBlockAssets.blockId))
			.where(eq(narratorBlocks.messageId, persisted.message.id));
		expect(assets).toContainEqual({
			assetId: persisted.update.snapshotRef ?? "",
			role: "epoch_snapshot",
		});
		const raw = (persisted.message.contentJson as unknown[]).map(contextUpdateOf).find(Boolean);
		expect(raw?.changes).toEqual([]);
		expect(persisted.message.contentText).not.toContain(content);
		const projected = await buildRuntimeHistory({
			narratorId,
			model: input.model,
			provider,
			ownTurnPlacement: null,
			toolLoading: {
				managed: input.managed,
				current: [],
				candidates: input.candidates,
				epoch: changed.epoch,
			},
		});
		expect(
			projected.modelMessages
				.find((row) => row.id === persisted.message.id)
				?.contentText?.includes(content),
		).toBe(true);
		expect(changed.systemPrompt).toBe(baseline.systemPrompt);
		// The inspector gets the text the model got, from the snapshot, cut for the reader.
		const detail = await readContextUpdateDetail(
			narratorId,
			persisted.message.id,
			new AbortController().signal,
		);
		expect(detail.keys).toEqual(["instructions.project"]);
		expect(detail.truncated).toBe(true);
		expect(detail.text).toBe(
			renderContextUpdate([{ key: "instructions.project", value: content }]).slice(
				0,
				CONTEXT_UPDATE_DETAIL_MAX_CHARS,
			),
		);
		// Only through a narrator whose history holds the row.
		const other = await fixture();
		await expect(
			readContextUpdateDetail(other.narratorId, persisted.message.id, new AbortController().signal),
		).rejects.toThrow();
	});

	test("registry revisions, elapsed cache age and empty managed sets never rotate the baseline", async () => {
		const { input } = await fixture();
		const empty = { ...input, managed: new Set<string>(), candidates: [baseTool] };
		const initial = await reconcileEpoch(empty);
		const resumed = await reconcileEpoch({
			...empty,
			registryRevision: "another-process:42",
			now: Number.MAX_SAFE_INTEGER,
			candidates: [{ ...baseTool, description: "registry changed" }],
			prompt: { ...input.prompt, contract: "A newer fixed contract waits for the next epoch." },
		});
		expect(resumed.changed).toBe(false);
		expect(resumed.epoch?.markerId).toBe(initial.epoch?.markerId);
		expect(resumed.systemPrompt).toBe(initial.systemPrompt);
		expect(resumed.epoch?.definitionSnapshots?.[0].description).toBe("Read original");
	});

	test("unchanged epochs never rewrite the tool catalog after write memo removal or store restart", async () => {
		const { input } = await fixture();
		const candidates = Array.from({ length: 200 }, (_, index) => ({
			...baseTool,
			name: `Stable${index}`,
			description: `Stable description ${index}`,
		}));
		const current = { ...input, candidates, managed: new Set<string>() };
		const post = spyOn(Worker.prototype, "postMessage");
		try {
			const baseline = await reconcileEpoch(current);
			const writes = () =>
				post.mock.calls.filter(([request]) => request.operation === "putJsonBatch").length;
			expect(writes()).toBeGreaterThan(1);
			const initialWrites = writes();
			for (let round = 0; round < 3; round++) {
				const next = await reconcileEpoch({ ...current, registryRevision: `round-${round}` });
				expect(next.changed).toBe(false);
				expect(next.epoch?.markerId).toBe(baseline.epoch?.markerId);
			}
			await closePrefixSnapshotStore();
			const replay = await reconcileEpoch(current);
			expect(replay.epoch?.markerId).toBe(baseline.epoch?.markerId);
			expect(replay.epoch?.definitionSnapshots).toHaveLength(candidates.length);
			expect(writes()).toBe(initialWrites);
		} finally {
			post.mockRestore();
		}
	});

	test("tool loads persist immutable snapshot references without changing baseline", async () => {
		const { narratorId, input } = await fixture();
		const initial = await reconcileEpoch(input);
		const loaded = { ...input, current: [optionalTool.name] };
		const result = await reconcileEpoch(loaded);
		expect(result.epoch?.markerId).toBe(initial.epoch?.markerId);
		expect(result.systemPrompt).toBe(initial.systemPrompt);
		const messages = await history(narratorId);
		const blocks = messages.flatMap((message) =>
			Array.isArray(message.contentJson) ? message.contentJson : [],
		);
		const load = blocks.find((block) => block.type === "tool_loaded") as
			{ definitionSnapshotRef?: string } | undefined;
		expect(load?.definitionSnapshotRef).toBeString();
		const snapshot = await getPrefixToolDefinitions(load?.definitionSnapshotRef ?? "");
		expect(snapshot[0]).toMatchObject({
			name: optionalTool.name,
			description: "Optional original",
		});
		const resumed = await reconcileEpoch({
			...loaded,
			candidates: [baseTool, { ...optionalTool, description: "new registry definition" }],
		});
		expect(resumed.changed).toBe(false);
		expect(
			resumed.epoch?.definitionSnapshots?.find((tool) => tool.name === optionalTool.name)
				?.description,
		).toBe("Optional original");
		expect((await history(narratorId)).length).toBe(messages.length);
	});

	test("unloading and reloading cannot replace a published tool definition", async () => {
		const { input } = await fixture();
		const initial = await reconcileEpoch(input);
		await reconcileEpoch({ ...input, current: [optionalTool.name] });
		await reconcileEpoch(input);
		const reloadedInput = {
			...input,
			current: [optionalTool.name],
			candidates: [baseTool, { ...optionalTool, description: "changed while unloaded" }],
		};
		await reconcileEpoch(reloadedInput);
		const recovered = await reconcileEpoch(reloadedInput);
		expect(recovered.changed).toBe(false);
		expect(recovered.epoch?.markerId).toBe(initial.epoch?.markerId);
		expect(
			recovered.epoch?.definitionSnapshots
				?.filter((tool) => tool.name === optionalTool.name)
				.map((tool) => tool.description),
		).toEqual(["Optional original"]);
	});

	test("tools that change together share one notice, and every definition survives", async () => {
		const { narratorId, input: single } = await fixture();
		const names = ["mcp__srv__a", "mcp__srv__b", "mcp__srv__c"];
		const server = names.map((name) => ({ ...baseTool, name, description: `${name} original` }));
		const input = {
			...single,
			managed: new Set(names),
			candidates: [baseTool, ...server],
		};
		await reconcileEpoch(input);
		const rows = async () =>
			(await history(narratorId)).filter((message) =>
				(message.contentText ?? "").startsWith("tool_"),
			);
		const loaded = { ...input, current: names };
		const load = await reconcileEpoch(loaded);
		expect(load.opened).toBe(false);
		expect((await rows()).map((row) => row.contentJson)).toEqual([
			[
				{
					type: "tool_loaded",
					toolName: names.join(", "),
					toolNames: names,
					text: `tool_loaded: ${names.join(",")}`,
					definitionSnapshotRef: expect.any(String),
				},
			],
		]);
		// The one notice accounts for all three: nothing drifts, every schema is found again.
		const settled = await reconcileEpoch(loaded);
		expect(settled.changed).toBe(false);
		const declared = (definitions: readonly { name: string; description: unknown }[] = []) =>
			definitions
				.filter((tool) => names.includes(tool.name))
				.map((tool) => [tool.name, tool.description]);
		const original = names.map((name) => [name, `${name} original`]);
		expect(declared(settled.epoch?.definitionSnapshots)).toEqual(original);

		// The server goes away: one notice, however many tools it had.
		const gone = { ...input, candidates: [baseTool] };
		await reconcileEpoch(gone);
		expect((await reconcileEpoch(gone)).changed).toBe(false);
		expect((await rows()).map((row) => row.contentText)).toEqual([
			`tool_loaded: ${names.join(",")}`,
			`tool_unloaded: ${names.join(",")}`,
		]);
		// Only what really changed is named afterwards, with its first definition.
		const partly = {
			...loaded,
			current: names.slice(0, 2),
			candidates: [baseTool, ...server.map((tool) => ({ ...tool, description: "revised" }))],
		};
		const back = await reconcileEpoch(partly);
		expect((await rows()).at(-1)?.contentText).toBe(`tool_loaded: ${names.slice(0, 2).join(",")}`);
		expect(declared(back.epoch?.definitionSnapshots).slice(0, 3)).toEqual(original);
		expect(await epochMarkers(narratorId)).toHaveLength(1);
	});

	test("a cancelled reconciliation leaves no half-written batch", async () => {
		const { narratorId, input: single } = await fixture();
		const names = ["mcp__srv__a", "mcp__srv__b"];
		const input = {
			...single,
			managed: new Set(names),
			candidates: [baseTool, ...names.map((name) => ({ ...baseTool, name }))],
		};
		await reconcileEpoch(input);
		const controller = new AbortController();
		const loaded = { ...input, current: names };
		await expect(
			reconcileEpoch({
				...loaded,
				signal: controller.signal,
				noticeText: (kind, changed) => {
					controller.abort();
					return `${kind}: ${changed.join(",")}`;
				},
			}),
		).rejects.toThrow();
		const notices = async () =>
			(await history(narratorId))
				.map((message) => message.contentText ?? "")
				.filter((text) => text.startsWith("tool_"));
		expect(await notices()).toEqual([]);
		// The next request still sees the whole change.
		await reconcileEpoch(loaded);
		expect(await notices()).toEqual([`tool_loaded: ${names.join(",")}`]);
	});

	test("a tool whose server is reconnecting is not reported unloaded", async () => {
		const { narratorId, input } = await fixture();
		const loaded = { ...input, current: [optionalTool.name] };
		await reconcileEpoch(loaded);
		const notices = async () =>
			(await history(narratorId))
				.map((message) => message.contentText ?? "")
				.filter((text) => text.startsWith("tool_"));
		const before = await notices();
		// A restart dropped the server: the tool left the registry but is coming back.
		const gone = { ...input, current: [] as string[], candidates: [baseTool] };
		await reconcileEpoch({ ...gone, reconnecting: (name: string) => name === optionalTool.name });
		expect(await notices()).toEqual(before);
		// Back within the grace: nothing happened as far as the model is concerned.
		await reconcileEpoch(loaded);
		expect(await notices()).toEqual(before);
		// Still gone once the grace is over: now the unload is real and reported.
		await reconcileEpoch({ ...gone, reconnecting: () => false });
		expect(await notices()).toEqual([...before, `tool_unloaded: ${optionalTool.name}`]);
	});

	test("model switches and successful compact establish new baselines and absorb updates", async () => {
		const { narratorId, input } = await fixture();
		const first = await reconcileEpoch(input);
		const moved = {
			...input,
			prompt: { ...input.prompt, parts: [{ key: "workspace", text: "/repo/b" }] },
		};
		await reconcileEpoch(moved);
		const ordinary = await narratorStore.appendInput(
			narratorId,
			"Historical work in /repo/a remains true.",
		);
		const switchedInput = { ...moved, model: "claude-opus-4-1" };
		const switched = await reconcileEpoch(switchedInput);
		expect(switched.epoch?.markerId).not.toBe(first.epoch?.markerId);
		expect(switched.epoch?.reason).toBe("target");
		expect(switched.systemPrompt).toContain("/repo/b");
		const activeUpdate = await narratorStore.appendNotice(narratorId, "Current update", [
			{
				type: "context_update",
				epochId: switched.epoch?.markerId,
				changes: [{ key: "mode", value: "review" }],
			},
		]);
		const sourceMessages = await history(narratorId);
		const projected = await buildRuntimeHistory({
			narratorId,
			model: switchedInput.model,
			provider,
			ownTurnPlacement: null,
			sourceMessages,
			toolLoading: {
				managed: input.managed,
				current: [],
				candidates: input.candidates,
				epoch: switched.epoch,
			},
		});
		const oldUpdates = await updates(narratorId);
		expect(projected.modelMessages.map((row) => row.id)).not.toContain(oldUpdates[0].message.id);
		expect(projected.modelMessages.map((row) => row.id)).toContain(ordinary.id);
		expect(projected.modelMessages.map((row) => row.id)).toContain(activeUpdate.id);
		expect(projected.sourceMessages).toHaveLength(sourceMessages.length);
		const compact = await narratorPersistence.persistCompactingMessage(narratorId);
		const pendingCompact = await reconcileEpoch(switchedInput);
		expect(pendingCompact.epoch?.markerId).toBe(switched.epoch?.markerId);
		expect(pendingCompact.systemPrompt).toBe(switched.systemPrompt);
		expect(
			await narratorPersistence.finalizeCompactingMessage(
				compact.id,
				narratorId,
				"Finished work summary",
			),
		).not.toBeNull();
		const compacted = await reconcileEpoch({
			...switchedInput,
			prompt: { ...moved.prompt, contract: "Fixed safety contract\nFinished work summary" },
		});
		expect(compacted.epoch?.reason).toBe("compact");
		expect(compacted.epoch?.markerId).not.toBe(switched.epoch?.markerId);
		expect(compacted.systemPrompt).toContain("Finished work summary");
		expect(
			(await updates(narratorId)).some(
				({ update }) => update.epochId === compacted.epoch?.markerId,
			),
		).toBe(false);
		const afterCompact = await buildRuntimeHistory({
			narratorId,
			model: switchedInput.model,
			provider,
			ownTurnPlacement: null,
			toolLoading: {
				managed: input.managed,
				current: [],
				candidates: input.candidates,
				epoch: compacted.epoch,
			},
		});
		expect(
			afterCompact.modelMessages
				.flatMap((row) => (Array.isArray(row.contentJson) ? row.contentJson : []))
				.map(contextUpdateOf)
				.filter(Boolean),
		).toHaveLength(0);
	});

	test("a compact retained model-switch marker cannot hide the latest summary boundary", async () => {
		const { narratorId, input } = await fixture();
		await reconcileEpoch(input);
		const retainedTurn = await narratorStore.appendInput(
			narratorId,
			"Retain this last turn and its model-switch marker.",
		);
		const switchedInput = { ...input, model: "claude-opus-4-1" };
		const switched = await reconcileEpoch(switchedInput);
		await reconcileEpoch({
			...switchedInput,
			prompt: { ...input.prompt, parts: [{ key: "workspace", text: "/repo/b" }] },
		});
		const [oldUpdate] = await updates(narratorId);
		const compact = await narratorPersistence.persistCompactingMessage(narratorId, retainedTurn.id);
		const summary = "Newest summary must replace the retained pre-compact baseline.";
		const finished = await narratorPersistence.finalizeCompactingMessage(
			compact.id,
			narratorId,
			summary,
		);
		expect(finished).not.toBeNull();
		const retainedHistory = await history(narratorId);
		expect(retainedHistory.map((row) => row.id)).toContain(switched.epoch?.markerId ?? "");
		expect(retainedHistory.map((row) => row.id)).toContain(oldUpdate.message.id);
		const fresh = {
			...switchedInput,
			prompt: {
				contract: `Fixed safety contract\n${summary}`,
				parts: [{ key: "workspace", text: "/repo/b" }],
				compactMessageId: finished?.id ?? compact.id,
			},
		};
		const rebuilt = await reconcileEpoch(fresh);
		expect(rebuilt.epoch?.reason).toBe("compact");
		expect(rebuilt.epoch?.markerId).not.toBe(switched.epoch?.markerId);
		expect(rebuilt.epoch?.compactMessageId).toBe(finished?.id);
		expect(rebuilt.systemPrompt).toContain(summary);
		expect(rebuilt.systemPrompt).toContain("/repo/b");
		const rows = await history(narratorId);
		const stored = rows.find((row) => row.id === rebuilt.epoch?.markerId);
		const record = Array.isArray(stored?.contentJson)
			? stored.contentJson.map(epochRecordOf).find(Boolean)
			: undefined;
		expect(record?.compactMessageId).toBe(finished?.id);
		expect((await reconcileEpoch(fresh)).changed).toBe(false);
		const projected = await buildRuntimeHistory({
			narratorId,
			model: fresh.model,
			provider,
			ownTurnPlacement: null,
			toolLoading: {
				managed: input.managed,
				current: [],
				candidates: input.candidates,
				epoch: rebuilt.epoch,
			},
		});
		expect(projected.modelMessages.map((row) => row.id)).toContain(retainedTurn.id);
		expect(projected.modelMessages.map((row) => row.id)).not.toContain(oldUpdate.message.id);
	});

	test("a stale compact token rejects preparation before publishing a baseline or update", async () => {
		const { narratorId, input } = await fixture();
		await reconcileEpoch(input);
		const first = await narratorPersistence.persistCompactingMessage(narratorId);
		await narratorPersistence.finalizeCompactingMessage(first.id, narratorId, "Earlier summary");
		const captured = {
			...input,
			prompt: { ...input.prompt, contract: "Earlier summary", compactMessageId: first.id },
		};
		await reconcileEpoch(captured);
		const next = await narratorPersistence.persistCompactingMessage(narratorId);
		await narratorPersistence.finalizeCompactingMessage(next.id, narratorId, "Current summary");
		const refsBefore = await db
			.select()
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, narratorId));
		const historyBefore = await history(narratorId);
		const rejected = await reconcileEpoch({
			...captured,
			model: "claude-opus-4-1",
			prompt: { ...captured.prompt, parts: [{ key: "workspace", text: "/stale-context" }] },
		}).catch((error: unknown) => error);
		expect(rejected).toBeInstanceOf(PrefixContextChangedError);
		expect(
			await db
				.select()
				.from(narratorMessageRefs)
				.where(eq(narratorMessageRefs.narratorId, narratorId)),
		).toEqual(refsBefore);
		expect((await history(narratorId)).map((row) => row.id)).toEqual(
			historyBefore.map((row) => row.id),
		);
		expect(await updates(narratorId)).toHaveLength(0);
		const refreshed = await reconcileEpoch({
			...input,
			prompt: { ...input.prompt, contract: "Current summary", compactMessageId: next.id },
		});
		expect(refreshed.epoch?.compactMessageId).toBe(next.id);
		expect(refreshed.systemPrompt).toContain("Current summary");
	});

	test("forked message references reuse the same baseline and published state", async () => {
		const { narratorId, input } = await fixture();
		const initial = await reconcileEpoch(input);
		const moved = {
			...input,
			prompt: { ...input.prompt, parts: [{ key: "workspace", text: "/repo/b" }] },
		};
		await reconcileEpoch(moved);
		const fork = await fixture();
		const refs = await db
			.select()
			.from(narratorMessageRefs)
			.where(eq(narratorMessageRefs.narratorId, narratorId));
		await db
			.insert(narratorMessageRefs)
			.values(refs.map((ref) => ({ ...ref, id: generateId(), narratorId: fork.narratorId })));
		const resumed = await reconcileEpoch({ ...moved, narratorId: fork.narratorId });
		expect(resumed.changed).toBe(false);
		expect(resumed.epoch?.markerId).toBe(initial.epoch?.markerId);
		expect(resumed.epoch?.prefix).toEqual(initial.epoch?.prefix);
		expect(resumed.systemPrompt).toBe(initial.systemPrompt);
		expect((await history(fork.narratorId)).map((row) => row.id)).toEqual(
			(await history(narratorId)).map((row) => row.id),
		);
		await narratorService.remove(narratorId);
		// The delete tombstones; the purge job removes the rows.
		await drainNarratorPurge();
		const now = Date.now() + 2 * 24 * 60 * 60 * 1000;
		for (let step = 0; ; step++) {
			expect(step).toBeLessThan(1000);
			if ((await cleanupPrefixSnapshots({ now })).phase === "done") break;
		}
		await closePrefixSnapshotStore();
		const surviving = await reconcileEpoch({ ...moved, narratorId: fork.narratorId });
		expect(surviving.epoch?.markerId).toBe(initial.epoch?.markerId);
		expect(surviving.epoch?.definitionSnapshots).toEqual(initial.epoch?.definitionSnapshots);
		const definitions = initial.epoch?.definitionSnapshots;
		if (!definitions) throw new Error("Missing baseline definitions");
		expect(await getPrefixToolDefinitions(initial.epoch?.prefix?.tools ?? "")).toEqual(definitions);
	});
});

const epochMarkers = async (id: string) =>
	(await history(id)).filter(
		(row) =>
			row.role === "system" &&
			Array.isArray(row.contentJson) &&
			(row.contentJson[0] as { type?: string })?.type === "epoch",
	);

test("an explicit load the strategy cannot append opens one new epoch that declares it", async () => {
	const { narratorId, input: original } = await fixture();
	const input = { ...original, model: "claude-sonnet-4" };
	const first = await reconcileEpoch(input);
	expect(first.epoch?.strategy).toBe("replace_tools");
	expect(first.epoch?.baseToolNames).not.toContain(optionalTool.name);
	await narratorStore.appendToolChange(
		narratorId,
		{
			type: "tool_loaded",
			toolName: optionalTool.name,
			toolNames: [optionalTool.name],
			text: "loaded",
			rebaseline: true,
		},
		undefined,
		[optionalTool.name],
	);
	const loaded = { ...input, current: [optionalTool.name] };
	const next = await reconcileEpoch(loaded);
	expect(next.opened).toBe(true);
	expect(next.epoch?.markerId).not.toBe(first.epoch?.markerId);
	expect(next.epoch?.reason).toBe("tools");
	expect(next.epoch?.baseToolNames).toContain(optionalTool.name);
	// The new baseline declares the tool, so the notice no longer reopens epochs.
	const again = await reconcileEpoch(loaded);
	expect(again.opened).toBe(false);
	expect(again.epoch?.markerId).toBe(next.epoch?.markerId);
	expect(await epochMarkers(narratorId)).toHaveLength(2);
});

test("a protocol change on the same model opens a new epoch with the new strategy", async () => {
	const { narratorId, input } = await fixture();
	const first = await reconcileEpoch(input);
	expect(first.epoch?.protocol).toBe("anthropic-messages");
	expect(first.epoch?.strategy).toBe("anthropic_tool_addition");
	const key = `${provider}:${input.model}`;
	const saved = settings.agent.modelProtocols;
	settings.agent.modelProtocols = { ...saved, [key]: "completions-compatible" };
	try {
		const next = await reconcileEpoch(input);
		expect(next.opened).toBe(true);
		expect(next.epoch?.reason).toBe("target");
		expect(next.epoch?.protocol).toBe("completions-compatible");
		expect(next.epoch?.strategy).toBe("replace_tools");
		expect((await reconcileEpoch(input)).opened).toBe(false);
	} finally {
		settings.agent.modelProtocols = saved;
	}
	expect(await epochMarkers(narratorId)).toHaveLength(2);
});

test("an epoch without a recorded protocol is kept while its strategy still matches", async () => {
	const { narratorId, input } = await fixture();
	await reconcileEpoch(input);
	const marker = (await epochMarkers(narratorId))[0];
	const recorded = epochRecordOf((marker?.contentJson as unknown[] | undefined)?.[0]);
	if (!recorded?.protocol) throw new Error("Missing recorded protocol");
	// The same baseline as written before `protocol` was recorded.
	const { protocol: _protocol, ...legacy } = recorded;
	const legacyMarker = await narratorStore.openEpoch(narratorId, legacy);
	const next = await reconcileEpoch(input);
	expect(next.opened).toBe(false);
	expect(next.epoch?.markerId).toBe(legacyMarker.id);
});

for (const change of ["device", "resident"] as const) {
	test(`automatic ${change} changes cannot publish undeclared tools on a replace-only target`, async () => {
		const { narratorId, input: original } = await fixture();
		const input = { ...original, model: "claude-sonnet-4" };
		const first = await reconcileEpoch(input);
		expect(first.epoch?.strategy).toBe("replace_tools");
		const deviceTool = { ...baseTool, name: "PrefixNewDevice" };
		const changed =
			change === "device"
				? { ...input, candidates: [...input.candidates, deviceTool] }
				: { ...input, current: [optionalTool.name] };
		const name = change === "device" ? deviceTool.name : optionalTool.name;
		const next = await reconcileEpoch(changed);
		expect(next.epoch?.markerId).toBe(first.epoch?.markerId);
		expect(next.systemPrompt).toBe(first.systemPrompt);
		const rows = await history(narratorId);
		expect(
			rows.some(
				(row) =>
					Array.isArray(row.contentJson) &&
					row.contentJson.some(
						(block) => block?.type === "tool_loaded" && block.toolNames?.includes(name),
					),
			),
		).toBe(false);
		const notices = await updates(narratorId);
		const availability = notices
			.at(-1)
			?.update.changes.find((part) => part.key === "tools.availability")?.value;
		expect(availability).toContain("Unavailable in this model");
		expect(availability).toContain(name);
		expect((await reconcileEpoch(changed)).changed).toBe(false);
	});
}
