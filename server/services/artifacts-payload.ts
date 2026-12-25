import { ARTIFACT_LARGE_FILE_BYTES } from "@shared/artifacts";
import { GEN_UI_FILE_LIMITS } from "@shared/gen-ui-files";
import { GEN_UI_KIT_LIMITS } from "@shared/gen-ui-kit";
import { UI_MARKUP_LIMITS } from "@shared/gen-ui-markup";
import { z } from "zod";

// Never a valid generated artifact ID. ZIP files store the original self-contained payload.
export const KIT_STORAGE_ID = ":kit";

/** Worker/subprocess only: an on-disk reference is valid only with the exact private bundle. */
export function restoreKit(content: unknown, bytes: Uint8Array) {
	const raw = content as { kind?: unknown; kit?: { digest?: unknown } };
	if (
		(raw?.kind !== "app" && raw?.kind !== "markup") ||
		raw.kit?.digest !== new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
	)
		throw new Error("Invalid artifact kit reference");
	return { ...raw, kit: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) };
}

// Imported snapshots are untrusted. Rebuild a closed projection on both import and delivery.
const kit = z
	.object({
		js: z.string().max(GEN_UI_KIT_LIMITS.bundleJsBytes),
		css: z.string().max(GEN_UI_KIT_LIMITS.bundleCssBytes),
		hash: z.string().max(256),
		components: z.array(z.string().max(128)).max(GEN_UI_KIT_LIMITS.components),
		hasSetup: z.boolean(),
	})
	.optional();
export const payload = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("markup"),
		source: z.string().max(UI_MARKUP_LIMITS.sourceChars),
		kit,
	}),
	z.object({
		kind: z.literal("app"),
		js: z.string().max(GEN_UI_FILE_LIMITS.outputBytes),
		css: z.string().max(GEN_UI_FILE_LIMITS.outputBytes),
		kit,
	}),
	z.object({
		kind: z.literal("file"),
		name: z
			.string()
			.min(1)
			.max(255)
			.regex(/^[^\\/\p{C}]+$/u),
		bytes: z.number().int().min(0).max(ARTIFACT_LARGE_FILE_BYTES),
	}),
]);
export const manifest = z
	.array(z.object({ path: z.string().max(4096), data: z.string().max(1024 * 1024) }))
	.max(GEN_UI_FILE_LIMITS.files);
