import { STARTUP_STATUS_HEADER } from "@shared/startup-status";
import type { api } from "./api";
import { apiUrl, getAppBase } from "./base-path";

const WORKER_UPDATE_TIMEOUT_MS = 8000;

function isAppRegistration(registration: ServiceWorkerRegistration): boolean {
	try {
		const base = new URL(getAppBase(), window.location.href);
		const scope = new URL(registration.scope);
		return scope.origin === base.origin && scope.pathname.startsWith(base.pathname);
	} catch {
		return false;
	}
}

interface ServerHealth {
	/** Overall health status reported by the replacement server. */
	status: string;
	version?: string;
	/** Explicit recovery state: "recovering" | "ready" | "failed". */
	readiness?: string;
	recoveryError?: string;
}

export interface WaitForUpdatedServerOptions {
	targetVersion?: string;
	requestTimeoutMs?: number;
	intervalMs?: number;
	/** Total bound for replacement startup, including failed requests and polling delays. */
	maxWaitMs?: number;
	signal?: AbortSignal;
}

function normalizeVersion(version: string | undefined): string | undefined {
	return typeof version === "string" && version.trim() ? version.replace(/^v/, "") : undefined;
}

/**
 * Decide whether the polled server is the updated build we can reload into.
 *
 * Version identity is the entire question. The replacement binary starts serving as soon as it
 * binds the port and reports the new version immediately, so a version match is what proves the
 * replacement — not the old process — is the one answering. Without an explicit target version
 * automatic reload is unsafe, because a still-running old server is indistinguishable from it.
 *
 * Recovery state deliberately does NOT gate the reload, in any of its values:
 *   - `recovering` finishes in the background and only concerns backend continuations;
 *   - `failed` means some narrator could not be restored (typically pinned to a provider prefix
 *     that no longer exists in settings).
 *
 * Neither makes the HTTP surface unusable: `/api/health` answers 200 even after a failed
 * recovery, and the frontend, auth and settings routes stay reachable, precisely because those
 * are what repair the state that made recovery fail. Blocking the reload here inverted that
 * policy — the new server was already up and serving while the user stayed pinned to the old
 * bundle by the very error the new UI is needed to fix.
 */
export function isUpdatedServerReadyForReload(
	health: ServerHealth | null,
	targetVersion: string | undefined,
): boolean {
	const normalizedTarget = normalizeVersion(targetVersion);
	if (!health || !normalizedTarget) return false;
	return normalizeVersion(health.version) === normalizedTarget;
}

const STARTUP_RECOVERY_FAILURE_KEY = "narrafork_startup_recovery_failure";

/**
 * Carry a failed-recovery reason across the reload into the updated build.
 *
 * `sessionStorage` is scoped to this tab and survives exactly one reload, which matches the
 * lifetime of the message. The alternative — reporting the failure in the update dialog and
 * refusing to reload — kept the user on a bundle that cannot reach the repair UI.
 */
export function stashStartupRecoveryFailure(reason: string | undefined): void {
	try {
		sessionStorage.setItem(STARTUP_RECOVERY_FAILURE_KEY, reason?.trim() || "");
	} catch {
		// A blocked or full sessionStorage must not prevent the reload; the failure is also
		// reported over WS and remains visible in the settings migration screen.
	}
}

/**
 * Read and clear the stashed reason. Returns null when startup recovery did not fail, and an
 * empty string when it failed without a reported reason, so the caller can still say so.
 */
export function consumeStartupRecoveryFailure(): string | null {
	try {
		const stored = sessionStorage.getItem(STARTUP_RECOVERY_FAILURE_KEY);
		if (stored === null) return null;
		sessionStorage.removeItem(STARTUP_RECOVERY_FAILURE_KEY);
		return stored;
	} catch {
		return null;
	}
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const finish = () => {
			window.clearTimeout(timeout);
			signal?.removeEventListener("abort", finish);
			resolve();
		};
		const timeout = window.setTimeout(finish, ms);
		signal?.addEventListener("abort", finish, { once: true });
	});
}

type AppHealth = Awaited<ReturnType<typeof api.health>>;
let mountProbe: ReturnType<typeof probeServerHealth> | undefined;

/** The Git banner mounts before the version banner. Let both effects run, then borrow only
 * the live, still-pending mount probe. A failed or version-only response isn't API data. */
