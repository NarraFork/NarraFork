import type { Snapshot } from "./pg-baseline-model";

const MiB = 1024 * 1024;
const MAX_SQL_BYTES = MiB;
const MAX_TOTAL_BYTES = 32 * MiB;
const MAX_SNAPSHOT_BYTES = 8 * MiB;
const MAX_FILES = 4096;
const MAX_TOKENS = 200_000;
const MAX_STATEMENTS = 32_768;
const MAX_DEPTH = 128;
const MAX_TABLES = 4096;
const MAX_COLUMNS = 1600;
const MAX_PROBLEMS = 128;

/** `start`/`end` are source offsets, so a statement's exact text (including the opaque body of a
 * dollar-quoted literal) can be recovered for the procedural allow-list digest. */
type Token = {
	kind: "word" | "identifier" | "literal" | "symbol";
	value: string;
	start: number;
	end: number;
};

/** A deliberately limited lexer, not a PostgreSQL expression or DDL generator.
 * Literal contents are opaque, so commas/semicolons/DDL words in them cannot affect layout. */
function lex(sql: string): Token[] {
	const tokens: Token[] = [];
	let tokenStart = 0;
	const push = (kind: Token["kind"], value: string, end: number) => {
		if (tokens.length >= MAX_TOKENS) throw new Error("SQL token limit exceeded");
		tokens.push({ kind, value, start: tokenStart, end });
	};
	for (let i = 0; i < sql.length;) {
		tokenStart = i;
		const char = sql[i];
		if (/\s/.test(char)) {
			i++;
			continue;
		}
		if (sql.startsWith("--", i)) {
			const end = sql.indexOf("\n", i + 2);
			i = end === -1 ? sql.length : end + 1;
			continue;
		}
		if (sql.startsWith("/*", i)) {
			i += 2;
			let depth = 1;
			while (i < sql.length && depth > 0) {
				if (sql.startsWith("/*", i)) {
					if (++depth > MAX_DEPTH) throw new Error("Comment nesting limit exceeded");
					i += 2;
				} else if (sql.startsWith("*/", i)) {
					depth--;
					i += 2;
				} else i++;
			}
			if (depth !== 0) throw new Error("Unterminated block comment");
			continue;
		}
		if (char === '"' || char === "'") {
			const escaped =
				char === "'" &&
				i > 0 &&
				/[eE]/.test(sql[i - 1]) &&
				(i < 2 || !/[A-Za-z0-9_$]/.test(sql[i - 2]));
			let value = "";
			let closed = false;
			i++;
			while (i < sql.length) {
				if (escaped && sql[i] === "\\") {
					i += 2;
					continue;
				}
				if (sql[i] === char) {
					if (sql[i + 1] === char) {
						if (char === '"') value += char;
						i += 2;
						continue;
					}
					i++;
					closed = true;
					break;
				}
				if (char === '"') value += sql[i];
				i++;
			}
			if (!closed) throw new Error("Unterminated quoted identifier/string");
			push(char === '"' ? "identifier" : "literal", value, i);
			continue;
		}
		if (char === "$") {
			const delimiter = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))?.[0];
			if (delimiter) {
				const end = sql.indexOf(delimiter, i + delimiter.length);
				if (end === -1) throw new Error("Unterminated dollar string");
				i = end + delimiter.length;
				push("literal", "", i);
				continue;
			}
		}
		if (/[A-Za-z_]/.test(char)) {
			const start = i++;
			while (i < sql.length && /[A-Za-z0-9_$]/.test(sql[i])) i++;
			push("word", sql.slice(start, i).toLowerCase(), i);
			continue;
		}
		push("symbol", char, i + 1);
		i++;
	}
	return tokens;
}

/** Split only at zero grouping depth, including ARRAY[...] defaults. */
function split(tokens: readonly Token[], separator: string): Token[][] {
	const parts: Token[][] = [];
	const stack: string[] = [];
	let current: Token[] = [];
	for (const token of tokens) {
		if (token.kind === "symbol") {
			if (token.value === "(" || token.value === "[") {
				if (stack.length >= MAX_DEPTH) throw new Error("SQL grouping limit exceeded");
				stack.push(token.value === "(" ? ")" : "]");
			} else if (token.value === ")" || token.value === "]") {
				if (stack.pop() !== token.value) throw new Error("Unbalanced SQL grouping");
			} else if (token.value === ";" && stack.length > 0) {
				throw new Error("Semicolon inside SQL grouping");
			}
			if (token.value === separator && stack.length === 0) {
				parts.push(current);
				current = [];
				continue;
			}
		}
		current.push(token);
	}
	if (stack.length > 0) throw new Error("Unbalanced SQL grouping");
	parts.push(current);
	return parts;
}

class Cursor {
	position = 0;
	constructor(readonly tokens: readonly Token[]) {}
	keyword(word: string): boolean {
		const token = this.tokens[this.position];
		if (token?.kind !== "word" || token.value !== word) return false;
		this.position++;
		return true;
	}
	expect(word: string): void {
		if (!this.keyword(word)) throw new Error(`Expected ${word}`);
	}
	symbol(value: string): boolean {
		const token = this.tokens[this.position];
		if (token?.kind !== "symbol" || token.value !== value) return false;
		this.position++;
		return true;
	}
	identifier(): string {
		const token = this.tokens[this.position++];
		if (
			!token ||
			(token.kind !== "word" && token.kind !== "identifier") ||
			!token.value ||
			Buffer.byteLength(token.value) > 63
		)
			throw new Error("Expected supported PostgreSQL identifier (1–63 UTF-8 bytes)");
		return token.value;
	}
	table(): string {
		const name = this.identifier();
		if (!this.symbol(".")) return name;
		if (name !== "public") throw new Error(`Unsupported schema ${name}`);
		return this.identifier();
	}
	end(): void {
		if (this.position !== this.tokens.length) throw new Error("Unsupported trailing SQL syntax");
	}
	rest(): readonly Token[] {
		return this.tokens.slice(this.position);
	}
}

const constraints = new Set(["constraint", "primary", "foreign", "unique", "check", "exclude"]);
function isConstraint(token: Token | undefined): boolean {
	return token?.kind === "word" && constraints.has(token.value);
}
function optionalExists(cursor: Cursor, negated = false): boolean {
	if (!cursor.keyword("if")) return false;
	if (negated) cursor.expect("not");
	cursor.expect("exists");
	return true;
}
function columns(order: Map<string, string[]>, table: string): string[] {
	const list = order.get(table);
	if (!list) throw new Error(`Unknown SQL table ${table}`);
	return list;
}
function append(list: string[], column: string): void {
	if (list.includes(column)) throw new Error(`Duplicate SQL column ${column}`);
	if (list.length >= MAX_COLUMNS) throw new Error("Column count limit exceeded");
	list.push(column);
}
function requireDefinition(tokens: readonly Token[]): void {
	if (!tokens.length || !["word", "identifier"].includes(tokens[0].kind))
		throw new Error("Unsupported/missing column type definition");
}

function createTable(cursor: Cursor, order: Map<string, string[]>): void {
	const ifNotExists = optionalExists(cursor, true);
	const table = cursor.table();
	if (!cursor.symbol("("))
		throw new Error("Unsupported CREATE TABLE AS/OF/LIKE or missing definitions");
	const start = cursor.position;
	let depth = 1;
	while (cursor.position < cursor.tokens.length && depth > 0) {
		if (cursor.symbol("(")) depth++;
		else if (cursor.symbol(")")) depth--;
		else cursor.position++;
	}
	if (depth !== 0) throw new Error("Unbalanced CREATE TABLE definitions");
	const definitions = split(cursor.tokens.slice(start, cursor.position - 1), ",");
	cursor.end(); // INHERITS, partitions, CTAS and typed tables require a different model.
	const list: string[] = [];
	for (const definition of definitions) {
		if (definition.length === 0) throw new Error("Empty CREATE TABLE definition");
		if (isConstraint(definition[0])) continue;
		if (definition[0].kind === "word" && definition[0].value === "like")
			throw new Error("Unsupported CREATE TABLE LIKE");
		const column = new Cursor(definition);
		const name = column.identifier();
		requireDefinition(column.rest());
		append(list, name);
	}
	if (order.has(table)) {
		if (ifNotExists) return;
		throw new Error(`Duplicate SQL table ${table}`);
	}
	if (order.size >= MAX_TABLES) throw new Error("Table count limit exceeded");
	order.set(table, list);
}

function alterTable(cursor: Cursor, order: Map<string, string[]>): void {
	const ifExists = optionalExists(cursor);
	cursor.keyword("only");
	let table = cursor.table();
	if (ifExists && !order.has(table)) return;
	for (const action of split(cursor.rest(), ",")) {
		const part = new Cursor(action);
		const list = columns(order, table);
		if (part.keyword("add")) {
			if (isConstraint(part.tokens[part.position])) continue;
			part.keyword("column");
			const optional = optionalExists(part, true);
			const name = part.identifier();
			requireDefinition(part.rest());
			if (optional && list.includes(name)) continue;
			append(list, name);
		} else if (part.keyword("drop")) {
			if (part.keyword("constraint")) continue;
			part.keyword("column");
			const optional = optionalExists(part);
			const name = part.identifier();
			if (!part.keyword("cascade")) part.keyword("restrict");
			part.end();
			const index = list.indexOf(name);
			if (index === -1 && !optional) throw new Error(`Unknown SQL column ${table}.${name}`);
			if (index !== -1) list.splice(index, 1);
		} else if (part.keyword("rename")) {
			if (part.keyword("constraint")) {
				part.identifier();
				part.expect("to");
				part.identifier();
				part.end();
				continue;
			}
			if (part.keyword("to")) {
				const renamed = part.identifier();
				part.end();
				if (order.has(renamed)) throw new Error(`Duplicate SQL table ${renamed}`);
				order.delete(table);
				order.set(renamed, list);
				table = renamed;
			} else {
				part.keyword("column");
				const old = part.identifier();
				part.expect("to");
				const renamed = part.identifier();
				part.end();
				const index = list.indexOf(old);
				if (index === -1) throw new Error(`Unknown SQL column ${table}.${old}`);
				if (list.includes(renamed)) throw new Error(`Duplicate SQL column ${table}.${renamed}`);
				list[index] = renamed;
			}
		} else if (part.keyword("alter")) {
			if (part.keyword("constraint")) continue;
			part.keyword("column");
			const name = part.identifier();
			if (!list.includes(name)) throw new Error(`Unknown SQL column ${table}.${name}`);
			const words = part.rest().map((token) => (token.kind === "word" ? token.value : "?"));
			const prefix = words.slice(0, 3).join(" ");
			if (
				!words.length ||
				!(
					words[0] === "type" ||
					/^(set|drop) (default|not null|identity|expression|generated|storage|compression|statistics)/.test(
						prefix,
					) ||
					prefix === "set data type" ||
					prefix.startsWith("add generated ")
				)
			)
				throw new Error(`Unsupported ALTER COLUMN action for ${table}.${name}`);
		} else if (part.keyword("validate") && part.keyword("constraint")) {
			part.identifier();
			part.end();
		} else if (
			(part.keyword("disable") || part.keyword("enable")) &&
			part.keyword("row") &&
			part.keyword("level") &&
			part.keyword("security")
		) {
			// drizzle-kit emits this before DROP TABLE. It does not add, drop, or reorder columns.
			part.end();
		} else throw new Error(`Unsupported ALTER TABLE action for ${table}`);
	}
}

function dropTable(cursor: Cursor, order: Map<string, string[]>): void {
	const ifExists = optionalExists(cursor);
	const remainder = [...cursor.rest()];
	const last = remainder[remainder.length - 1];
	if (last?.kind === "word" && ["cascade", "restrict"].includes(last.value)) remainder.pop();
	for (const item of split(remainder, ",")) {
		const part = new Cursor(item);
		const table = part.table();
		part.end();
		if (!order.delete(table) && !ifExists) throw new Error(`Unknown SQL table ${table}`);
	}
}

/** The baseline's UPDATE backfill and SELECT setval call only these builtins.
 * Unknown functions/procedural statements could execute dynamic DDL; never infer their effects. */
