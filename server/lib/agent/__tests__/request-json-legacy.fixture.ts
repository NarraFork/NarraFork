/**
 * Frozen copy of the request-body encoder before the native-fragment rewrite
 * (origin/main 15ac873, server/lib/agent/request-json.ts:148-324), kept only as the
 * byte-equality oracle. The worker's escaping (`JSON.stringify(slice).slice(1, -1)`)
 * runs in-thread here; the bytes are the same. Do not use outside tests.
 */
type JsonPacketPart = string | { text: string };

const PACKET_CHARS = 64 * 1024;
const PACKET_PARTS = 512;
const SMALL_CHARS = 32 * 1024;
const SMALL_NODES = 256;

async function escapePacket(
	parts: JsonPacketPart[],
	_bytes: number,
	_signal?: AbortSignal,
): Promise<string> {
	return parts
		.map((part) => (typeof part === "string" ? part : JSON.stringify(part.text).slice(1, -1)))
		.join("");
}

/** Bounded inspection, without first serializing or copying a large request. */
function isSmall(value: unknown): boolean {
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

/** Only the walker runs on the event loop; large strings are escaped in bounded worker packets. */
export async function legacyStringifyLarge(
	value: unknown,
	signal?: AbortSignal,
	transform?: (value: unknown) => unknown,
): Promise<string> {
	const output: string[] = [];
	let packet: JsonPacketPart[] = [];
	let chars = 0;
	let work = 0;
	const ancestors = new Set<object>();
	const flush = async () => {
		if (!packet.length) return;
		const next = packet;
		// UTF-16 storage plus bounded node overhead, accumulated during the existing walker.
		const bytes = chars * 2 + packet.length * 64;
		packet = [];
		chars = 0;
		output.push(await escapePacket(next, bytes, signal));
		// Explicitly yield between packets, including when the worker/cache is warm.
		await Bun.sleep(0);
		signal?.throwIfAborted();
	};
	const emit = async (part: JsonPacketPart) => {
		signal?.throwIfAborted();
		const size = typeof part === "string" ? part.length : part.text.length;
		if (packet.length && chars + size > PACKET_CHARS) await flush();
		packet.push(part);
		chars += size;
		if (chars >= PACKET_CHARS || packet.length >= PACKET_PARTS) await flush();
	};
	const quoted = async (text: string) => {
		await emit('"');
		for (let start = 0; start < text.length; ) {
			let end = Math.min(text.length, start + PACKET_CHARS);
			// Do not split a surrogate pair: JSON.stringify would escape the detached halves.
			const last = text.charCodeAt(end - 1);
			if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
			await emit({ text: text.slice(start, end) });
			start = end;
		}
		await emit('"');
	};
	const jsonValue = (item: unknown, key: string): unknown => {
		if (
			item &&
			typeof item === "object" &&
			typeof (item as { toJSON?: unknown }).toJSON === "function"
		)
			return (item as { toJSON: (key: string) => unknown }).toJSON(key);
		return item;
	};
	const omitted = (item: unknown) =>
		item === undefined || typeof item === "function" || typeof item === "symbol";
	const walk = async (item: unknown): Promise<void> => {
		signal?.throwIfAborted();
		if (++work % PACKET_PARTS === 0) await Bun.sleep(0);
		if (transform) item = transform(item);
		if (typeof item === "string") return quoted(item);
		if (typeof item !== "object" || item === null) {
			await emit(JSON.stringify(item) ?? "null");
			return;
		}
		if (ancestors.has(item)) throw new TypeError("Converting circular structure to JSON");
		ancestors.add(item);
		await emit(Array.isArray(item) ? "[" : "{");
		let count = 0;
		if (Array.isArray(item)) {
			for (let i = 0; i < item.length; i++) {
				if (count++) await emit(",");
				const child = jsonValue(item[i], String(i));
				await walk(omitted(child) ? null : child);
			}
		} else {
			for (const key in item) {
				if (!Object.hasOwn(item, key)) continue;
				const child = jsonValue((item as Record<string, unknown>)[key], key);
				if (omitted(child)) continue;
				if (count++) await emit(",");
				await quoted(key);
				await emit(":");
				await walk(child);
			}
		}
		await emit(Array.isArray(item) ? "]" : "}");
		ancestors.delete(item);
	};
	await walk(jsonValue(value, ""));
	await flush();
	signal?.throwIfAborted();
	return output.join("");
}

/**
 * One encoder per built request, reused only for strip-and-retry. Nested fields must
 * not mutate during those retries; replacing/deleting a root field is supported.
 * Large tools/history fragments are reused without another traversal/serialization.
 */
export function createLegacyRequestBodyEncoder(transform?: (value: unknown) => unknown) {
	// The optional transform is shallow and pure: apply it during bounded traversal,
	// without first cloning the whole body. Native stringify is only used on small values.
	const replacer = transform ? (_key: string, value: unknown) => transform(value) : undefined;
	const fragments = new Map<string, { value: unknown; text: string }>();
	let large = false;
	return async (body: Record<string, unknown>, signal?: AbortSignal): Promise<string> => {
		signal?.throwIfAborted();
		if (!large && isSmall(body)) return JSON.stringify(body, replacer);
		large = true;
		const parts: string[] = [];
		for (const key of Object.keys(body)) {
			const value = body[key];
			if (value === undefined || typeof value === "function" || typeof value === "symbol") continue;
			let fragment = fragments.get(key);
			if (!fragment || fragment.value !== value) {
				fragment = {
					value,
					text: isSmall(value)
						? JSON.stringify(value, replacer)
						: await legacyStringifyLarge(value, signal, transform),
				};
				fragments.set(key, fragment);
			}
			parts.push(`${JSON.stringify(key)}:${fragment.text}`);
		}
		signal?.throwIfAborted();
		const text = `{${parts.join(",")}}`;
		return text;
	};
}

export async function legacyStringifyRequestBody(
	body: Record<string, unknown>,
	signal?: AbortSignal,
): Promise<string> {
	return createLegacyRequestBodyEncoder()(body, signal);
}
