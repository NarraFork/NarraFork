/**
 * Request-body assembly from native `JSON.stringify` fragments.
 *
 * Contract: the text is byte-identical to the bounded walker this replaced (and so to
 * `JSON.stringify(body)` for plain provider bodies). Provider prefix caches key on these
 * bytes, so every shortcut here must produce exactly the text a fresh encode would.
 *
 * Main-thread budget: one native stringify only ever sees a value that a bounded,
 * synchronous inspection measured below NATIVE_FRAGMENT_CHARS / NATIVE_FRAGMENT_NODES
 * (about a millisecond), and the encoder yields to the event loop whenever a slice has
 * run for SLICE_MS. Larger single values (inline media, huge tool results or schemas)
 * still go through the caller's bounded walker with worker-side string escaping.
 *
 * This module imports nothing so the byte-equality corpus and benchmarks can load it alone.
 */

/** Largest value (string code units plus keys) given to one native stringify call. */
export const NATIVE_FRAGMENT_CHARS = 512 * 1024;
/** Largest node count given to one native stringify call. */
export const NATIVE_FRAGMENT_NODES = 16 * 1024;
/** Deeper values take the walker; keeps the synchronous inspection's recursion bounded. */
const NATIVE_FRAGMENT_DEPTH = 256;
/** Encoder work between two event-loop yields. */
export const SLICE_MS = 4;

// These are scheduling budgets for the small-body fast path, never limits on request size.
const SMALL_CHARS = 32 * 1024;
const SMALL_NODES = 256;

export type JsonTransform = (value: unknown) => unknown;
/** The bounded walker for values above the native budgets; must equal JSON.stringify bytes. */
export type LargeValueEncoder = (
	value: unknown,
	signal: AbortSignal | undefined,
	transform: JsonTransform | undefined,
) => Promise<string>;

export type RequestBodyEncoder = ((
	body: Record<string, unknown>,
	signal?: AbortSignal,
) => Promise<string>) & {
	/**
	 * The JSON text of each element, exactly as it appears inside the encoded array
	 * (`undefined` for an element JSON omits from objects: undefined, function, symbol).
	 * Shares this encoder's fragments, so a later `encode` of a body holding the same
	 * element objects does not serialize them again.
	 */
	items(values: readonly unknown[], signal?: AbortSignal): Promise<Array<string | undefined>>;
};

export type FragmentEncoderOptions = {
	large: LargeValueEncoder;
	transform?: JsonTransform;
	/** Called before and after each encode; throws when the owner is closed. */
	assertOpen?: () => void;
	/** Observational only: called once per non-small encode with its elapsed time. */
	onEncoded?: (elapsedMs: number, characters: number) => void;
};

const omitted = (value: unknown) =>
	value === undefined || typeof value === "function" || typeof value === "symbol";

const hasToJSON = (value: unknown) =>
	!!value &&
	typeof value === "object" &&
	typeof (value as { toJSON?: unknown }).toJSON === "function";

/** Bounded inspection, without first serializing or copying a large request. */
export function isSmall(value: unknown): boolean {
	let nodes = 0;
	let chars = 0;
	const seen = new Set<object>();
	const visit = (item: unknown): boolean => {
		if (++nodes > SMALL_NODES) return false;
		if (typeof item === "string") {
			chars += item.length;
			return chars <= SMALL_CHARS;
		}
		if (!item || typeof item !== "object") return true;
		if (seen.has(item) || typeof (item as { toJSON?: unknown }).toJSON === "function") return false;
		seen.add(item);
		for (const key in item) {
			if (!Object.hasOwn(item, key)) continue;
			chars += key.length;
			if (chars > SMALL_CHARS || !visit((item as Record<string, unknown>)[key])) return false;
		}
		seen.delete(item);
		return true;
	};
	return visit(value);
}

// Tape markers: unique objects, so no JSON value read from a body can equal them.
const OPEN_ARRAY = { tape: "[" };
const OPEN_OBJECT = { tape: "{" };
const CLOSE = { tape: "}" };

/**
 * One bounded synchronous pass that both measures a value for native stringify and
 * records everything that decides its JSON text: structure, own enumerable keys in
 * order, and every leaf value. Two equal tapes (compared with `===`, so an unchanged
 * string costs a pointer check) mean JSON.stringify would produce the same text.
 *
 * Returns undefined when the value must take the walker: over budget, too deep (which
 * includes every cycle, whose error message the walker owns), or any `toJSON` (its
 * result is not visible without calling it, and calling it twice is observable).
 */
export function inspectFragment(value: unknown): unknown[] | undefined {
	const tape: unknown[] = [];
	let nodes = 0;
	let chars = 0;
	const visit = (item: unknown, depth: number): boolean => {
		if (++nodes > NATIVE_FRAGMENT_NODES) return false;
		if (typeof item === "string") {
			chars += item.length;
			tape.push(item);
			return chars <= NATIVE_FRAGMENT_CHARS;
		}
		if (item === null || typeof item !== "object") {
			tape.push(item);
			return true;
		}
		if (depth > NATIVE_FRAGMENT_DEPTH) return false;
		if (typeof (item as { toJSON?: unknown }).toJSON === "function") return false;
		if (Array.isArray(item)) {
			tape.push(OPEN_ARRAY, item.length);
			for (let i = 0; i < item.length; i++) if (!visit(item[i], depth + 1)) return false;
		} else {
			tape.push(OPEN_OBJECT);
			for (const key in item) {
				if (!Object.hasOwn(item, key)) continue;
				chars += key.length;
				tape.push(key);
				if (chars > NATIVE_FRAGMENT_CHARS) return false;
				if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false;
			}
		}
		tape.push(CLOSE);
		return true;
	};
	return visit(value, 0) ? tape : undefined;
}