function dataOnly(tokens: readonly Token[]): void {
	const safe = new Set(["setval", "pg_get_serial_sequence", "coalesce", "max", "in", "values"]);
	for (let i = 0; i < tokens.length - 1; i++) {
		const token = tokens[i];
		if (
			["word", "identifier"].includes(token.kind) &&
			tokens[i + 1].kind === "symbol" &&
			tokens[i + 1].value === "(" &&
			(token.kind !== "word" || !safe.has(token.value) || tokens[i - 1]?.value === ".")
		)
			throw new Error(`Unsupported potentially dynamic SQL function ${token.value}`);
	}
}

/**
 * Reviewed procedural statements, admitted by EXACT text only.
 *
 * Layout replay cannot see inside a dollar-quoted body, so procedural DDL stays fail-closed in
 * general. Admitted statements are the model-history revision triggers of migration 0012 (they
 * bump integer counters), the numeric context-stats copy of migration 0022 (it upserts one
 * existing table), the model-history v2 reinstall of migration 0029 (it drops the v1
 * triggers and functions; v2 also sets a tool block's phase and queues envelopes for block
 * sync), the v3 reinstall of migration 0032 (v2's bodies, skipping state-only writes), the v4
 * reinstall of migration 0092 (v3's bodies, skipping tombstoned sessions), the v5 reinstall of
 * migration 0095 (v4's bodies, with the context summary read from narrator_context_blobs), and
 * the v6 reinstall of migration 0096 (v5's bodies, bumping the revision on narrator_runtime),
 * the counter backfill of migration 0098 (it upserts narrator_runtime from narrators), and the
 * revision backfill and v7 reinstall of migration 0099 (v6's bodies, seeding a missing runtime
 * row with 1), the result copy, cleared-marker flag and v9 reinstall of migration 0102 (v8's
 * bodies, reading results only from narrator_tool_outputs), 0107's artifact owner repair, the
 * v10 reinstall of migration 0109 (v9's bodies, bumping only the owner for a summary) and the v11
 * reinstall of migration 0115 (v10's bodies, bumping nobody for a title).
 * None of them alter, create or drop a relation or column. Each entry is the
 * SHA-256 of the statement as written in the SQL file (trimmed, without its terminating
 * semicolon); a single changed character falls back to the generic rejection and requires a
 * fresh review here.
 */