export async function readMountHealth(): Promise<AppHealth | undefined> {
	await Promise.resolve();
	const result = await mountProbe;
	if (!result?.ok) return;
	const health: Partial<AppHealth> = result.health;
	if (
		health.status === "ok" &&
		typeof health.gitAvailable === "boolean" &&
		typeof health.commit === "string" &&
		(health.platform === "windows" || health.platform === "macos" || health.platform === "linux")
	) {
		return health as AppHealth;
	}
}

export async function fetchServerHealth(
	timeoutMs = 3000,
	signal?: AbortSignal,
	shareWithShell = false,
): Promise<ServerHealth | null> {
	const probe = probeServerHealth(timeoutMs, signal);
	if (shareWithShell) mountProbe = probe;
	try {
		return (await probe)?.health ?? null;
	} finally {
		if (mountProbe === probe) mountProbe = undefined;
	}
}

async function probeServerHealth(timeoutMs: number, signal?: AbortSignal) {
	if (signal?.aborted) return null;
	const controller = new AbortController();
	const abortFromParent = () => controller.abort();
	signal?.addEventListener("abort", abortFromParent, { once: true });
	const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

	try {
		const response = await fetch(`${apiUrl("/health")}?_=${Date.now()}`, {
			cache: "no-store",
			headers: { "Cache-Control": "no-cache" },
			signal: controller.signal,
		});
		// The backend intentionally returns HTTP 503 with a JSON health payload when startup
		// recovery failed. Preserve that payload so polling can stop and surface the real error.
		const health: unknown = await response.json();
		if (
			controller.signal.aborted ||
			!health ||
			typeof health !== "object" ||
			!("version" in health) ||
			typeof health.version !== "string" ||
			!health.version.trim()
		) {
			return null;
		}
		return {
			ok: response.ok && !response.headers.has(STARTUP_STATUS_HEADER),
			health: health as ServerHealth,
		};
	} catch {
		return null;
	} finally {
		window.clearTimeout(timeout);
		signal?.removeEventListener("abort", abortFromParent);
	}
}

/**
 * Clear this app's PWA caches and unregister its service workers.
 * Used when applying updates to ensure fresh assets are loaded.
 */
export async function clearPwaCache(): Promise<void> {
	// Independent tasks: a broken/hung SW API must not prevent Cache Storage cleanup.
	const unregister = async () => {
		if ("serviceWorker" in navigator) {
			const registrations =
				typeof navigator.serviceWorker.getRegistrations === "function"
					? await navigator.serviceWorker.getRegistrations()
					: [await navigator.serviceWorker.getRegistration()].filter(
							(reg): reg is ServiceWorkerRegistration => !!reg,
						);

			const appRegistrations = registrations.filter(isAppRegistration);
			if (appRegistrations.length > 0) {
				await Promise.allSettled(
					appRegistrations.map((reg) => Promise.resolve().then(() => reg.unregister())),
				);
				console.log(`[PWA] Unregistered ${appRegistrations.length} service workers`);
			}
		}
	};
	const clearCaches = async () => {
		if ("caches" in window) {
			const keys = (await caches.keys()).filter(
				(key) => key.startsWith("workbox-precache") || key.startsWith("narrafork-"),
			);
			if (keys.length > 0) {
				await Promise.allSettled(keys.map((k) => Promise.resolve().then(() => caches.delete(k))));
				console.log(`[PWA] Cleared ${keys.length} caches`);
			}
		}
	};
	const cleanup = Promise.all([
		unregister().catch((error) => console.warn("[PWA] Failed to unregister workers:", error)),
		clearCaches().catch((error) => console.warn("[PWA] Failed to clear caches:", error)),
	]);
	let timeout: number | undefined;
	try {
		await Promise.race([
			cleanup,
			new Promise<void>((resolve) => {
				timeout = window.setTimeout(resolve, 3000);
			}),
		]);
	} finally {
		window.clearTimeout(timeout);
	}
}

/** A navigation the service worker passes to the network instead of the cached shell. */
function networkReloadUrl(): string {
	const destination = new URL(window.location.href);
	destination.searchParams.set(
		"_nf_reload",
		`${Date.now()}-${Math.random().toString(16).slice(2)}`,
	);
	return destination.href;
}

let leavingForStartupPage = false;

/**
 * Leave the app for the startup status page when an API answer came from it.
 *
 * With a service worker the app shell loads from cache even while the server is still starting,
 * and every API call then gets the startup page's 503. Reloading through the network lands on
 * that page instead, which shows progress and reloads into the app once the server is up.
 */
export function leaveForStartupPageIfStarting(response: Response): void {
	if (leavingForStartupPage || !response.headers.has(STARTUP_STATUS_HEADER)) return;
	leavingForStartupPage = true;
	window.location.replace(networkReloadUrl());
}

