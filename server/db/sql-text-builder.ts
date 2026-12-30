/**
 * Drizzle's SQL text builder, without the work it repeats for every chunk.
 *
 * Every query run through Drizzle is turned into SQL text first, by walking a tree of a few hundred
 * chunks. For each chunk Drizzle asks up to eleven classes in turn "are you one of these?", each
 * time following the prototype chain, and each nesting level copies its settings and concatenates
 * the text and parameters below it again. While agents run, turning queries into text took about a
 * quarter of the main thread's busy time, as much as SQLite itself.
 *
 * Here a chunk's class is looked up once per prototype, and all levels append to one result. The
 * output is the same, character for character: `sql-text-builder.test.ts` runs both side by side.
 */
import {
	Column,
	is,
	Name,
	Param,
	Placeholder,
	SQL,
	StringChunk,
	Subquery,
	Table,
	View,
} from "drizzle-orm";

interface BuildConfig {
	casing: { getColumnCasing(column: Column): string };
	escapeName(name: string): string;
	escapeParam(index: number, value: unknown): string;
	escapeString(value: string): string;
	prepareTyping?(encoder: unknown): string;
	paramStartIndex?: { value: number };
	inlineParams?: boolean;
	invokeSource?: string;
}
interface BuiltQuery {
	sql: string;
	params: unknown[];
	typings?: string[];
}
interface Internals {
	shouldInlineParams: boolean;
	buildQueryFromSourceParams: Build;
	mapInlineParam(value: unknown, config: BuildConfig): string;
}
type Build = (this: Internals, chunks: unknown[], config: BuildConfig) => BuiltQuery;

type Kind =
	| "text"
	| "name"
	| "sql"
	| "table"
	| "column"
	| "view"
	| "param"
	| "placeholder"
	| "aliased"
	| "subquery"
	| "other";
/** In the order Drizzle asks. */
const KINDS = [
	[StringChunk, "text"],
	[Name, "name"],
	[SQL, "sql"],
	[Table, "table"],
	[Column, "column"],
	[View, "view"],
	[Param, "param"],
	[Placeholder, "placeholder"],
	[SQL.Aliased, "aliased"],
	[Subquery, "subquery"],
] as const;
/** `is()` looks at nothing but the prototype chain, so its answer holds for the prototype. */
const kinds = new WeakMap<object, Kind>();
function kindOf(chunk: object): Kind {
	const prototype = Object.getPrototypeOf(chunk) as object | null;
	const known = prototype ? kinds.get(prototype) : undefined;
	if (known) return known;
	const kind = KINDS.find(([type]) => is(chunk, type as never))?.[1] ?? "other";
	if (prototype) kinds.set(prototype, kind);
	return kind;
}

const TableSymbol = (Table as unknown as { Symbol: { Schema: symbol; Name: symbol } }).Symbol;
const IsAlias = Symbol.for("drizzle:IsAlias");
const ViewConfig = Symbol.for("drizzle:ViewBaseConfig");
const PgEnum = Symbol.for("drizzle:isPgEnum");

const build: Build = function (chunks, given) {
	const config = { ...given, paramStartIndex: given.paramStartIndex ?? { value: 0 } };
	const { casing, escapeName, escapeParam, prepareTyping, paramStartIndex } = config;
	const out: BuiltQuery = { sql: "", params: [] };
	const bind = (value: unknown, shown: unknown, typing: string) => {
		out.sql += escapeParam(paramStartIndex.value++, shown);
		out.params.push(value);
		(out.typings ??= []).push(typing);
	};
	const inlined = (value: unknown) => {
		out.sql += this.mapInlineParam(value, config);
	};
	// Drizzle's chunk classes keep these fields out of their public types.
	const append = (chunk: any, inline: boolean): void => {
		if (chunk === undefined) return;
		if (chunk !== null && typeof chunk === "object") {
			if (Array.isArray(chunk)) {
				out.sql += "(";
				for (let i = 0; i < chunk.length; i++) {
					if (i) out.sql += ", ";
					append(chunk[i], inline);
				}
				out.sql += ")";
				return;
			}
			switch (kindOf(chunk)) {
				case "text":
					out.sql += chunk.value.length === 1 ? (chunk.value[0] ?? "") : chunk.value.join("");
					return;
				case "name":
					out.sql += escapeName(chunk.value);
					return;
				case "sql": {
					const inner = inline || chunk.shouldInlineParams;
					for (const part of chunk.queryChunks) append(part, inner);
					return;
				}
				case "table": {
					const schema = chunk[TableSymbol.Schema];
					if (schema !== undefined && !chunk[IsAlias]) out.sql += `${escapeName(schema)}.`;
					out.sql += escapeName(chunk[TableSymbol.Name]);
					return;
				}
				case "column": {
					const name = escapeName(casing.getColumnCasing(chunk));
					if (config.invokeSource !== "indexes") {
						const table = chunk.table;
						const schema = table[TableSymbol.Schema];
						if (schema !== undefined && !table[IsAlias]) out.sql += `${escapeName(schema)}.`;
						out.sql += `${escapeName(table[TableSymbol.Name])}.`;
					}
					out.sql += name;
					return;
				}
				case "view": {
					const view = chunk[ViewConfig];
					if (view.schema !== undefined && !view.isAlias) out.sql += `${escapeName(view.schema)}.`;
					out.sql += escapeName(view.name);
					return;
				}
				case "param": {
					const { value, encoder } = chunk;
					if (value !== null && typeof value === "object" && kindOf(value) === "placeholder")
						return bind(chunk, chunk, "none");
					const mapped = value === null ? null : encoder.mapToDriverValue(value);
					if (mapped !== null && typeof mapped === "object" && kindOf(mapped) === "sql")
						return append(mapped, inline);
					if (inline) return inlined(mapped);
					return bind(mapped, mapped, prepareTyping ? prepareTyping(encoder) : "none");
				}
				case "placeholder":
					return bind(chunk, chunk, "none");
				case "aliased":
					if (chunk.fieldAlias === undefined) break;
					out.sql += escapeName(chunk.fieldAlias);
					return;
				case "subquery":
					if (!chunk._.isWith) {
						out.sql += "(";
						append(chunk._.sql, inline);
						out.sql += ") ";
					}
					out.sql += escapeName(chunk._.alias);
					return;
			}
		} else if (typeof chunk === "function" && chunk[PgEnum] === true) {
			if (chunk.schema) out.sql += `${escapeName(chunk.schema)}.`;
			out.sql += escapeName(chunk.enumName);
			return;
		}
		if (typeof chunk?.getSQL === "function") {
			const bare = chunk.shouldOmitSQLParens?.();
			if (!bare) out.sql += "(";
			append(chunk.getSQL(), inline);
			if (!bare) out.sql += ")";
			return;
		}
		if (inline) inlined(chunk);
		else bind(chunk, chunk, "none");
	};
	const inline = Boolean(given.inlineParams || this.shouldInlineParams);
	for (const chunk of chunks) append(chunk, inline);
	return out;
};

const prototype = SQL.prototype as unknown as Internals;
/** Drizzle's own, for the comparison test. */
export const drizzleBuild: Build = prototype.buildQueryFromSourceParams;
export function installSqlTextBuilder(): void {
	prototype.buildQueryFromSourceParams = build;
}