const REVIEWED_PROCEDURAL_STATEMENTS = new Map<string, string>([
	// 0012_narrator_model_history_revision.sql
	[
		"4771573f041a0f54e3ea0665ef68ee93aea8f0be9c027c72de57d693732cce33",
		"function model_history_v1_message",
	],
	[
		"9dcbda8218ea5783c1bc304ab0d7472816d21a45a0fb4dc0d9b955a8ba113c39",
		"trigger model_history_v1_message",
	],
	[
		"2a90b0a82ef23a094793b4b8ae322c6725192bcaa2a0f829720cb816c3063f67",
		"function model_history_v1_tool",
	],
	[
		"135b8ca862703e6c811b7f2e7da3585600201e6d6be1f187b9c297a9edf94446",
		"trigger model_history_v1_tool",
	],
	[
		"a1e81f82f84ea6999608cba94b3cb28c6d9e46ec1a62c4538a67e42a70feb16f",
		"function model_history_v1_ref",
	],
	[
		"d59312f6957e2345c014e0f9ea6ec918edf029e7bceb02909bbe8d13220fffcf",
		"trigger model_history_v1_ref",
	],
	[
		"4a4d437cd8296f4b050c4f812bdfab84876a3dd5090821a8da85f70c7fa6e4d8",
		"function model_history_v1_sender",
	],
	[
		"f6f18636aabff4b30eb9d592463bb999f5b249322c936328371b9abbdd928798",
		"trigger model_history_v1_sender",
	],
	[
		"5f257c52cde5633aaee32d32c6afbee74353d707b668edddd38573edea2983bb",
		"function model_history_v1_narrator",
	],
	[
		"5121c08ad3af983c5dbeb029b7bf4f0a43831fc3d945f9455e0d4596b270f2da",
		"trigger model_history_v1_narrator",
	],
	[
		"4549dcc98c05b70107eed1856f9687b2ab67795464f97dd8acd77d38b58d73ae",
		"seed model_history_revision_contracts",
	],
	// 0022_context_numeric_stats.sql — copy numeric segment stats into the narrow table.
	// The function and triggers only upsert that table; they do not create or alter relations.
	[
		"dc09f67bd5b97b0440d33d62c4c50db8b69957264bc8e8edda207e51dabf1dec",
		"seed narrator_message_context_stats",
	],
	[
		"83352de61b413232368259136465e60f215807870009912ce46b176471f38519",
		"function narrator_message_context_stats_sync",
	],
	[
		"e7c8c9b44becb63fe0e904db984449dceeac533d2d1e47def2b13705b1741ea6",
		"trigger narrator_message_context_stats_insert",
	],
	[
		"adb48fb8a2e584de04374d4bdd36395b87299f1d5b0b53e726ecdef2890b4c13",
		"trigger narrator_message_context_stats_update",
	],
	// 0029_block_storage.sql — model-history contract v2, a versioned reinstall: drops the v1
	// triggers and functions, then installs v2 (revision bumps, tool-block phase, sync queue).
	[
		"4c5764c911db08f3937bfb02348d51f48280d288fd440d90c95235e89151cf65",
		"drop trigger model_history_v1_message",
	],
	[
		"9cc4e00ae32c088206b57b187ad78ac2b0c7bf380b6eb4936bada7c229549d89",
		"drop function model_history_v1_message",
	],
	[
		"80d20309b0e1aa94bf39cd0b73152c1d444e56991090fb94c9462dfb96d12898",
		"drop trigger model_history_v1_tool",
	],
	[
		"f4c0a8ae4394d7101a6f7137079df965ef6e3d1a542dd3207f2cda47674facaa",
		"drop function model_history_v1_tool",
	],
	[
		"f0f0e5450bd8f2b7df6ac44f58762509439d064f8b0cd5d7a2fda96b051fa826",
		"drop trigger model_history_v1_ref",
	],
	[
		"b65f55e72fbae77dac9e1b63b070dc6f75cc3f219847e4e252d3694b4cdf0c65",
		"drop function model_history_v1_ref",
	],
	[
		"31b85ca08d3bbb2704492e773a6e78207730060c751cbd3c21c7424cefbcdd5d",
		"drop trigger model_history_v1_sender",
	],
	[
		"7083bf694ecddeb70dddc3a4df5864cb2948c399d6f90ec6478a2d5c649dd219",
		"drop function model_history_v1_sender",
	],
	[
		"958ca35d4a6c3d643555c98f6615fc6d239edd9454beb4766bc470c661fa9206",
		"drop trigger model_history_v1_narrator",
	],
	[
		"d87ec539a72e18ec8105ef0f96b3b0c151e9936983a42ea26b1e8ed03205c9c1",
		"drop function model_history_v1_narrator",
	],
	[
		"d783a8a4723fbbb75d7d996779701210b04332be4fc49aabb8a373e283363062",
		"function model_history_v2_message",
	],
	[
		"d6926c3eda8bf3ece36d20a00d1b3184ecdfb353c73def2e6e275e96c489965b",
		"trigger model_history_v2_message",
	],
	[
		"0e7d7020a026dd1ac6a13676237aeab86ca933c2c70652e64c913b65ffb5b93f",
		"function model_history_v2_tool",
	],
	[
		"931aa34270cceff36c06bd857b4ae3d40f0c454ef58a9c87d6543358673954eb",
		"trigger model_history_v2_tool",
	],
	[
		"b9503fe634712ea69dee9063f32d4fbaffa22ea4d22a135b5c0827d719afcafb",
		"function model_history_v2_ref",
	],
	[
		"a5a5a58b2b2ac2cb01b590dfa994d229ada38a7b1a0afb8f9767201c32c153b4",
		"trigger model_history_v2_ref",
	],
	[
		"3928308ba47d26eca2c8ee3e3656343fcfba7a7c300668ca4a6c057540a5fb6a",
		"function model_history_v2_block",
	],
	[
		"ecd3e22563f3ae338b9ffdc5733647b6df08aa0ff27307b2e4b138b7bd58083a",
		"trigger model_history_v2_block",
	],
	[
		"0064fe3b4d6636f136b40229e77e5f7139599b01426f55a7b6fb61eacf4ca619",
		"function model_history_v2_tool_phase",
	],
	[
		"8abd70c11747beb4501aa6b16b77a5c9cb584a7a95878d36178ee7c7448e4e56",
		"trigger model_history_v2_tool_phase",
	],
	[
		"e5fbbb143be30768ed5ca37e5738736c27bd8c6a6aa464f53073194540ec1c8c",
		"function model_history_v2_sync_message",
	],
	[
		"7a7df5459db3608e9741bc53f873d62ec43f334f6c3be435d647d85a23e14fb0",
		"trigger model_history_v2_sync_message",
	],
	[
		"89f64c3a69622dbdba888396475006455439f8b6fd40c4fee36f17cc75f3be5a",
		"function model_history_v2_sync_tool",
	],
	[
		"6d9fb645eb12b0fda8257f307d3fb49a8466d7c5f8f1a828e8fb66339584f9fb",
		"trigger model_history_v2_sync_tool",
	],
	[
		"075a5660d50efb2b6d80c78fbc307a97968f193077a52fb401e5b2110c8f94ce",
		"function model_history_v2_sender",
	],
	[
		"a611b18a131d1585f1e704216651a30292b3bbc0f6c8751b3a9fe7352f13d61e",
		"trigger model_history_v2_sender",
	],
	[
		"b75813f047288bbb4c995647fbae67d429184528c606d587b9c4542083b33190",
		"function model_history_v2_narrator",
	],
	[
		"1b39a2e3c3f5d8351c562cc8efb72579929b1a7fec62a689174dc815105ae48b",
		"trigger model_history_v2_narrator",
	],
	[
		"86db7cec3aadd9b1a291f6450f678045f020d93eca502eb0924b656714aeedd4",
		"seed model_history_revision_contracts",
	], // 0032_block_state_writes.sql — model-history contract v3, a versioned reinstall: drops the
	// v1 (identical to 0029's, admitted above) and v2 triggers and functions, then installs v3.
	// Bodies are v2's (revision bumps, tool-block phase, sync queue) except that a body change
	// carried by a state-only write (`state_revision` moved) neither bumps nor queues a sync.
	[
		"b6fa9ca4db465b23963167c07ff13bdf207b1e90ec699cc2cf4499d3155904e7",
		"drop trigger model_history_v2_block",
	],
	[
		"6a3ee70dd6f715cc01046f22e81b17d9d8b397a1929657e73391d0d2a4ae3600",
		"drop function model_history_v2_block",
	],
	[
		"4eb14de8c064df13cf4f55fab91a2065138618c0e212c5476f262cd282a98a1f",
		"drop trigger model_history_v2_message",
	],
	[
		"4159a609e64b7c0bacac8cb6a1250b202e7b7199e14a34d02b95f6f01aba6ac0",
		"drop function model_history_v2_message",
	],
	[
		"ebc69d839041de603db650762610740ef1d27fafac90ea5d7bc433c795dde767",
		"drop trigger model_history_v2_narrator",
	],
	[
		"d26a2c3a5ba9852941afe8bce2bdef4392d7de1b92e314080ff64af99228ad0d",
		"drop function model_history_v2_narrator",
	],
	[
		"8d6d1e0ee8f0bb2ea558fe2d4a0be9c0c572eb2ba7e81e80498b18bd7320d910",
		"drop trigger model_history_v2_ref",
	],
	[
		"f21e81752ea0b9f01314fb72f8c4600250da6d8cdb5182ee4f55a6a7bab90608",
		"drop function model_history_v2_ref",
	],
	[
		"6caf6fcce3d7670a6e9edb7de332471199d497b33238e32702e8c1482958779c",
		"drop trigger model_history_v2_sender",
	],
	[
		"f7a07fd1769a53dc8a60c0981f29408a428c0c5ba50c7a2a22ef932bb5c01306",
		"drop function model_history_v2_sender",
	],
	[
		"08171cf681fc4601755d291f5f9b849a5ffa711aff056925a854b60513dc3c39",
		"drop trigger model_history_v2_sync_message",
	],
	[
		"8fe829fc0eaceb62eea8851e08440a529f98de00ad46d0fbc9ac659e5bcd75c0",
		"drop function model_history_v2_sync_message",
	],
	[
		"80c35a995699fdc3292f00a05563b3e2230162ee9aedd6568845da76752b1ab4",
		"drop trigger model_history_v2_sync_tool",
	],
	[
		"71a6e897ee0f6c2392fc0322598996751512313cd941b46c1445c9c3f7e12bec",
		"drop function model_history_v2_sync_tool",
	],
	[
		"fca67a32fcdb7653bd79dd39d2a96d73742ff3b8a46b23e99b0498e707ac4606",
		"drop trigger model_history_v2_tool",
	],
	[
		"7adc55ea56705d46f4242d39141054cf5c218c0dcac264fb3567788c6b79b7a5",
		"drop function model_history_v2_tool",
	],
	[
		"6c3d9cc888d18bd3567e1c623cbb41140dcec11e45cc5fc2640ef2df1332fe19",
		"drop trigger model_history_v2_tool_phase",
	],
	[
		"1fca4d050230bb00020906ff571fe8cfb275e5a6c7c2474067f824f1beecaa97",
		"drop function model_history_v2_tool_phase",
	],
	[
		"020480d2ea4635270a066281a091742c73789cae058757fee4ea4ba6adceead7",
		"function model_history_v3_block",
	],
	[
		"0f613861586109fa19aa61a049a81a15b3609158e1a600fb24bb35cf6bca2b36",
		"trigger model_history_v3_block",
	],
	[
		"db6b7224bb19de85748d5d760373b8ac2976a70749943be3838dd771b2b62a71",
		"function model_history_v3_message",
	],
	[
		"4885eb7f72868b5a4792a6c80360fbb714207dd4392a129ee6a520ed9f8c6610",
		"trigger model_history_v3_message",
	],
	[
		"96231aea585f6b11b6877a679212ca9f62dd5550400c057a289a87eb3a1a7adc",
		"function model_history_v3_narrator",
	],
	[
		"74f5fe69acf0817face9e59b0aa00d0c18c19b64d1dcd7a4f958d5a3fdd8ba68",
		"trigger model_history_v3_narrator",
	],
	[
		"95c8339e98c6e96244dc83a18e2bc8cfd4d3a9184eed8a2c5e4fa7495656af41",
		"function model_history_v3_ref",
	],
	[
		"7d0491e5804a0a0cac246852f87333b89904cc8a2e7176da494fa8049f58aaf7",
		"trigger model_history_v3_ref",
	],
	[
		"47b4e2022b027855363bb27c5481543158f83e2252e32322d2b17b591f159b2d",
		"function model_history_v3_sender",
	],
	[
		"42f50663431da03b0d5618b33c363404f1a83bed1a2b570bb75823517f1b3ff1",
		"trigger model_history_v3_sender",
	],
	[
		"043a5a5b2ca706f3e92343f1c75587faf422d629b7a7dc8b7f6f0f03302f878b",
		"function model_history_v3_sync_message",
	],
	[
		"7e4357cec3310e9367e81cce1c7f9a1856e9db3a9cc3725b8f46994903ab1bc4",
		"trigger model_history_v3_sync_message",
	],
	[
		"4315610a299d811a48e9745135efa16b4bead351ac6a1b0370fbf7a7ffa1ea81",
		"function model_history_v3_sync_tool",
	],
	[
		"c5f7c4d4864a67a29412954459d5b2ef6f9a21f0b112430883f2efb74d263326",
		"trigger model_history_v3_sync_tool",
	],
	[
		"be786fc8166920136d4c1dbe393c9cb9578a883a92e4849c12618598fad21474",
		"function model_history_v3_tool",
	],
	[
		"7092284af0e6812ced6d97d7d28163d80d5d05d8bc526dfc4584cf1c03714183",
		"trigger model_history_v3_tool",
	],
	[
		"96a9a42f3ce3c279dd98562c0f102403d3c276adbf582325c5767387b2462a66",
		"function model_history_v3_tool_phase",
	],
	[
		"3c0bad8c22b457442fb7555b1fd17e9bb037a23b043d386bbc6bdae202ce7e5f",
		"trigger model_history_v3_tool_phase",
	],
	[
		"cb31b756676a5cda7d00a35e241e806f9acbace1f5f71d3ffa8d0574cc90c4ce",
		"seed model_history_revision_contracts",
	],
	// 0092_schema-prep.sql — model-history contract v4, a versioned reinstall: drops v1/v2
	// (identical to 0032's, admitted above) and v3, then installs v4. Bodies are v3's except that
	// a narrator revision bump skips tombstoned sessions (`deleted_at IS NULL`).
	[
		"37a2addb94c5cfa0e79443a170fc4254e6873bd1ffee8d623ceb8fc1b5d4cc07",
		"drop trigger model_history_v3_message",
	],
	[
		"90b6549f56857a9b14531dba8fb4e9bc473255379460af3bc3379c27a2c01f3a",
		"drop function model_history_v3_message",
	],
	[
		"9400bda05d78c04821e3d05fbf88416672aff313c96a8c8ed4bf486aa8f9a235",
		"drop trigger model_history_v3_tool",
	],
	[
		"812cf5034248d1959ddb79b675fa9cdfee383e81c81f06305cd84993e43bbfd9",
		"drop function model_history_v3_tool",
	],
	[
		"233069d8ae7fab8cc520637be6f1502cf1ca977102a455b44f10d8105523166d",
		"drop trigger model_history_v3_ref",
	],
	[
		"5ad578ede0b9ad77c2964fc5bc1d285319fe24542bcb3d01c2ef38c5d30a330a",
		"drop function model_history_v3_ref",
	],
	[
		"b00dc2218af2274360f1c45dab6de8850388f352b9ae3cc328559bf5541c2a03",
		"drop trigger model_history_v3_block",
	],
	[
		"6973ffd0a004e948020aeed6f307e3105d23f7953c53f16b2a5b4c6530cc0fec",
		"drop function model_history_v3_block",
	],
	[
		"206bdd9634fa5715ec3d4ed44c754e0dbbed658e984c0a52b1cea725216c7097",
		"drop trigger model_history_v3_tool_phase",
	],
	[
		"61fdc0024c2ccc8a780635f7e3f742c5022eed3690698294e67aaab298c5854f",
		"drop function model_history_v3_tool_phase",
	],
	[
		"decdd9a7375463482cca59f0c43ff5a54a181b01608f486d0574cd8e02f590a6",
		"drop trigger model_history_v3_sync_message",
	],
	[
		"857aba3f9b5cbda400e8a213825f47ed2f70614af5247c8b5d07399668f2e181",
		"drop function model_history_v3_sync_message",
	],
	[
		"17bba519fe2d3ca63096dcc56c2c17106e461f2e086f47bf3722edf7783f5774",
		"drop trigger model_history_v3_sync_tool",
	],
	[
		"3f17f153bc6db831628234514b9a97fea92a288974a90e59b8fd9979c3f85930",
		"drop function model_history_v3_sync_tool",
	],
	[
		"7fd38374d15ec58de7931734fb6881baa1fc0e67867dde7dbd2f7dda61e36fa5",
		"drop trigger model_history_v3_sender",
	],
	[
		"a3873f69192cf23978f7ea695e1139649e33006ac85775152d6379bfff932674",
		"drop function model_history_v3_sender",
	],
	[
		"2dceb2e446acfa60712907b5725bd230bce23a5ca5a11ccbd9caedadc2a8d624",
		"drop trigger model_history_v3_narrator",
	],
	[
		"6e5472ff2016ee2f79b45a661f509aaea6a0cbbab3be9ddd3102e1163b89efae",
		"drop function model_history_v3_narrator",
	],
	[
		"5560ee24cb2e52a91c62b24411e4d45801f879fa2ade19c392dccd0fa28e5fcc",
		"function model_history_v4_message",
	],
	[
		"338631ae7fe338b49026ddd56d03bc807f8c4bd3dffe8f09e39ea8454e250ac6",
		"trigger model_history_v4_message",
	],
	[
		"11e50e029899af5f46d0ec451f15686a789c9e673bc3de90b347a0c0e6ec810d",
		"function model_history_v4_tool",
	],
	[
		"800a74fe924dc319349828a193516f905c0504c2246a3dea54769e9c7ab76281",
		"trigger model_history_v4_tool",
	],
	[
		"0d096d08d45f5d30ab20471a979c978e2c484011a0aedf3d663d25495ecc6899",
		"function model_history_v4_ref",
	],
	[
		"dc0d4f95acc8b72cbd7cba82d8858ceca8f04c0d420d18a4a73f87fa7225467d",
		"trigger model_history_v4_ref",
	],
	[
		"7332be9e162791e4de5189e26aaf5056a1bc6a3d624c6bcc63daad94e02217f1",
		"function model_history_v4_block",
	],
	[
		"6104554bae59386d8ccfff06ddd85742fdbab7d55efea3f78cf04535db9cb2f7",
		"trigger model_history_v4_block",
	],
	[
		"f94c426ab02240780c0c85c55e66860c38ff362206b467d9f21f0be16de3d7e7",
		"function model_history_v4_tool_phase",
	],
	[
		"6d84dad703408ca9fdc62453c8fee4c49b71a9677f37ad96b432592890338388",
		"trigger model_history_v4_tool_phase",
	],
	[
		"cc903685f0a7e5b4ac79d580be6f2e52a7e94a7a4ddcec67e9725fbdbe233fd7",
		"function model_history_v4_sync_message",
	],
	[
		"32e107c5fc7ebbf7a6bf5e87827d631b1425c57623aa9783a3892ca08788f118",
		"trigger model_history_v4_sync_message",
	],
	[
		"b20d4daed935f016776a7543883be39aba88f5f0810855367ccf84cc2d9be289",
		"function model_history_v4_sync_tool",
	],
	[
		"868d0ae9b96339d40b132dcb810aeffdf650d6499346d30edca3ca684b03540f",
		"trigger model_history_v4_sync_tool",
	],
	[
		"87cad858ee493f6143625f1ec6a8b63c4b2cb6f9f8f2c3a984a84f98681b5b55",
		"function model_history_v4_sender",
	],
	[
		"446e15abf0d4b31bbae28b0dc12038bb2f78ae6618ee4aaf9605f93da1a13bae",
		"trigger model_history_v4_sender",
	],
	[
		"bc5a4e297c47546a9f9a014b3bc59e799d3420fdf3821f5629f5d98a295f8520",
		"function model_history_v4_narrator",
	],
	[
		"1171c26decb9268e7d2ee3820651e39ae055dbb050a202750c4e8095d6799faf",
		"trigger model_history_v4_narrator",
	],
	[
		"8f7c642f58974d15a0c707d4afd49504f84ee18ea952098a48ce08426847d6d4",
		"seed model_history_revision_contracts",
	],
	// 0093_narrator-context-blobs.sql — copies the legacy narrator blob columns into the new
	// side table (INSERT … SELECT … ON CONFLICT DO NOTHING). Data only; no relation or column.
	[
		"2845a04a607d7f059f435593d2138319df2b5869516e50685403905593dfe3cc",
		"seed narrator_context_blobs",
	],
	// 0095_narrator-context-summary.sql — model-history contract v5, a versioned reinstall: drops
	// v1–v3 (identical to 0092's, admitted above) and v4, then installs v5. Bodies are v4's except
	// that the narrator trigger counts a legacy summary change only while the side summary is NULL,
	// and a new summary trigger on narrator_context_blobs bumps when the visible summary changes.
	// The last seed copies legacy summaries into side rows (INSERT … SELECT … ON CONFLICT DO UPDATE
	// … WHERE side summary IS NULL). Data and triggers only; no relation or column.
	[
		"e45367a5b7cbf4c92c3f3d1e515b573bb2f5995fc3a93ae057f1b12a267b45a7",
		"drop trigger model_history_v4_message",
	],
	[
		"d7f10662abd5cbee42294ecc69c65412ce8f69b82215c14d7982bd40aab270e1",
		"drop function model_history_v4_message",
	],
	[
		"801fd747d21f1928698c389fae0107c1a33708faa2164dc454f8eda56eed6e4c",
		"drop trigger model_history_v4_tool",
	],
	[
		"7892756e9dc939666aac627498c0d388a6723c6582888ad59ba5030c44dc806e",
		"drop function model_history_v4_tool",
	],
	[
		"e8cb5c95995b0b9863925f1cded25ec25dbb232bbc1690e86e4167f1969fd6f6",
		"drop trigger model_history_v4_ref",
	],
	[
		"0deceefb7fa964ef16f221e870f80b87910cb954dcec9dace47ce157e3af6565",
		"drop function model_history_v4_ref",
	],
	[
		"ca1cc19284cbe36645e03ac3bd84edad2e446025ee77b711b9499747d3f8de35",
		"drop trigger model_history_v4_block",
	],
	[
		"338d5d50a1da222e536dcf1392b372a708210f97034022966a4665796026694a",
		"drop function model_history_v4_block",
	],
	[
		"c4e5ef4492f50f8734a98d45a5a1cfa0e2b0c2808fa7814e6477daa921f3a0eb",
		"drop trigger model_history_v4_tool_phase",
	],
	[
		"271379a1e65b1bf9f7473549d173356dcd8be5259608ae00ad71b9c8f09e42a8",
		"drop function model_history_v4_tool_phase",
	],
	[
		"86087196c6004a6e0e0ab7acaad16034de45255e7467f1be2e02362289413d1c",
		"drop trigger model_history_v4_sync_message",
	],
	[
		"8b4ede7346fcbf52d31de2d374b6a9dbe02424a3095240b87176159b2eabf8bb",
		"drop function model_history_v4_sync_message",
	],
	[
		"56848f50a51ebea87856860f0de5e302fd0b08dcae8365b8fec04ab45463f140",
		"drop trigger model_history_v4_sync_tool",
	],
	[
		"6dfaf116357f5324e08f34964d7182f1e6731a3303e3d5843aa5a05eeea4a30a",
		"drop function model_history_v4_sync_tool",
	],
	[
		"3ef003d0dfc5f889d34708433e1dd184f9dd32053b7db7475163600354490966",
		"drop trigger model_history_v4_sender",
	],
	[
		"2ed89231d900a502d8de6a266ff284d925d1b5e7d4a78445446dda9c58416a54",
		"drop function model_history_v4_sender",
	],
	[
		"144e149c94bdefbf56c276c5c7f01fa9df8d3ffa41cb01fd25451e10dfd306ce",
		"drop trigger model_history_v4_narrator",
	],
	[
		"732a9276f4c7802939b2e410d25a49a91ae60b70078c0221696d9accdc7c81c1",
		"drop function model_history_v4_narrator",
	],
	[
		"1ce7a2dbe113647c429e1604198cfd5af8b6253247cd53a2722541f8a1f27a20",
		"function model_history_v5_message",
	],
	[
		"85ea9c2011f6a3f21a98d1459cdf0cbcfac84dc838f685f031fd840a610e1c58",
		"trigger model_history_v5_message",
	],
	[
		"b79c0e7bb2fdd3825d8b2e678f25f76a013d2a649dcd30d171e4f6c880069c38",
		"function model_history_v5_tool",
	],
	[
		"576286419f5226550e9a4f06043957f1e9ff3c2b8dc9513b9e3bb3d66a1e1ebd",
		"trigger model_history_v5_tool",
	],
	[
		"ba09c14f27a073f853c386c174b305a22c08db74ad97e6045bd37c87224fafa0",
		"function model_history_v5_ref",
	],
	[
		"4ca4f87babc650abf5f3aba6a1d8a907ea1adc4d89042b8231a6cf2d0aedb43f",
		"trigger model_history_v5_ref",
	],
	[
		"23cde06c2dc2c700d394675b6541feb14b540ae82a93f11167b63cb6bff65baf",
		"function model_history_v5_block",
	],
	[
		"b5d52827bcd237dc088622338d45d3b85d147685653a87325e5d5e37413d7ce6",
		"trigger model_history_v5_block",
	],
	[
		"490a59cbdb6a4f1db67ccc558171c5ef083caa527cbe49666fd3bfd4bc22e38b",
		"function model_history_v5_tool_phase",
	],
	[
		"98b68588ac3d52c05593d15fab05192cba335c33d96e8baaa5d63587d1a263ac",
		"trigger model_history_v5_tool_phase",
	],
	[
		"e0062fd957c20b6a8f2d9a69b71b279614ceb05abacfe543f29103cc07070ed6",
		"function model_history_v5_sync_message",
	],
	[
		"f038088bb6852e9d89319d1f6211ed171c0f2d3f473489231922c4f9544c12f6",
		"trigger model_history_v5_sync_message",
	],
	[
		"b190a728a452adb4e656ef38b3baa5aa0f010e98db68e676e6d65991cff5fc32",
		"function model_history_v5_sync_tool",
	],
	[
		"4207e4fb1203dac93082b8f5b7a4865ea69ab8af3dbd8890b86d10eabdd0207c",
		"trigger model_history_v5_sync_tool",
	],
	[
		"464f3f4d5374223cf86d3cd2e11feaeb3c6cc5bc9a7b59b713aed7c5063ec4a5",
		"function model_history_v5_sender",
	],
	[
		"98f5692350cdb662bc4ed8aecb1c9e934a2b8ff4768e6b7d42187870fd40c2fa",
		"trigger model_history_v5_sender",
	],
	[
		"4d41c473e23b00e6e6c1ed6925e81a99208bc76a208405571883e682cea91cc8",
		"function model_history_v5_narrator",
	],
	[
		"d9ab25b49ae3c929807b135a94e641d1ae9756eb8fa3cca006befd04beef011e",
		"trigger model_history_v5_narrator",
	],
	[
		"53c7070e702620ff6c87c853332884b5683d3ececde7acbd231c50faf1a27438",
		"function model_history_v5_summary",
	],
	[
		"1e8497285b14c5efaae71b8a284aece302a86b05059c422a3055ff7c79ad80c3",
		"trigger model_history_v5_summary",
	],
	[
		"77d5ee268455651b0cadf2bec0bd0d1ff532ca524e54b9a5f0909efd75e3d064",
		"seed model_history_revision_contracts",
	],
	[
		"737b6afbec34e7e5fd7d3d04b35a4449e0fefe52cef5d8721f60956634241230",
		"seed narrator_context_blobs",
	],
	// 0096_narrator-runtime.sql — model-history contract v6, a versioned reinstall: drops v1–v4
	// (identical to 0095's, admitted above) and v5, then installs v6. Bodies are v5's except that
	// every revision bump upserts the narrow narrator_runtime row (INSERT … SELECT … FROM narrators
	// … ON CONFLICT DO UPDATE) instead of updating narrators, and the narrator trigger no longer
	// sets NEW.model_history_revision. Triggers only; no relation or column.
	[
		"ed863143f60b4078615b6e6ca5de4529b68604b08c9a0a08055a647e42e00c2a",
		"drop trigger model_history_v5_message",
	],
	[
		"dda40e1d3fe6bd3997b6b7258bf65d6dea19d9e1d9ebb113f2250bea0263f2fd",
		"drop function model_history_v5_message",
	],
	[
		"aa6022bd12968058039e015ab3bfb7d0470ddbe71b62417e1ee6cfac1e4359df",
		"drop trigger model_history_v5_tool",
	],
	[
		"ad8a6247e85c998db0570b0020d2657b1eb409c2c5afc049385a9e2090448b28",
		"drop function model_history_v5_tool",
	],
	[
		"d8008166a047bf0603eee6245efd6aed7b1cdadd0fde324a57e8d1f3bfb50f01",
		"drop trigger model_history_v5_ref",
	],
	[
		"4d600b71b600cbf4929d29a37ad49d489c4a93df2df1ff0eafd90128256a2fbe",
		"drop function model_history_v5_ref",
	],
	[
		"eefb1cf64d5e3c388228620e572bc0ca4ca83b6bdf511a5ee574a51add8afa52",
		"drop trigger model_history_v5_block",
	],
	[
		"99390ef8cfb680ecb853ba3855190e5c325aaed711ce663819b2aa5f8a0d4c7a",
		"drop function model_history_v5_block",
	],
	[
		"e7e8a3b0325acb3fded13cc9ee398a7a8cddb7ca932a58899002b72be2f1cec1",
		"drop trigger model_history_v5_tool_phase",
	],
	[
		"2176cc54af044b5c9c82d6e3cd04fe9f2069005695eae338b9c48b4f2ee0e6f9",
		"drop function model_history_v5_tool_phase",
	],
	[
		"5f1842f1c7e320ce6df8c069165b406212b91d36de3ffc13043fe2d35412ad4d",
		"drop trigger model_history_v5_sync_message",
	],
	[
		"ceb36630fb984c919052d0c54cee5ef7d20409fb3671d0c143760900a315474d",
		"drop function model_history_v5_sync_message",
	],
	[
		"35d1c7cd41d7f4cd1367aed0dd80cca5f3245534009f97beff8dfd314fe52167",
		"drop trigger model_history_v5_sync_tool",
	],
	[
		"0f7452c1732050cea56fd060f53b505eda0d6743dfe6a4288f388fd3fb55bc90",
		"drop function model_history_v5_sync_tool",
	],
	[
		"e224ee092e1f60ee9b49581f23823f8436b014f842226653bee8cbac08be9dc1",
		"drop trigger model_history_v5_sender",
	],
	[
		"c1fd9537a6e3d21be4d6a74c6e1930894db0dae332c5e621bb00d419e77eea00",
		"drop function model_history_v5_sender",
	],
	[
		"7e240b76a311076b4308bf378ee7fcf51f0e1188c507a224108c3a2fdb1a373e",
		"drop trigger model_history_v5_narrator",
	],
	[
		"485f445136c75245aec452ce18b43b89ae55a6344d05a03f2ab202096a3f11bf",
		"drop function model_history_v5_narrator",
	],
	[
		"088074ca9659ae17553f8d801e4ce65f2c80cc635d2fe705a020c521f19e191e",
		"drop trigger model_history_v5_summary",
	],
	[
		"0b74c5d764e411e1d916e508e94002d5b995f6fd6e45597abecf841122f718ce",
		"drop function model_history_v5_summary",
	],
	[
		"547f8d406fb7551abbd379276e6f447a8d96d758efc13ffe2cf4f5c2815f365a",
		"function model_history_v6_message",
	],
	[
		"ebe6bd21b5a99aa3e73ea4abaff7a7de37c7ebe59c486e056aa6a60279ace9c6",
		"trigger model_history_v6_message",
	],
	[
		"0bb2216087ad8595eaedbeabcf91afb7b26b104908ab8443e707fbb5fb596335",
		"function model_history_v6_tool",
	],
	[
		"163d4e5f1c69c56b2958c8b68b04f75a2ad0881989b38b9efd4f42f35ab14a6b",
		"trigger model_history_v6_tool",
	],
	[
		"17ef5bb6398a110490019720fca223cb984f59b645ffc120fa2952478cefe70b",
		"function model_history_v6_ref",
	],
	[
		"13e9078446e280a8356291691b7d03d8ed69fdbe4ab6aee00c4cb08ea631b699",
		"trigger model_history_v6_ref",
	],
	[
		"6f9a96d33651032e9865fe5f38ff33dd88b4051702925d742513efe1759e313e",
		"function model_history_v6_block",
	],
	[
		"b74be841e95f9e65774f6018aa3c8855ab6a7ebf2075b19018ae14a471ab371e",
		"trigger model_history_v6_block",
	],
	[
		"aa5d9f89f1892736991e185c27f97cda69cb7912be070a71f9443e53c404353a",
		"function model_history_v6_tool_phase",
	],
	[
		"9f16164e368bf83c4e56b066576d704ad6c99e5406d3f0568361057a54b4bbc1",
		"trigger model_history_v6_tool_phase",
	],
	[
		"6639a8dca7e6e5d1a52b489603ac3a8a6093f5d816eb2efbf20d5f95507d8a11",
		"function model_history_v6_sync_message",
	],
	[
		"05006d5c5cdec77609cd4fa271ec65b1d64232100d12b5b0bd773c5be031dab9",
		"trigger model_history_v6_sync_message",
	],
	[
		"53e7f40a0629d5fe6311e01708918a5001640e0bb5d368db287d2b6ac117343f",
		"function model_history_v6_sync_tool",
	],
	[
		"ad2a4ffaeebdba903014cfe3ee71d6f43f21c4f4e98f670a649d8e207e3cd2e5",
		"trigger model_history_v6_sync_tool",
	],
	[
		"1e1366c6763dc73dcf84e00c56cc2fb36c052589a7464ed91d279940bf02bccb",
		"function model_history_v6_sender",
	],
	[
		"37bdfc35b12566bb28b9d6d667b8f86bd53eb41d49e131686f60ea11c6c6e495",
		"trigger model_history_v6_sender",
	],
	[
		"eb77fd1bc5fb717564c1f0470eb4d7b3ae6131feeac0bd6037cdd57579b09d1d",
		"function model_history_v6_narrator",
	],
	[
		"f359a481b06b0926dc0b8e56d12bfa7f7813fca5c96c18a488c63de2f47c74fe",
		"trigger model_history_v6_narrator",
	],
	[
		"3469b4a669baa4d7c76930bf2dffa577ef00e3421f49eaa60a37a24a258ee52c",
		"function model_history_v6_summary",
	],
	[
		"6a72e48f1a4f5676bdab4556c461751cc66b90fc9c1523ea6fca43ba0df50073",
		"trigger model_history_v6_summary",
	],
	[
		"541e10eca6c1051ce210aa8355573f49bafc51cba66378e714751c3b7a75739f",
		"seed model_history_revision_contracts",
	],
	// 0098_narrator-counter-columns.sql — before the narrators counter columns are dropped, copy
	// them into narrator_runtime (INSERT … SELECT … FROM narrators … ON CONFLICT DO UPDATE, only
	// filling NULL side values). Data only; the DROP COLUMNs after it are replayed as usual.
	["15b1629977d5fe59f0059606e74ce8288aa641b3ecd313ee4a7e72fc47701a64", "seed narrator_runtime"],
	// 0099_narrator-model-history-revision.sql — model-history contract v7. Before
	// narrators.model_history_revision is dropped, copy every nonzero legacy value into a missing
	// narrator_runtime row (INSERT … SELECT … FROM narrators … ON CONFLICT DO NOTHING; data only,
	// the DROP COLUMN after it is replayed as usual). Then a versioned reinstall: drops v1–v5
	// (admitted above) and v6, then installs v7, whose bodies are v6's except that a bump seeds a
	// missing runtime row with 1 instead of the legacy column. Triggers only; no relation or column.
	["911cbc3d50f42cb2fa00f7f71f755daa9ef769f6ac39f8278ccb1286d6fc9fc1", "seed narrator_runtime"],
	[
		"71740b76a24b45d9d95c04a3203c9300b2d5c33285fae4b8c494b240407dfcbf",
		"drop trigger model_history_v6_message",
	],
	[
		"614feaae4f039c21ce04aae0d18cd8791589485b534db50fd4ede468fd21ea17",
		"drop function model_history_v6_message",
	],
	[
		"e86a0246262ff443920612b9f7486a7a43229fc2553f5f94e1e8653368accc04",
		"drop trigger model_history_v6_tool",
	],
	[
		"077c6577eda3703edbd9d11aeebcc7e99f128e214784aba44886a5c1a8660fc1",
		"drop function model_history_v6_tool",
	],
	[
		"3198033b2314e344894d406e6fb89ddcc878dd4ee51013ed9170f796ec3ee3cc",
		"drop trigger model_history_v6_ref",
	],
	[
		"2c0fafcfe905eaaaaefd389aee3783e06d35c269354a78e8cfcf5fefd1d59dd7",
		"drop function model_history_v6_ref",
	],
	[
		"f8b54c3f52d110007fba0dd6abea0c45a131ad9b1c5710036683a091c5e6704a",
		"drop trigger model_history_v6_block",
	],
	[
		"5bcc1c7be2b61151160a13305eeae4cb16a4f907965783594d03210d63f4dd49",
		"drop function model_history_v6_block",
	],
	[
		"dfcce50c84f57d183d3536346ca19f3b2914473cf8ecc27ee8d3410a171e62e0",
		"drop trigger model_history_v6_tool_phase",
	],
	[
		"7b5a26407fe7d4b84b4adc984ca01ddc4075240cf043daeb180f4292610c9a79",
		"drop function model_history_v6_tool_phase",
	],
	[
		"e372bc71a18c2150a621d702c00f475304df5bfed34afee53bf88b8c2e33a8da",
		"drop trigger model_history_v6_sync_message",
	],
	[
		"5a9be026bd1e6e13efa7bd331a698128a65f589d6a9f4a95248de427c1f8cd93",
		"drop function model_history_v6_sync_message",
	],
	[
		"ff45dbcf4cc6cce39dec7623d8f1e73d8dc4a18ab82fe34326192ae8521df98e",
		"drop trigger model_history_v6_sync_tool",
	],
	[
		"5f4203d0c96c4e63665e01173df572bd643297843c452408138d906a3d500f5e",
		"drop function model_history_v6_sync_tool",
	],
	[
		"bc28dd0edcf0a95e7805ba91a6e3eb21f397fa97b612fccaf90f7dc42accbb90",
		"drop trigger model_history_v6_sender",
	],
	[
		"5edcebd5f8544877714a1aeea7403c5429e33552a0fe8dcea21feeb8de9184ba",
		"drop function model_history_v6_sender",
	],
	[
		"971505046515268e5f224907847c0110b3c573a9d4c0f90f82d7ccc5c7adda75",
		"drop trigger model_history_v6_narrator",
	],
	[
		"fb7848e345e88678fc88ccfa51830e9f95a52e1f1eee42e5c001fe4556b97b12",
		"drop function model_history_v6_narrator",
	],
	[
		"19d47d0a51f1f0f00824e8cc25057fafb1335d0f3338889bfd74a92161211134",
		"drop trigger model_history_v6_summary",
	],
	[
		"54a3a82a2e300c1a4be63fcc20eb8251c8846336d888fdc03111c6d265daa3cb",
		"drop function model_history_v6_summary",
	],
	[
		"1d023dcb02a17dfaf48023e7a9ead13e85a6678688350660229d27064a180be7",
		"function model_history_v7_message",
	],
	[
		"c355820fa3f3283e34c9c525df24eaa6092fb71bc5e3476c1c3a49d6011f6a91",
		"trigger model_history_v7_message",
	],
	[
		"00097df6bdbda92b22838e1457f070ed549e674203ab9eb1228980185f33c8ac",
		"function model_history_v7_tool",
	],
	[
		"13cd49acf3506d938c188176819f7b0645b9098bdf395ce4d45ec82e9e85f1e9",
		"trigger model_history_v7_tool",
	],
	[
		"ff73e8f91adcf26ef755bad9de19821a43f2a1e8ce83db7712587f7e66302175",
		"function model_history_v7_ref",
	],
	[
		"cf282f25dc3cd58f496d3553293f801705269188e892391e0760ba3054b77595",
		"trigger model_history_v7_ref",
	],
	[
		"547a8d6386f3437eb3935731742db7e1f8653353dba0a9ff501d2e8772e815a9",
		"function model_history_v7_block",
	],
	[
		"1f115eb55319e170c8d162b4869ba79211e308532ad8f1f5eaa6f309f0897102",
		"trigger model_history_v7_block",
	],
	[
		"b2ac3742ceb90643d6541d6592fd36d0a612c5bcd41a3623a0ca53c26660c5b3",
		"function model_history_v7_tool_phase",
	],
	[
		"81ef3718af0938a054ce548ae7914784911bd333739b1067044c8c16c309f1ef",
		"trigger model_history_v7_tool_phase",
	],
	[
		"97f65e5a91eccecc635da49380b29a91fe20db49bdc1760539aaf821b9dd2167",
		"function model_history_v7_sync_message",
	],
	[
		"1cd52cb7d0043afa02b87f338a5720e2e7ae4c158bb0b10ef16cf5dfdb26838c",
		"trigger model_history_v7_sync_message",
	],
	[
		"ffaa54a7397f44bca41cfd849e3b8d66cfd38366993450c7902a3e23ea86115f",
		"function model_history_v7_sync_tool",
	],
	[
		"19d188fa83ff748bd18a0eba1de2c2c9d9d1ba9b3622b8f1084b081c82899774",
		"trigger model_history_v7_sync_tool",
	],
	[
		"a62fd87157992f0598e224cac69f2c0e947675c1e977d80b5cb253ca1baa2f9b",
		"function model_history_v7_sender",
	],
	[
		"09fd964055aaf1ee1166a4fa9ea9c1454c2ddbd5b3e652355e0df1cf1ee2e7bf",
		"trigger model_history_v7_sender",
	],
	[
		"5349d951c3682d4180fc38e3fb0fe75877a614149328cd4f514f94159f95468d",
		"function model_history_v7_narrator",
	],
	[
		"1285ba153c0516fcee4ec7e9278c0cc3e08f60102fe9294645a420e2ac8b913f",
		"trigger model_history_v7_narrator",
	],
	[
		"bb82b06d7a5126235eeb7055eac028677eaf73a0f9f0d4406a3a65359dbcddec",
		"function model_history_v7_summary",
	],
	[
		"3ad9714af1eba0fa5ba6901bb14f559ab11b04ab29a19c098e279cebc22dc15c",
		"trigger model_history_v7_summary",
	],
	[
		"44e07014052012535a150711c3dc35f19e3e78d3940a471be5d8b9155578d4db",
		"seed model_history_revision_contracts",
	],
	[
		"b0b0357b62fec124f4035248580de4acf4579938b9851f113b20528faf967666",
		"drop trigger model_history_v7_message",
	],
	[
		"7a1d0a1b0777ac5bbc1a0cd780f6c8139f3b3281188c81b160c85df554b941d7",
		"drop function model_history_v7_message",
	],
	[
		"c187a44c00616fc079813b38e6bf78bd1b56df315b967f4b0316a1edf260d280",
		"drop trigger model_history_v7_tool",
	],
	[
		"4516b61c71dbfd046a3430cc31f1ebb4eb205f74fe4f41c2e3ef8108154fa42d",
		"drop function model_history_v7_tool",
	],
	[
		"9b42f00301482dc24956bf6949dced8d0d2b411723ad197fe5ecab1bbaa47ea6",
		"drop trigger model_history_v7_ref",
	],
	[
		"65c6fa1bb30d84e42c121484fbc591cb72bbcb8b4bd4076b15de6f9702339945",
		"drop function model_history_v7_ref",
	],
	[
		"8f41408a0058cf7dbf1fe9ff7aad61dea0ee74f35b1167ce375d21118291fb94",
		"drop trigger model_history_v7_block",
	],
	[
		"c373f232796922ab2294c5fab822929127845a29c3314e3f4cae3ee68182401a",
		"drop function model_history_v7_block",
	],
	[
		"5ae2c58b9a362f2b14310a6b03c75cacc187ca115c896fd2c3b48cba7c9322cc",
		"drop trigger model_history_v7_tool_phase",
	],
	[
		"748f90a10f5d9c1f52f7ca71d5495b0d8445ae8f50ffb0d97ebdbc16a5316da1",
		"drop function model_history_v7_tool_phase",
	],
	[
		"494c196a3e028c9095d4c9b46301b5ecd359d20f5cde10715ff3a105c82b6b91",
		"drop trigger model_history_v7_sync_message",
	],
	[
		"77c2f08618156726b04000b31e8e3ddb5f309f8461983d11983ef5eb68f14710",
		"drop function model_history_v7_sync_message",
	],
	[
		"57a9473439dfa8df1356c177a8ad576511e312b51db5f93d061f6c8572a9d880",
		"drop trigger model_history_v7_sync_tool",
	],
	[
		"6f1c561df3495073ed0327509a9e5831cdc19aa14992338e781bcfcde31de898",
		"drop function model_history_v7_sync_tool",
	],
	[
		"04b65944b8022a6e6f569d85da98fbbe7bfab707b1524fefa212edea36746355",
		"drop trigger model_history_v7_sender",
	],
	[
		"a9a45567121a15a9e8940190c32e921c723f4c348258e3eede8154472c3c7aca",
		"drop function model_history_v7_sender",
	],
	[
		"d9ee7afb5731e22a2501af3ccd7e851150293b4b34c693900fd121c6851ee9d6",
		"drop trigger model_history_v7_narrator",
	],
	[
		"7e71c38868e15be26d72558edd125b4afc44bf3e94ec94e48c8dfe59b7621813",
		"drop function model_history_v7_narrator",
	],
	[
		"768a0d043eac0c5ce195c434bf7b3ac65678ae0c1c828f7bd3af108abb74e544",
		"drop trigger model_history_v7_summary",
	],
	[
		"b6426f484ab99ce57c75613573f45409cfaea94f2914bfd4a14da30e77aae8aa",
		"drop function model_history_v7_summary",
	],
	[
		"2255eeb325936fe068b1e0feea10e298f37095e7b10e62e7e16031d439acd955",
		"function model_history_v8_message",
	],
	[
		"c6b74a6be8c37325aee30ca110e0c575a7422f201f855e2beebd3cc3ceb6a5a1",
		"trigger model_history_v8_message",
	],
	[
		"ed1791561273db412b51f55b730920182f64ddbed8af5eabf95bb8d8fd2f882b",
		"function model_history_v8_tool",
	],
	[
		"0a43c59eec805cbd04107563d309082a0bd1e963f8d4393d15e40c42e8b72aed",
		"trigger model_history_v8_tool",
	],
	[
		"ec5eabff8a816483cae81e29859fe34a02cfe820bbdb6b668dc8c880b4ef970b",
		"function model_history_v8_ref",
	],
	[
		"779bc013805b2760035adb7fc601ede7b8898e24b1965dee1e09290b63d90426",
		"trigger model_history_v8_ref",
	],
	[
		"74bf85463dda754c4bf4e63a17f6c96ec56b5b845e37d0a9e46ebca0aac75491",
		"function model_history_v8_block",
	],
	[
		"d8b23072cf13f99c96a5af6e4fbc1ba2d9c5fc23f860bde11e0839f128ee9b95",
		"trigger model_history_v8_block",
	],
	[
		"18e195c996c35643b2c2c469fe95c20a5df6bf90402eaad1561a2d9de0ca85d0",
		"function model_history_v8_tool_phase",
	],
	[
		"74555091c62ece2a41ef38aa69bb16eaaa3ecb739698575302d10a045549baba",
		"trigger model_history_v8_tool_phase",
	],
	[
		"e52494ccd42c2028007a719f4a6b18b40412c90c8c92bc58b808f005979b9b01",
		"function model_history_v8_sync_message",
	],
	[
		"e580e9419a1872555f668abc136c7aca368aaee55f30a92edf2acf5c220e2d81",
		"trigger model_history_v8_sync_message",
	],
	[
		"c7bc2fe3213b6fdf0dc68d2fa6c57f59fa6a2f7a20d7bcef6a0a3dd867a2c183",
		"function model_history_v8_sync_tool",
	],
	[
		"b9126b9c041c22b8c02844d9dbdc2cb4a50c630f89c27d69e9bb85e767b76113",
		"trigger model_history_v8_sync_tool",
	],
	[
		"1b0d2fadac587cea71abc4f1ba80093f9417f161fe5ee9359af50190cd4e7134",
		"function model_history_v8_sender",
	],
	[
		"21d203b270c8b1e7cc7323b485d0468bf6186ddf709b30c39268d6564156e490",
		"trigger model_history_v8_sender",
	],
	[
		"8a2af964931f97ac48f678fe28f52891eb599df2d2d6fc54a0ed7fa333c022d1",
		"function model_history_v8_narrator",
	],
	[
		"fcccf98dc08ade425e4cfdd38aa0eea18d447ee87ed345c08cb524f1f7ea5d5e",
		"trigger model_history_v8_narrator",
	],
	[
		"ca1ed0f3ea56920a43dcf65fdbdde4175b6a60cb8e1bda91ea567392712847ca",
		"function model_history_v8_summary",
	],
	[
		"050fe7ad97ce9be6a06400e6c563133e1087b8ce229dff5482317056b1f11eda",
		"trigger model_history_v8_summary",
	],
	[
		"d3eea47d291b25c83c1e28715c7104b850c8c78d047d1b30ab2f4faec33d79d8",
		"function model_history_v8_tool_output",
	],
	[
		"eef7f5038eec4e75eeade1bd04b3307de2d32fd2dbb7736ae82dae49a24ef302",
		"trigger model_history_v8_tool_output",
	],
	[
		"fbbee1dc5cbd3f6bcc93a18f260fe8579dd7999d219d0d9175fa521a11f7d79d",
		"seed model_history_revision_contracts",
	],
	// 0102_drop-legacy-tool-output.sql — model-history contract v9. Before
	// narrator_tool_calls.output_json is dropped, drop the v8 triggers and functions (PostgreSQL
	// ties their UPDATE OF output_json to the column), copy every result still on the ledger into
	// a missing narrator_tool_outputs row (INSERT … SELECT … ON CONFLICT DO NOTHING) and flag the
	// legacy cleared-output markers (UPDATE narrator_tool_calls SET output_cleared; data only, the
	// DROP COLUMN after them is replayed as usual). Then a versioned reinstall: drops v1–v8 and
	// installs v9, whose bodies are v8's except that the ledger triggers no longer read the
	// dropped column. Triggers only; no relation or column.
	[
		"e076f304f3c8fb5a194a65672fb2a34f0a23d56bb9568891452989ae68305bfa",
		"drop trigger model_history_v8_message",
	],
	[
		"7cf38de778a6ee5415e572e427fbd81c7e63d43b4185e88e1ea376a0191c5185",
		"drop function model_history_v8_message",
	],
	[
		"e26f43e6839f0410c38195b821c29542125c67c2575ef082be671b72879aae5f",
		"drop trigger model_history_v8_tool",
	],
	[
		"7c148d7c62bb03c69c7082d75b8a486a4e52a14cb0bbfa0a842968a5b8ddcd78",
		"drop function model_history_v8_tool",
	],
	[
		"36c3958280b81760a9ac7cae1f0cd9c5c6ad7020e02700ea7ef37bf59f233136",
		"drop trigger model_history_v8_ref",
	],
	[
		"f9d98c2fa8b4b4e31f8baa5ed2b843c0160f7888f9c113f4b3836f90cef55df2",
		"drop function model_history_v8_ref",
	],
	[
		"5fe337a66f7ce6158ea4267188f6360926a80a039f4d578a45de818db21eca27",
		"drop trigger model_history_v8_block",
	],
	[
		"80be328037c6d0b33df83490359b8c6f49836f642e7f30d3fb7188a3efa677c8",
		"drop function model_history_v8_block",
	],
	[
		"5b5f1ddccd0826e31317813d5b901f2b28e413d20a42dbdf540e1c87db7bb2e4",
		"drop trigger model_history_v8_tool_phase",
	],
	[
		"a6576a4437067df229441c869bb81d30d20efd8c6bde57773cdf9376c633c92d",
		"drop function model_history_v8_tool_phase",
	],
	[
		"603963d1469fbf272b2e96005256cc2560e30245eb8e46fba3c41a756864cc97",
		"drop trigger model_history_v8_sync_message",
	],
	[
		"207712b1771065de9e21a19a30b26f892953987f73a21a36ba204634c6bb4fcb",
		"drop function model_history_v8_sync_message",
	],
	[
		"260ca50b55da350ad0fd2e1b2ac1fb871a8ad3210cd3eb2d84abf94f87495f43",
		"drop trigger model_history_v8_sync_tool",
	],
	[
		"8dbf6a7cb52cd462fe0b1027162382f7e55caa6138c914cbc74fb4ac60dd7d6f",
		"drop function model_history_v8_sync_tool",
	],
	[
		"988a798ae044042e0a548452fd1b81d8e7840d7121f679b7659d9d858b57bcab",
		"drop trigger model_history_v8_sender",
	],
	[
		"27cdb54cf1dbe2ab07b4a8ccb39b50599c24e44007e04452bf74d77c59ae65f9",
		"drop function model_history_v8_sender",
	],
	[
		"4e18ea63e8664227f314d1842c1e97c8d9e72f59543cf574caa8f84a5996359d",
		"drop trigger model_history_v8_narrator",
	],
	[
		"77254c6cf7bec72a201c29064862fa91b9af83d72147940e77ea51227bdbda52",
		"drop function model_history_v8_narrator",
	],
	[
		"746f225da493ce7dcf95869f7eba80f2b2556a0c77790a1961ef95d5daa8c7b2",
		"drop trigger model_history_v8_summary",
	],
	[
		"f4a2846f570eceb8d5fc84fbe31ec431c271d1674280deb98bbea039155991e0",
		"drop function model_history_v8_summary",
	],
	[
		"8b904fb09b404dfce0d94f52534b06b124613574d9ea742d839a5a628264f334",
		"drop trigger model_history_v8_tool_output",
	],
	[
		"1afd994e59399021cd00872fcd558a665f2eee188f52a82b57cebfc097dbba98",
		"drop function model_history_v8_tool_output",
	],
	[
		"5743fdd703e93513723057e1763a4ae2715d225e6c91e715da0ffd2f8e483316",
		"seed narrator_tool_outputs",
	],
	[
		"02cb46beee97740d03b3579f179b945bebb694589bf92941ded8bd11fecd1604",
		"update narrator_tool_calls",
	],
	[
		"af4ff34825923ad9074de0d9347c801fde132bdd0e60ff0887e54214c9743890",
		"function model_history_v9_message",
	],
	[
		"feed9ac4b9ed141e170f60ef10cdb8a4cba6ee91088d3604be0e98ecb25be28d",
		"trigger model_history_v9_message",
	],
	[
		"eb9722b5b5c88e8626385f779ea8c2984fa88be494d2fd2d0b6fbec9be07eb3d",
		"function model_history_v9_tool",
	],
	[
		"6a7c2e7b6de7c3c2fa63543d6862d690490dd9295e94c374e50443cf2caf8707",
		"trigger model_history_v9_tool",
	],
	[
		"8587fdb41cb8261d78ea0449fdf8f1fa179c15167d5a6604dc92e6158f720c8b",
		"function model_history_v9_ref",
	],
	[
		"b841a2dfd730cfed520021164587e5e57b00f4c98bd4a415a449f8878d800775",
		"trigger model_history_v9_ref",
	],
	[
		"d1f710be98a70d2dabf72eae5e6a8451db60c68544f19c08d34874c702a3e8d2",
		"function model_history_v9_block",
	],
	[
		"8d2c0116370045fcffd892eaf67854d2e7729ccd1b926f5e82951aa0e10a3a53",
		"trigger model_history_v9_block",
	],
	[
		"549a2c6e1ff46bf2a3aee9c1a41704c66413121cd9179d4162a5341640214555",
		"function model_history_v9_tool_phase",
	],
	[
		"fea73ec8b99e119739fd1b091f8cafc4137fc1605690afd85631e7eed8572bb8",
		"trigger model_history_v9_tool_phase",
	],
	[
		"9800e694b0fc5ec651f7995e55cc173a4c16512e6b32e62c819abed7a10e6eb8",
		"function model_history_v9_sync_message",
	],
	[
		"c978ebdb3e47f0f97624d1a3421282d0422b5232a107ecd5cb23c620cf33ec55",
		"trigger model_history_v9_sync_message",
	],
	[
		"ddd5591977a964a426a8c36d0ae92b6ad55a716846dd34ea272592e4d5c65506",
		"function model_history_v9_sync_tool",
	],
	[
		"a67843d3c140cfa092283ee690271640c16b3033411a0b6a455a080cbab4279b",
		"trigger model_history_v9_sync_tool",
	],
	[
		"83c03ea66bac5fbe4f30e767aeed3a739664f149ef8f7002a865553121bdd5c3",
		"function model_history_v9_sender",
	],
	[
		"87948775d7d561d7a776b7bac46b689aecdee9aad480a811ea4e9ec9859a92a5",
		"trigger model_history_v9_sender",
	],
	[
		"4fd6f3565d1ed7f7cb789bcf9c7176b07c7c4e31e6a40715ac6f7eef0f295f0b",
		"function model_history_v9_narrator",
	],
	[
		"fc36b7e1176dd5aae21ffc94328a23af756893a7daf0e48c126b521962517024",
		"trigger model_history_v9_narrator",
	],
	[
		"cb032fa695481d9aa02908ea7192e774e643355044d6110e85aa0feb3b6a5717",
		"function model_history_v9_summary",
	],
	[
		"8306b05960dad4d2bbb09e6faa1c2200dafe9d9a6bba61f18fff7452525a5715",
		"trigger model_history_v9_summary",
	],
	[
		"532279d391076f74de467f16686c2ddd9f066fcbcc74ece090b20d5e6da0c183",
		"function model_history_v9_tool_output",
	],
	[
		"d787edb791fa30d13758781e8f93c8dfefe3c589dc91fd82fbc7d74ba82f560e",
		"trigger model_history_v9_tool_output",
	],
	[
		"85e52a7d794da01019e25172842330d755b07ae1b7490c3147cb282b5c4e6382",
		"seed model_history_revision_contracts",
	],
	// 0107_artifact_owner_kit.sql only clears orphaned owners before adding the FK.
	// Pin this NOT EXISTS subquery rather than treating `exists` as a safe function.
	["8e85c8a2bde83ac5c618d9fc9e3646d5162b10236cfaf76504cba5939c057804", "update artifacts"],
	// 0109_summary-bump-owner.sql — model-history contract v10, a versioned reinstall: drops v1–v9
	// and installs v10, whose bodies are v9's except that a summary change bumps its owner alone.
	// Triggers only; no relation or column.
	[
		"5b9da77a4a9acea1d1732da2523507ed388fa0a4a882175b22350cad728ff27f",
		"drop trigger model_history_v9_message",
	],
	[
		"2a54c75085a45282290e1c7c738ab7ae634b8105fc8f4d4b2820dab2fd420185",
		"drop function model_history_v9_message",
	],
	[
		"c6ec989f838606c1459618ff80c20290cfc856d4dceaf01a56a89d69e2d90118",
		"drop trigger model_history_v9_tool",
	],
	[
		"fc56554f7838db6fd41b59b9bd334c81df18b3b04d0b96047a74842870af2a53",
		"drop function model_history_v9_tool",
	],
	[
		"290d89791ea4922a1f043d9f025d75aad7bd80e95b41fdb9e201911e070f5609",
		"drop trigger model_history_v9_ref",
	],
	[
		"58fe17a21000872af42ace31a2317058bd90bd6ec41635fb4230b0c0c3576729",
		"drop function model_history_v9_ref",
	],
	[
		"e77bbcd0f08260358ee6e97f3f664368007ed4422df8e62cc1eade8d94089806",
		"drop trigger model_history_v9_block",
	],
	[
		"df4d7f43545826d65bafcaa7b6bb06b2476a649799e4b4ba03fa7b8a30eb099b",
		"drop function model_history_v9_block",
	],
	[
		"ab8b7fb883e8d2e66148b47e2681905a19155b9f3bb8e09fd7a46e61df6e2e87",
		"drop trigger model_history_v9_tool_phase",
	],
	[
		"519ed682ca0de09532288e9c1c240a9798166e352830335298fc54d94bbea00e",
		"drop function model_history_v9_tool_phase",
	],
	[
		"9296f7395194d22995cf2aa27c86427fca21f751331fe6dff978b92da3fcd69d",
		"drop trigger model_history_v9_sync_message",
	],
	[
		"19f6e43753dde8b61972e37656d97e266ad62467b09e0946084bac7f78006194",
		"drop function model_history_v9_sync_message",
	],
	[
		"36870eea3fac074e93fd3bf29234feca0a312528f60febd79ad4d8a7dc27a114",
		"drop trigger model_history_v9_sync_tool",
	],
	[
		"d862f608206fde34963abed7ffe4f4bd477743526d78b1996505865a30582e7d",
		"drop function model_history_v9_sync_tool",
	],
	[
		"6427db464abc15f8f1e589b17ad851af66f005c06458cbbc87355756fb4a95cb",
		"drop trigger model_history_v9_sender",
	],
	[
		"7687dd4733e364a69a0edd9d4707569ac51a7efad22468c0aae92ac059aae11e",
		"drop function model_history_v9_sender",
	],
	[
		"907ac007b97b5ee5453120bea6536979f11fb5ada1924154c99cf52c64052891",
		"drop trigger model_history_v9_narrator",
	],
	[
		"b4866e23c5b885a0af868ee20d657c49be80c5f421cf09fb7ec351bfee6b661d",
		"drop function model_history_v9_narrator",
	],
	[
		"5ddc9a8fd3c7c5a8a0d65aa33ce1c4ac3cd9bbd532bac9a0e070148747285795",
		"drop trigger model_history_v9_summary",
	],
	[
		"53e5bc5fdd896edf0969e9eb803a51241d91e2666e0bab6fc4d2d8f7b56f48c0",
		"drop function model_history_v9_summary",
	],
	[
		"ca9194a42766a5bf5369bb6ef93c7765b976a745e86835b33c51b50d2a48c5a1",
		"drop trigger model_history_v9_tool_output",
	],
	[
		"ae709b339ff3842b4fdf9f8ec10aded668136814ba4cd08f5c7fbee9d3213050",
		"drop function model_history_v9_tool_output",
	],
	[
		"e52bc6893713379f2d76825521fc79c5440c74aa86c12b48ab3112f1f112ca20",
		"function model_history_v10_message",
	],
	[
		"8ebd39ecc3475bb9a011eb06b170f84b6478158996d3b63f752e3c8a49b2eec0",
		"trigger model_history_v10_message",
	],
	[
		"e07dd6208350f69d72d4f5b97be103e370ee70e4aa919baabacd91f08d3ed2f1",
		"function model_history_v10_tool",
	],
	[
		"d335df6621072e6b25b978719fe906b3996684040f4a18950e4a1a3c0bab6b45",
		"trigger model_history_v10_tool",
	],
	[
		"4998932eafe2715790d022d9059456ceab159604bca6bd829b5892c14b37a2ec",
		"function model_history_v10_ref",
	],
	[
		"e8afb67242f1c202c86527297e3988626642bdf66626c02a9ac12e64a11f5f7c",
		"trigger model_history_v10_ref",
	],
	[
		"938f7e56fe0332d9d9d2793af78d1e63df854680ebb97509a98371726bbf5bb1",
		"function model_history_v10_block",
	],
	[
		"870a4c014bf191348e92f2cc404054b2ac2bb38e51881978975f9d73dba59aa8",
		"trigger model_history_v10_block",
	],
	[
		"1fece15fd9dd080f3ba52afa85151ac4952c7449e4495b5931a44691c6b27c9e",
		"function model_history_v10_tool_phase",
	],
	[
		"704b8c7f2cb4525e19394a789377834dff9a8e9c60760a8ea73b5e801aade571",
		"trigger model_history_v10_tool_phase",
	],
	[
		"259207c1d7da3cc77e130117bbd3c5b923eb228b5b36c390b0c48251f7741202",
		"function model_history_v10_sync_message",
	],
	[
		"0f310f845e64e326413122896411dea564e5bc9dbda72b150ea6d47df12e5d1a",
		"trigger model_history_v10_sync_message",
	],
	[
		"039ff0f2b693e7d1933106d068128192d643c76ce30aa865d24e4e76e7ec0775",
		"function model_history_v10_sync_tool",
	],
	[
		"fe0803c4d639d4faab4a3b20bdbbcff3c13696abfb9dc80670d9a824bad7bea1",
		"trigger model_history_v10_sync_tool",
	],
	[
		"352016a1c325e2b07c0e182c339bb8617ada8ba9a9bfca9dfc588ea9f9567d99",
		"function model_history_v10_sender",
	],
	[
		"c1d7f5ff708a0610ba0623d01bcf8d744cd4fedb3651ef00b347f3c47b382d6f",
		"trigger model_history_v10_sender",
	],
	[
		"49bd89acececde784c6c4c4d1cd23e030c8833bdb964811ffbedef7c2054a8a1",
		"function model_history_v10_narrator",
	],
	[
		"824a59c55543b060ef3b6bf0a98547fbe31099a098b06e2c303474ece02f0b69",
		"trigger model_history_v10_narrator",
	],
	[
		"70e353c578a9c60108f6d1863473f5673d3400855dc0da06f11d629d42e2f976",
		"function model_history_v10_summary",
	],
	[
		"7689ab35bcbdd5d4d2565b5e858b30923e99bec552f33dbb4c3013bc475eec71",
		"trigger model_history_v10_summary",
	],
	[
		"9b839a46575f578de687caf265c39950dddc10910086d0d1eb59cee467fea4ce",
		"function model_history_v10_tool_output",
	],
	[
		"0be41f2b31ddceea01ded8ee7109d8263780d13a8989a2a5dffa673c9c3f0176",
		"trigger model_history_v10_tool_output",
	],
	[
		"bf22762e0875ef336fef9d94c6ea2b39531eca3391c180334e218b963bbc2e73",
		"seed model_history_revision_contracts",
	],
	// 0115_title-bumps-nobody.sql — model-history contract v11, a versioned reinstall: drops v1–v10
	// and installs v11, whose bodies are v10's except that a title change bumps nobody. Triggers
	// only; no relation or column.
	[
		"d5ad6be9cbfbd4cc42102ee2962babc68cdc24c23d06e7fea61f8f6f97e940df",
		"drop trigger model_history_v10_message",
	],
	[
		"99aefb22f107e98df3a4106fc798e5fc5b24f84ce25a2bae7d4bd708013061e0",
		"drop function model_history_v10_message",
	],
	[
		"afd9a0f96e0b66096d12e91bc2a5247dbfb2d6056640079a617733ac021ec3bc",
		"drop trigger model_history_v10_tool",
	],
	[
		"5723a9a4b72b47fdb8bf2568c41f0e224c2d130e2a60d48bff82d6488e76dc1d",
		"drop function model_history_v10_tool",
	],
	[
		"584064ecc7921024a9ef04492ea12ea449f1168c59eb2b514ae5cde047835860",
		"drop trigger model_history_v10_ref",
	],
	[
		"7c0eac4e451aa3c6e321f6aca8c262e3b6f8e78b2499dab08eb4142f6478a298",
		"drop function model_history_v10_ref",
	],
	[
		"eebf18208350c777ad82685af0c74c6edb65cff104c85c6136dc786a61f3435c",
		"drop trigger model_history_v10_block",
	],
	[
		"73f98538c8e40cab2c0746c4f88f6a408e3cf17c8279c167db5e8e870992ea5f",
		"drop function model_history_v10_block",
	],
	[
		"35eeb797e97ccb23bb2551c284b995aa8696778dbec50a18286d9bb1d972d9c8",
		"drop trigger model_history_v10_tool_phase",
	],
	[
		"ba1d333ace37d5906b03b8983372a2e614b260d507308a5bed706c072fdaceb1",
		"drop function model_history_v10_tool_phase",
	],
	[
		"0efcfccf0180fc9a17d9d49e0a4477a1cc778fd09ecd894d866a184b6987054a",
		"drop trigger model_history_v10_sync_message",
	],
	[
		"77b59b3b18642327fee7b41a2c6195b0c1d21f7444a04b6db470803c478cada8",
		"drop function model_history_v10_sync_message",
	],
	[
		"4ecadb8b6c3df317cc42dfc0d6615b9e07671385af14f9d195bf39ad485d8750",
		"drop trigger model_history_v10_sync_tool",
	],
	[
		"87c7f19b650afd365ac448ca379a5c8bda55acabe915d38efacd8a5a8daac21f",
		"drop function model_history_v10_sync_tool",
	],
	[
		"f6b3169911b2237b99883d7b98d17049e732ee1da61ac47b5d1f65333b77cc80",
		"drop trigger model_history_v10_sender",
	],
	[
		"4087dfaefb4a980c70ca61f2e7789b4b57a7e69b01623b8a5857fd4386211ab7",
		"drop function model_history_v10_sender",
	],
	[
		"dd9e51ab946cb9bb9b92de067facde6e00878738603d38e07944346b584497cf",
		"drop trigger model_history_v10_narrator",
	],
	[
		"ee8e6f5acbc0ed693125d9f72b43bba8918abc34bd056ecc7f24f66a9d2c2ca0",
		"drop function model_history_v10_narrator",
	],
	[
		"e70f79ea579d440d6b8468d46b62f9d1a033078ffc74c2d824906557aafaf2f5",
		"drop trigger model_history_v10_summary",
	],
	[
		"f11db6076f42ed2c85ae14bbe699e5c20142323dd75ca3d9235237f8ce08e29c",
		"drop function model_history_v10_summary",
	],
	[
		"63254572adfbebb5087b3d411a72fdb7c2893e01c19a10c0b8405cad76a35d54",
		"drop trigger model_history_v10_tool_output",
	],
	[
		"985dc9ae8471aafb2e25128ede09f4377aec9518062fee34d62eafc76944b72c",
		"drop function model_history_v10_tool_output",
	],
	[
		"a4deb6fc654dba1e4acab9ca11d1ef989ea47da9ce8352650282004dd5ebbc49",
		"function model_history_v11_message",
	],
	[
		"ba69cfcbee7f52724d89b388a76b9ebb2933c737aacb29de52aa5d75f6d529a7",
		"trigger model_history_v11_message",
	],
	[
		"21642ec322cc335e5a6ede9b1d699b874936f84094021a04f13f23304e272d1f",
		"function model_history_v11_tool",
	],
	[
		"cc2d18c6c0471ee0ea2e2e4f39da75995210dfee86c8d3b9f58ee6b2e30ea6dc",
		"trigger model_history_v11_tool",
	],
	[
		"38ff7f8cd688e9ccd07007230831c25285a2928b35b44c600013de1ecc691bdd",
		"function model_history_v11_ref",
	],
	[
		"bc3771514a2738bbe1ba0464a7211910dc36e4aed93284be0a047918a6f4f2cb",
		"trigger model_history_v11_ref",
	],
	[
		"edffe784c2b3c1cf6dfc37acab76aed51e1f9366ace4ffc578a1cd00c9dd16f9",
		"function model_history_v11_block",
	],
	[
		"b7297e0ae59ae5c64c0fa8d11c35dad4663788f13bf176e05d095c9ed3360052",
		"trigger model_history_v11_block",
	],
	[
		"b86c29ff882f944e8f480c37a5d526d801e4a4ad3e5b304e518b40abe63c2a93",
		"function model_history_v11_tool_phase",
	],
	[
		"16aace6a75d086dadd057cbcb8d643dfd54ee5c5c0575ca4af4e058aefa20bb1",
		"trigger model_history_v11_tool_phase",
	],
	[
		"f624a2d8cd7bd985a0bd9a4cb58f260864674e2ec244758ce4f8117e04db9346",
		"function model_history_v11_sync_message",
	],
	[
		"f5aed10541f768b73186375353e0ac5c61fee2cc3c5dc6faee7ab13bf91bcbb2",
		"trigger model_history_v11_sync_message",
	],
	[
		"38ebcc8a05c5f025cf764265e25908347ccb903a597eb3eab33a2255f33061a6",
		"function model_history_v11_sync_tool",
	],
	[
		"1a34b01d0680576fe90097287dea9d40a67f8ce5fe77a4d552848c5cf229302c",
		"trigger model_history_v11_sync_tool",
	],
	[
		"8e799201ed00892fd5a3cb21d53ff3392bb182d482df28b8f4d0dd2da58f8703",
		"function model_history_v11_sender",
	],
	[
		"267e26c119e612e25fb3cd4e8dd80b6036c1516437012a84153201792a3188ae",
		"trigger model_history_v11_sender",
	],
	[
		"9ad7653e4627a618a3bcf766de9418d4eca31847195689f5aad5341b95dae97e",
		"function model_history_v11_narrator",
	],
	[
		"8497942b63adab340311a08351f55e7d50e691c977215f518e0d69c9a26c678e",
		"trigger model_history_v11_narrator",
	],
	[
		"a5cb4588a8585573f92c32b1cceb097f9a813e6fafa3206b280f262556d657cc",
		"function model_history_v11_summary",
	],
	[
		"2d6a4db480b8077a6eccb377cd1f84834e1ece237069ee86fc2077d3aafbfc48",
		"trigger model_history_v11_summary",
	],
	[
		"01e4d320b40bcabf84cbcd05c082cf693b8d6feacf82becbfec2a6c546b34181",
		"function model_history_v11_tool_output",
	],
	[
		"3ee8944bbcd1cda9cd4369bfe7cec1cd7ecf006cf1b8cfe5e2589532eccc9d45",
		"trigger model_history_v11_tool_output",
	],
	[
		"e2702bb3aa9e3a16dd06be61e2aac69a1be866dd985627ed5160543c4b040d78",
		"seed model_history_revision_contracts",
	],
]);