let reloadPromise: Promise<void> | undefined;

function tryWorkerUpdate(): Promise<boolean> {
	const serviceWorker = navigator.serviceWorker;
	if (!serviceWorker?.getRegistration) return Promise.resolve(false);
	return new Promise((resolve) => {
		const previousController = serviceWorker.controller;
		let registration: ServiceWorkerRegistration | undefined;
		let channel: MessageChannel | undefined;
		let settled = false;
		const controller = new AbortController();
		const finish = (updated: boolean) => {
			if (settled) return;
			settled = true;
			window.clearTimeout(timeout);
			controller.abort();
			serviceWorker.removeEventListener("controllerchange", changed);
			channel?.port1.close();
			channel?.port2.close();
			resolve(updated);
		};
		const changed = () => {
			if (
				registration?.active &&
				serviceWorker.controller !== previousController &&
				serviceWorker.controller === registration.active
			)
				finish(true);
		};
		const timeout = window.setTimeout(() => finish(false), WORKER_UPDATE_TIMEOUT_MS);
		serviceWorker.addEventListener("controllerchange", changed);
		void (async () => {
			registration = await serviceWorker.getRegistration(
				new URL(getAppBase(), window.location.href).href,
			);
			if (settled) return;
			if (!registration || !isAppRegistration(registration)) return finish(false);
			await registration.update();
			if (settled) return;
			const active = registration.active;
			if (!active) return;
			const health = await fetchServerHealth(3000, controller.signal);
			if (settled || !health?.version) return;
			const { appVersionsMatch } = await import("./version-match");
			if (settled) return;
			const serverVersion = health.version;
			channel = new MessageChannel();
			channel.port1.onmessage = (event) => {
				if (
					typeof event.data?.version === "string" &&
					appVersionsMatch(event.data.version, serverVersion)
				) {
					finish(true);
				}
			};
			active.postMessage({ type: "GET_VERSION" }, [channel.port2]);
		})().catch(() => finish(false));
	});
}

/**
 * Coalesce concurrent refresh attempts, but allow retry if the page stays alive
 * (e.g. the user cancels beforeunload). Automatic version checks keep their own
 * loop guard in version-refresh.ts; a completed attempt must not block manual retry.
 * A unique URL avoids HTTP HTML cache reuse, but cannot force a still-controlling old SW
 * to use the network (it may ignore search). Unregistration is best effort and does not
 * detach the current document; SW navigation handling must also be network-first.
 */
export function clearPwaCacheAndReload({ clearCaches = false } = {}): Promise<void> {
	reloadPromise ??= Promise.resolve()
		.then(async () => {
			if (clearCaches || !(await tryWorkerUpdate())) await clearPwaCache();
			window.location.replace(networkReloadUrl());
		})
		.finally(() => {
			reloadPromise = undefined;
		});
	return reloadPromise;
}

/**
 * Poll the backend until the updated server is responding, then clear stale PWA
 * state and reload into the new frontend bundle.
 *
 * A failed startup recovery is reported but never blocks the reload — see
 * `isUpdatedServerReadyForReload`. The reason is stashed first so it survives the reload that
 * is about to discard this page; otherwise letting the reload through would silently drop the
 * only explanation the user ever gets.
 */
export async function waitForUpdatedServerAndReload({
	targetVersion,
	requestTimeoutMs = 3000,
	intervalMs = 1000,
	maxWaitMs = 5 * 60 * 1000,
	signal,
}: WaitForUpdatedServerOptions = {}): Promise<void> {
	const normalizedTarget = normalizeVersion(targetVersion);
	if (!normalizedTarget) {
		throw new Error("Updated server target version is required before automatic reload.");
	}
	const deadline = Date.now() + maxWaitMs;
	while (!signal?.aborted) {
		const health = await fetchServerHealth(requestTimeoutMs, signal);
		if (signal?.aborted) return;
		if (isUpdatedServerReadyForReload(health, normalizedTarget)) {
			if (health?.readiness === "failed" || health?.status === "failed") {
				stashStartupRecoveryFailure(health?.recoveryError);
			}
			await clearPwaCacheAndReload();
			return;
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`Timed out waiting for updated server version ${normalizedTarget} after ${Math.round(maxWaitMs / 1000)} seconds.`,
			);
		}
		await delay(Math.min(intervalMs, Math.max(deadline - Date.now(), 0)), signal);
	}
}
