import { hotSafe } from "../hot-safe";

/**
 * A long-lived cache or registry that memory diagnostics measures by name. Values pinned with
 * `hotSafe` are found without registering; register what is private to a module or a closure.
 * Registering costs one map entry: `read` runs only while a report is being collected.
 */
export interface MemoryHolder {
	readonly name: string;
	/** What it holds now. The id is a narrator id when `perSession` is set, and is reported. */
	read(): Iterable<readonly [id: string, value: unknown]>;
	readonly perSession?: boolean;
	/** The holder's own byte budget, if it has one. */
	readonly limitBytes?: number;
}

/** A WeakMap-like cache: `lookup` returns what it holds for an object the walk reached. */
export interface MemorySideTable {
	readonly name: string;
	lookup(owner: object): unknown;
}

const holders = hotSafe("memory.holders", () => new Map<string, MemoryHolder>());
const sideTables = hotSafe("memory.sideTables", () => new Map<string, MemorySideTable>());

/** Module-level registration; a hot reload replaces the holder of the same name. */
export function registerMemoryHolder(holder: MemoryHolder): void {
	holders.set(holder.name, holder);
}

export function registerMemorySideTable(table: MemorySideTable): void {
	sideTables.set(table.name, table);
}

export function memoryHolders(): readonly MemoryHolder[] {
	return [...holders.values()];
}

export function memorySideTables(): readonly MemorySideTable[] {
	return [...sideTables.values()];
}