function sameTape(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
	return true;
}

type SharedFragment = { tape: unknown[]; text: string };

/**
 * Cross-request fragments for untransformed values, keyed by object identity and
 * validated by a fresh tape on every use. Provider projections mutate shared history
 * objects in place (cache markers added and removed, merged message content), so
 * identity alone is never trusted. Entries live exactly as long as their objects.
 */
const sharedFragments = new WeakMap<object, SharedFragment>();
/** For memory diagnostics: these are as large as the history they belong to. */
export const sharedFragmentOf = (owner: object): unknown => sharedFragments.get(owner);

type Clock = { mark: number };

async function tick(clock: Clock, signal: AbortSignal | undefined): Promise<void> {
	signal?.throwIfAborted();
	if (performance.now() - clock.mark < SLICE_MS) return;
	await Bun.sleep(0);
	clock.mark = performance.now();
	signal?.throwIfAborted();
}

/**
 * One encoder per built request. Within it, root fields and array elements are reused
 * by identity for strip-and-retry and re-dispatch: nested fields must not mutate
 * between those encodes; replacing or deleting a root field is supported. Across
 * encoders only tape-validated untransformed fragments are reused.
 */
export function createFragmentEncoder(options: FragmentEncoderOptions): RequestBodyEncoder {
	const { large, transform, onEncoded } = options;
	const assertOpen = options.assertOpen ?? (() => {});
	assertOpen();
	// The optional transform is shallow and pure; native stringify applies it per node.
	const replacer = transform ? (_key: string, value: unknown) => transform(value) : undefined;
	// Root fields keep their pieces so the body is joined once, not once per level.
	const roots = new Map<string, { value: unknown; pieces: string[] }>();
	const elements = new WeakMap<object, string>();
	let largeBody = false;

	/** A root field or array element that is not itself split into elements. */
	const unit = async (value: unknown, signal: AbortSignal | undefined, clock: Clock) => {
		const object = value !== null && typeof value === "object" ? value : undefined;
		const known = object && elements.get(object);
		if (known !== undefined) return known;
		const tape = inspectFragment(value);
		let text: string;
		if (!tape) {
			text = await large(value, signal, transform);
		} else if (transform) {
			text = JSON.stringify(value, replacer) ?? "null";
		} else {
			const shared = object && sharedFragments.get(object);
			if (shared && sameTape(shared.tape, tape)) text = shared.text;
			else {
				text = JSON.stringify(value) ?? "null";
				if (object) sharedFragments.set(object, { tape, text });
			}
		}
		if (object) elements.set(object, text);
		await tick(clock, signal);
		return text;
	};

	const element = (value: unknown, signal: AbortSignal | undefined, clock: Clock) =>
		omitted(value) ? undefined : unit(value, signal, clock);

	/** Arrays are split into per-element fragments unless that could change semantics. */
	const field = async (
		value: unknown,
		signal: AbortSignal | undefined,
		clock: Clock,
	): Promise<string[]> => {
		if (
			!Array.isArray(value) ||
			// The array's own toJSON replaces it entirely; the walker calls it once.
			hasToJSON(value) ||
			(transform && transform(value) !== value) ||
			// An element's toJSON receives its index as key; keep the whole-array path.
			value.some(hasToJSON)
		)
			return [await unit(value, signal, clock)];
		const pieces = ["["];
		for (let i = 0; i < value.length; i++) {
			if (i) pieces.push(",");
			pieces.push((await element(value[i], signal, clock)) ?? "null");
		}
		pieces.push("]");
		return pieces;
	};

	const encode = async (body: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
		assertOpen();
		signal?.throwIfAborted();
		if (!largeBody && isSmall(body)) return JSON.stringify(body, replacer);
		largeBody = true;
		const started = performance.now();
		const clock = { mark: started };
		const pieces = ["{"];
		for (const key of Object.keys(body)) {
			const value = body[key];
			if (omitted(value)) continue;
			let fragment = roots.get(key);
			if (!fragment || fragment.value !== value) {
				fragment = { value, pieces: await field(value, signal, clock) };
				roots.set(key, fragment);
			}
			if (pieces.length > 1) pieces.push(",");
			pieces.push(JSON.stringify(key), ":");
			for (const piece of fragment.pieces) pieces.push(piece);
		}
		pieces.push("}");
		signal?.throwIfAborted();
		assertOpen();
		// One copy of the final text; the per-level joins this replaces copied it 2-3 times.
		const text = pieces.join("");
		onEncoded?.(performance.now() - started, text.length);
		return text;
	};

	const items = async (values: readonly unknown[], signal?: AbortSignal) => {
		assertOpen();
		signal?.throwIfAborted();
		const clock = { mark: performance.now() };
		const texts: Array<string | undefined> = [];
		for (const value of values) texts.push(await element(value, signal, clock));
		assertOpen();
		return texts;
	};

	return Object.assign(encode, { items });
}
