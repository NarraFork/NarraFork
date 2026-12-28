import { describe, expect, test } from "bun:test";
import { decodeBase64, encodeBase64 } from "./base64";

describe("base64", () => {
	test("round-trips arbitrary bytes", () => {
		const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
		expect(encodeBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
		expect(decodeBase64(encodeBase64(bytes))).toEqual(bytes);
		expect(decodeBase64(encodeBase64(new Uint8Array()))).toEqual(new Uint8Array());
	});

	test("matches standard encoded vectors", () => {
		expect(encodeBase64(new TextEncoder().encode("Hello"))).toBe("SGVsbG8=");
		expect(new TextDecoder().decode(decodeBase64("SGVsbG8="))).toBe("Hello");
	});

	test("encodes only the viewed range of a typed array", () => {
		const backing = new TextEncoder().encode("prefix-<payload>-suffix");
		const view = backing.subarray("prefix-".length, backing.length - "-suffix".length);
		expect(encodeBase64(view)).toBe(Buffer.from("<payload>").toString("base64"));
	});

	test("decodes into an independent buffer", () => {
		const decoded = decodeBase64("SGVsbG8=");
		expect(decoded).toBeInstanceOf(Uint8Array);
		expect(decoded.byteOffset).toBe(0);
		expect(decoded.buffer.byteLength).toBe(decoded.byteLength);
	});
});
