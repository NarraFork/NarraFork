import { createHash } from "node:crypto";
import type { ReadQueryOptions } from "@server/db/worker-read";
import { hotSafe } from "@server/lib/hot-safe";
import { robotDiagnosticRuleSet } from "@server/lib/robot-diagnostic-policy";
import { getSettingsRevision } from "@server/lib/settings";
import { type CompiledExecutionPolicy, compileExecutionPolicy } from "./compiler";
import { mergeExecutionPolicyRuleSets } from "./normalize";
import { resolveCanonicalPaths } from "./path-probes";
import { executionPolicyRepository, type LoadedExecutionPolicy } from "./repository";
import { executionTargetContextKey } from "./target-context";
import type {
	DirectoryBlacklistRule,
	DirectoryWhitelistRule,
	ExecutionPolicyRuleSet,
	ExecutionTargetContext,
} from "./types";

export interface ResolvedExecutionPolicy extends CompiledExecutionPolicy {
	readonly narratorId: string;
	readonly ownerNarratorId: string;
	/** The bounded source chain already read by the policy Worker, including this narrator. */
	readonly inheritedNarratorIds?: readonly string[];
	readonly projectId: string | null;
	readonly projectGitPath: string | null;
	readonly revision: string;
}

interface PolicyCacheEntry<T> {
	narratorId: string;
	ownerNarratorId?: string;
	inheritedNarratorIds?: string[];
	projectIds?: readonly string[];
	settingsRevision: number;
	promise: Promise<T>;
	controller: AbortController;
	waiters: number;
	settled: boolean;
}

interface LoadedCacheEntry extends PolicyCacheEntry<LoadedExecutionPolicy> {
	changedProjects?: Set<string>;
}
type CompiledCacheEntry = PolicyCacheEntry<ResolvedExecutionPolicy>;

class PolicyChangedWhileLoadingError extends Error {}

/** One waiter may leave without cancelling another caller's shared work. */
function waitForPolicy<T>(entry: PolicyCacheEntry<T>, signal?: AbortSignal): Promise<T> {
	entry.waiters++;
	return new Promise((resolve, reject) => {
		let finished = false;
		const finish = (complete: () => void) => {
			if (finished) return;
			finished = true;
			entry.waiters--;
			signal?.removeEventListener("abort", abort);
			complete();
		};
		const abort = () =>
			finish(() => {
				const reason = signal?.reason;
				if (entry.waiters === 0 && !entry.settled) {
					entry.controller.abort(reason);
					// The last caller owns cleanup: do not report cancellation until probes drain.
					void entry.promise.then(
						() => reject(reason),
						() => reject(reason),
					);
				} else {
					reject(reason);
				}
			});
		signal?.addEventListener("abort", abort, { once: true });
		void entry.promise.then(
			(value) => finish(() => resolve(value)),
			(error) => finish(() => reject(error)),
		);
		if (signal?.aborted) abort();
	});
}

function stableJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([left], [right]) => left.localeCompare(right));
	return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
}

export function executionPolicyRevision(policy: LoadedExecutionPolicy): string {
	return createHash("sha256")
		.update(
			stableJson({
				directoryWhitelist: policy.directoryWhitelist,
				directoryBlacklist: policy.directoryBlacklist,
				commandWhitelist: policy.commandWhitelist,
				commandBlacklist: policy.commandBlacklist,
				ownerNarratorId: policy.ownerNarratorId,
				inheritedNarratorIds: policy.inheritedNarratorIds,
				projectId: policy.projectId,
				projectGitPath: policy.projectGitPath,
				settingsRevision: policy.settingsRevision,
			}),
		)
		.digest("hex");
}

/**
 * Trusted instance-level rule layers merged on top of global/project/narrator rules.
 *
 * These come from server code rather than user input (currently only the robot diagnostic
 * read-only preset), so a caller opts in by name and cannot inject arbitrary patterns.
 */
export type ExecutionPolicyPreset = "robotDiagnostic";

function presetRuleSet(preset: ExecutionPolicyPreset): ExecutionPolicyRuleSet {
	switch (preset) {
		case "robotDiagnostic":
			return robotDiagnosticRuleSet();
	}
}

/** Stable, order-independent key so presets participate in the revision and cache key. */
function presetsKey(presets: readonly ExecutionPolicyPreset[]): string {
	return presets.length === 0 ? "none" : [...new Set(presets)].sort().join(",");
}