/** The exact source text of one statement, as the allow-list digests were computed. */
function statementText(tokens: readonly Token[], sql: string): string {
	const first = tokens[0];
	const last = tokens[tokens.length - 1];
	return first && last ? sql.slice(first.start, last.end).trim() : "";
}

function reviewedProcedural(tokens: readonly Token[], sql: string): boolean {
	const digest = new Bun.CryptoHasher("sha256").update(statementText(tokens, sql)).digest("hex");
	const label = REVIEWED_PROCEDURAL_STATEMENTS.get(digest);
	if (!label) return false;
	// Defence in depth: the digest pins the text, the label pins what kind of statement it is.
	const cursor = new Cursor(tokens);
	if (label.startsWith("seed ")) return cursor.keyword("insert") && cursor.keyword("into");
	if (label.startsWith("update ")) return cursor.keyword("update");
	const [verb, kind] = label.split(" ");
	if (verb === "drop") return cursor.keyword("drop") && cursor.keyword(kind);
	return cursor.keyword("create") && cursor.keyword(verb);
}

// 0047 contains conditional DDL, unlike the layout-neutral procedural allow-list above.
// Pin each entire DO statement, then model its effect in the fresh-journal baseline only.
function reviewedNativeMedia(
	tokens: readonly Token[],
	order: Map<string, string[]>,
	sql: string,
): boolean {
	if (
		tokens.length !== 2 ||
		tokens[0].kind !== "word" ||
		tokens[0].value !== "do" ||
		tokens[1].kind !== "literal"
	)
		return false;
	const digest = new Bun.CryptoHasher("sha256").update(statementText(tokens, sql)).digest("hex");
	if (digest === "36a3c3e0d2507d106d39d5a8b5b2764b3b070a9ee0322636e09b285f7dc43748") {
		// The successful branch appends the column if absent; otherwise its position survives.
		alterTable(
			new Cursor(lex('"narrator_buffered_messages" ADD COLUMN IF NOT EXISTS "media_json" text')),
			order,
		);
		return true;
	}
	if (digest === "98f2d53888afee6f78e3bcde908a989422596be1b733ec98aba7a121d1a4720a") {
		// In a fresh ordered journal, 0046 already ran, so the compensation branch is not
		// entered. Require its layout effects to exist instead of silently ignoring them.
		for (const [table, required] of [
			[
				"outline_task_claims",
				[
					"task_block_id",
					"holder_narrator_id",
					"holder_user_id",
					"epoch",
					"task_version_at_claim",
					"claimed_at",
					"expires_at",
					"last_holder_narrator_id",
					"last_holder_user_id",
				],
			],
			["outline_blocks", ["in_process"]],
			["outline_spaces", ["in_process_ready", "in_process_epoch"]],
		] as const) {
			const list = columns(order, table);
			for (const name of required)
				if (!list.includes(name))
					throw new Error(`0047 compensation baseline missing ${table}.${name}`);
		}
		return true;
	}
	if (digest === "414813a7b4bed0c6f7e194c10befc5738a540dc5aa03860bb05417100eb5863d") {
		// On the fresh baseline upstream 0047 has already supplied these columns.
		const list = columns(order, "narrators");
		for (const name of ["hidden_from_lists", "modeltrace_key"])
			if (!list.includes(name))
				throw new Error(`0048 compensation baseline missing narrators.${name}`);
		return true;
	}
	return false;
}

