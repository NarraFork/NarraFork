/**
 * Local Git work on the local executor (`git.workspace` in the executor routes).
 * Loaded lazily by its callers' imports of the route table and connections.
 */
import type { ExecutionBackend } from "../lib/agent/execution/backend";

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