async function canonicalizeCompiledRules(
	compiled: CompiledExecutionPolicy,
	context: ExecutionTargetContext | null,
	signal: AbortSignal,
): Promise<ExecutionPolicyRuleSet> {
	signal.throwIfAborted();
	if (!context || context.paths.flavor === "spec") return compiled;
	// Share the deduplication and concurrency budget across both lists, but keep every
	// rule's order and metadata: identical roots may have different access/deny levels.
	const canonicalPaths = await resolveCanonicalPaths(
		[...compiled.directoryWhitelist, ...compiled.directoryBlacklist].map((rule) => rule.path),
		context,
		"Execution policy path",
		signal,
	);
	let next = 0;
	const paths = context.paths;
	function canonicalRule<T extends DirectoryWhitelistRule | DirectoryBlacklistRule>(rule: T): T {
		const path = canonicalPaths[next++];
		return { ...rule, path, pathKey: paths.identityKey(path) };
	}
	return {
		directoryWhitelist: compiled.directoryWhitelist.map(canonicalRule),
		directoryBlacklist: compiled.directoryBlacklist.map(canonicalRule),
		commandWhitelist: compiled.commandWhitelist,
		commandBlacklist: compiled.commandBlacklist,
	};
}

function compiledRevision(
	policy: LoadedExecutionPolicy,
	presets: readonly ExecutionPolicyPreset[],
): string {
	return createHash("sha256")
		.update(`${executionPolicyRevision(policy)}:${presetsKey(presets)}`)
		.digest("hex");
}

/** Compile exactly the caller's snapshot, without consulting a repository or advisory cache. */
export async function compileExecutionPolicySnapshot(
	loaded: LoadedExecutionPolicy,
	context: ExecutionTargetContext | null,
	presets: readonly ExecutionPolicyPreset[],
	signal = new AbortController().signal,
): Promise<CompiledExecutionPolicy> {
	signal.throwIfAborted();
	const effectiveRules =
		presets.length === 0
			? loaded
			: mergeExecutionPolicyRuleSets(
					loaded,
					...[...new Set(presets)].map((preset) => presetRuleSet(preset)),
				);
	const selected = compileExecutionPolicy(effectiveRules, context);
	const canonicalRules = await canonicalizeCompiledRules(selected, context, signal);
	return compileExecutionPolicy(canonicalRules, context);
}

async function compileLoadedPolicy(
	loaded: LoadedExecutionPolicy,
	context: ExecutionTargetContext | null,
	presets: readonly ExecutionPolicyPreset[],
	revision: string,
	signal: AbortSignal,
): Promise<ResolvedExecutionPolicy> {
	const compiled = await compileExecutionPolicySnapshot(loaded, context, presets, signal);
	return Object.freeze({
		...compiled,
		narratorId: loaded.narratorId,
		ownerNarratorId: loaded.ownerNarratorId,
		inheritedNarratorIds: loaded.inheritedNarratorIds,
		projectId: loaded.projectId,
		projectGitPath: loaded.projectGitPath,
		revision,
	});
}

export class ExecutionPolicyEngine {
	private readonly loadedCache = new Map<string, LoadedCacheEntry>();
	private readonly compiledCache = new Map<string, CompiledCacheEntry>();

	private load(narratorId: string, signal?: AbortSignal): Promise<LoadedExecutionPolicy> {
		return this.loadCached(narratorId, signal).catch((error) => {
			if (!(error instanceof PolicyChangedWhileLoadingError)) throw error;
			signal?.throwIfAborted();
			// Retry once after a confirmed invalidation. All waiters share the new Worker read.
			return this.loadCached(narratorId, signal);
		});
	}

	private loadCached(narratorId: string, signal?: AbortSignal): Promise<LoadedExecutionPolicy> {
		const settingsRevision = getSettingsRevision();
		const cached = this.loadedCache.get(narratorId);
		if (cached?.settingsRevision === settingsRevision && !cached.controller.signal.aborted) {
			return waitForPolicy(cached, signal);
		}
		if (cached) this.invalidate(narratorId);

		const entry: LoadedCacheEntry = {
			narratorId,
			settingsRevision,
			promise: Promise.resolve(undefined as never),
			controller: new AbortController(),
			waiters: 0,
			settled: false,
		};
		entry.promise = executionPolicyRepository
			.load(narratorId, entry.controller.signal)
			.then((policy) => {
				const projectIds = policy.projectIds ?? (policy.projectId ? [policy.projectId] : []);
				if (
					this.loadedCache.get(narratorId) !== entry ||
					settingsRevision !== getSettingsRevision()
				) {
					throw new PolicyChangedWhileLoadingError(
						"Execution policy changed while loading; retry the operation",
					);
				}
				if (projectIds.some((id) => entry.changedProjects?.has(id))) {
					throw new PolicyChangedWhileLoadingError(
						"Project execution policy changed while loading; retry the operation",
					);
				}
				entry.ownerNarratorId = policy.ownerNarratorId;
				entry.inheritedNarratorIds = policy.inheritedNarratorIds;
				entry.projectIds = projectIds;
				entry.changedProjects = undefined;
				return policy;
			})
			.catch((error) => {
				if (this.loadedCache.get(narratorId) === entry) {
					this.loadedCache.delete(narratorId);
				}
				throw error;
			})
			.finally(() => {
				entry.settled = true;
			});
		this.loadedCache.set(narratorId, entry);
		return waitForPolicy(entry, signal);
	}