function replay(tokens: readonly Token[], order: Map<string, string[]>, sql = ""): void {
	if (sql && (reviewedProcedural(tokens, sql) || reviewedNativeMedia(tokens, order, sql))) return;
	const cursor = new Cursor(tokens);
	if (cursor.keyword("create")) {
		if (cursor.keyword("table")) {
			createTable(cursor, order);
			return;
		}
		cursor.keyword("unique");
		if (cursor.keyword("index")) return;
	} else if (cursor.keyword("alter")) {
		if (cursor.keyword("table")) {
			alterTable(cursor, order);
			return;
		}
		if (cursor.keyword("index")) return;
	} else if (cursor.keyword("drop")) {
		if (cursor.keyword("table")) {
			dropTable(cursor, order);
			return;
		}
		if (cursor.keyword("index")) return;
	} else if (cursor.keyword("comment")) {
		cursor.expect("on");
		return;
	} else if (["select", "update", "insert", "delete"].some((word) => cursor.keyword(word))) {
		dataOnly(tokens);
		return;
	}
	throw new Error("Unsupported SQL statement (including procedural/dynamic DDL)");
}

/** Derive physical order exclusively from the committed SQL, never catalog observations
 * or snapshot declaration order. Snapshot contributes only the final table/column SETS.
 * Any problem is fatal to the calling baseline gate; partial order is diagnostic only. */
