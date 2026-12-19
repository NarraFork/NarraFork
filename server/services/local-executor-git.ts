/**
 * Local Git work on the local executor (`git.workspace` in the executor routes).
 * Loaded lazily by its callers' imports of the route table and connections.
 */
import type { ExecutionBackend } from "../lib/agent/execution/backend";
import { LocalExecutorGitNotServedError } from "./remote-git-service";

/** The local executor's backend when `git.workspace` routes to it now, else null. */
export async function localExecutorGitBackend(): Promise<ExecutionBackend | null> {
	const routes = await import("../lib/local-executor/routes");
	const endpoint = await routes.localExecutorEndpointFor("git.workspace");
	if (!endpoint) return null;
	const { executorBackendFor } = await import("./device-connection-service");
	const backend = executorBackendFor(endpoint);
	if (backend) return backend;
	// Ready a moment ago, disconnected now: the same rule as any unavailable executor.
	if (routes.executorRouteChoice("git.workspace") === "executor")
		throw new routes.LocalExecutorRouteUnavailableError("git.workspace", "unavailable");
	routes.recordExecutorFallback("git.workspace", "unavailable");
	return null;
}

/**
 * Whether a call the local executor could not serve may run in-process: on the
 * `auto` route, yes; on `executor`, never quietly (design §4.1).
 */
export async function localExecutorGitFallsBack(): Promise<boolean> {
	const routes = await import("../lib/local-executor/routes");
	return routes.executorRouteChoice("git.workspace") !== "executor";
}

/**
 * `service` (the local executor's Git service), with each call the executor could
 * not serve ({@link LocalExecutorGitNotServedError}) run again by the same method
 * of `inProcess` and counted as a fallback. A method `inProcess` lacks fails as
 * the executor's call did.
 */
export function withInProcessGitFallback<S extends object>(service: S, inProcess: object): S {
	const fallbacks = inProcess as Record<PropertyKey, unknown>;
	async function fallBack(error: unknown, method: PropertyKey, args: unknown[]): Promise<unknown> {
		const fallback = fallbacks[method];
		if (!(error instanceof LocalExecutorGitNotServedError) || typeof fallback !== "function")
			throw error;
		const routes = await import("../lib/local-executor/routes");
		routes.recordExecutorFallback("git.workspace", error.reason, error.detail);
		return fallback.apply(inProcess, args);
	}
	return new Proxy(service, {
		get(target, method, receiver) {
			const value: unknown = Reflect.get(target, method, receiver);
			if (typeof value !== "function") return value;
			return (...args: unknown[]) => {
				let result: unknown;
				try {
					result = value.apply(target, args);
				} catch (error) {
					return fallBack(error, method, args);
				}
				return result instanceof Promise
					? result.catch((error: unknown) => fallBack(error, method, args))
					: result;
			};
		},
	});
}