	async compile(
		narratorId: string,
		context: ExecutionTargetContext | null,
		presets: readonly ExecutionPolicyPreset[] = [],
		signal?: AbortSignal,
		readOptions?: ReadQueryOptions,
	): Promise<ResolvedExecutionPolicy> {
		signal ??= readOptions?.signal;
		signal?.throwIfAborted();
		// Request-budgeted facts never join or replace a cross-request in-flight load.
		// Ordinary callers still share the cancellable cache entry.
		const loaded = await (readOptions
			? executionPolicyRepository.load(narratorId, { ...readOptions, signal })
			: this.load(narratorId, signal));
		signal?.throwIfAborted();
		const revision = compiledRevision(loaded, presets);
		const contextKey = context ? executionTargetContextKey(context) : "unrouted";
		const cacheKey = `${narratorId}:${revision}:${contextKey}`;
		const settingsRevision = getSettingsRevision();
		const cached = this.compiledCache.get(cacheKey);
		if (cached?.settingsRevision === settingsRevision && !cached.controller.signal.aborted) {
			return waitForPolicy(cached, signal);
		}
		if (cached) this.compiledCache.delete(cacheKey);

		const entry: CompiledCacheEntry = {
			narratorId,
			ownerNarratorId: loaded.ownerNarratorId,
			inheritedNarratorIds: loaded.inheritedNarratorIds,
			projectIds: loaded.projectIds ?? (loaded.projectId ? [loaded.projectId] : []),
			settingsRevision,
			promise: Promise.resolve(undefined as never),
			controller: new AbortController(),
			waiters: 0,
			settled: false,
		};
		entry.promise = compileLoadedPolicy(
			loaded,
			context,
			presets,
			revision,
			entry.controller.signal,
		).then(
			(policy) => {
				entry.settled = true;
				return policy;
			},
			(error) => {
				entry.settled = true;
				// A cancelled batch may already have been replaced. Never evict its successor.
				if (this.compiledCache.get(cacheKey) === entry) {
					this.compiledCache.delete(cacheKey);
				}
				throw error;
			},
		);
		this.compiledCache.set(cacheKey, entry);
		return waitForPolicy(entry, signal);
	}

	/** Uncached read + compile. Callers holding a snapshot use compileExecutionPolicySnapshot directly. */
	async compileCurrent(
		narratorId: string,
		context: ExecutionTargetContext | null,
		presets: readonly ExecutionPolicyPreset[],
		signal = new AbortController().signal,
	): Promise<ResolvedExecutionPolicy> {
		signal.throwIfAborted();
		const loaded = executionPolicyRepository.loadNow(narratorId);
		return compileLoadedPolicy(loaded, context, presets, compiledRevision(loaded, presets), signal);
	}

	/** Invalidate a narrator and every cached subagent whose rules are owned by it. */
	invalidate(narratorId: string): void {
		// Pending loads do not yet know their ancestors: conservatively evict them.
		const affected = (entry: LoadedCacheEntry | CompiledCacheEntry) =>
			!entry.ownerNarratorId ||
			entry.narratorId === narratorId ||
			entry.ownerNarratorId === narratorId ||
			entry.inheritedNarratorIds?.includes(narratorId);
		for (const [key, entry] of this.loadedCache) if (affected(entry)) this.loadedCache.delete(key);
		for (const [key, entry] of this.compiledCache)
			if (affected(entry)) this.compiledCache.delete(key);
	}

	invalidateProject(projectId: string): void {
		for (const [key, entry] of this.loadedCache) {
			// The Worker discovers the complete set of inherited projects in its snapshot.
			if (!entry.projectIds) {
				entry.changedProjects ??= new Set();
				entry.changedProjects.add(projectId);
			} else if (entry.projectIds.includes(projectId)) {
				this.loadedCache.delete(key);
			}
		}
		for (const [key, entry] of this.compiledCache) {
			if (entry.projectIds?.includes(projectId)) this.compiledCache.delete(key);
		}
	}

	clear(): void {
		this.loadedCache.clear();
		this.compiledCache.clear();
	}
}

export const executionPolicyEngine = hotSafe<ExecutionPolicyEngine>(
	"narrafork.executionPolicy.engine",
	() => new ExecutionPolicyEngine(),
);