export function physicalColumnOrderFromSql(
	sqls: readonly string[],
	snapshot: Snapshot,
): { order: Map<string, string[]>; problems: string[] } {
	const order = new Map<string, string[]>();
	const problems: string[] = [];
	const problem = (message: string) => {
		if (problems.length < MAX_PROBLEMS) problems.push(message.slice(0, 400));
	};
	try {
		if (sqls.length > MAX_FILES) throw new Error("SQL file count limit exceeded");
		let bytes = 0;
		for (const sql of sqls) {
			const size = Buffer.byteLength(sql);
			if (size > MAX_SQL_BYTES) throw new Error("SQL file exceeds 1 MiB");
			bytes += size;
			if (bytes > MAX_TOTAL_BYTES) throw new Error("SQL total exceeds 32 MiB");
		}
		if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_SNAPSHOT_BYTES)
			throw new Error("Snapshot exceeds 8 MiB");
		let statements = 0;
		for (const [file, sql] of sqls.entries()) {
			try {
				for (const tokens of split(lex(sql), ";")) {
					if (!tokens.length) continue;
					if (++statements > MAX_STATEMENTS) throw new Error("SQL statement limit exceeded");
					try {
						replay(tokens, order, sql);
					} catch (cause) {
						problem(`SQL ${file}, statement ${statements}: ${String(cause)}`);
					}
				}
			} catch (cause) {
				problem(`SQL ${file}: ${String(cause)}`);
			}
			if (statements > MAX_STATEMENTS || problems.length >= MAX_PROBLEMS) break;
		}
		const expectedTables = new Set<string>();
		for (const table of Object.values(snapshot.tables)) {
			if (expectedTables.size >= MAX_TABLES) throw new Error("Snapshot table count limit exceeded");
			if (table.schema && table.schema !== "public") {
				problem(`Unsupported snapshot schema ${table.schema}`);
				continue;
			}
			if (expectedTables.has(table.name)) problem(`Duplicate snapshot table ${table.name}`);
			expectedTables.add(table.name);
			const expectedColumns = new Set<string>();
			for (const [key, column] of Object.entries(table.columns)) {
				if (expectedColumns.size >= MAX_COLUMNS)
					throw new Error("Snapshot column count limit exceeded");
				if (key !== column.name) problem(`Snapshot column key/name mismatch ${table.name}.${key}`);
				if (expectedColumns.has(column.name))
					problem(`Duplicate snapshot column ${table.name}.${column.name}`);
				expectedColumns.add(column.name);
			}
			const actual = order.get(table.name);
			if (!actual) {
				problem(`Snapshot table missing from SQL replay: ${table.name}`);
				continue;
			}
			for (const name of actual)
				if (!expectedColumns.has(name))
					problem(`SQL column missing from snapshot: ${table.name}.${name}`);
			for (const name of expectedColumns)
				if (!actual.includes(name))
					problem(`Snapshot column missing from SQL: ${table.name}.${name}`);
		}
		for (const table of order.keys())
			if (!expectedTables.has(table)) problem(`SQL table missing from snapshot: ${table}`);
	} catch (cause) {
		problem(String(cause));
	}
	return { order, problems };
}
