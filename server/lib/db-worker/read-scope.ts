import { AsyncLocalStorage } from "node:async_hooks";
import { hotSafe } from "../hot-safe";

/**
 * Who a pooled database read is for. Reads with a scope rotate fairly against each other in the
 * read pool and each scope has its own waiting cap, so one team's burst (many subagents starting
 * at once) waits behind its own reads instead of filling the queue for everyone.
 *
 * The scope is an opaque label. Narrator work sets it to its admission root, so a parent and all
 * of its subagents share one scope. Reads outside any scope (page loads, background jobs) stay
 * unscoped and keep their place in line.
 */
const readScope = hotSafe(
	"narrafork.dbReadScope",
	() => new AsyncLocalStorage<string | undefined>(),
);

export function withDbReadScope<T>(scope: string, fn: () => T): T {
	return readScope.run(scope, fn);
}

export function currentDbReadScope(): string | undefined {
	return readScope.getStore();
}
