/**
 * Import code of a relay site: its addresses, protocols and optionally the user's key, in one
 * string to paste, or behind a link the browser hands to NarraFork (docs/RELAY_IMPORT.md).
 *
 * The content is untrusted: only the fields below are read, and nothing is saved before an
 * admin confirms the addresses. Settings of this machine (proxy, TLS, headers) are not part of
 * the format.
 */
import { z } from "zod";

/** Followed by the base64url form of the JSON. */
const CODE_PREFIX = "NFP1.";
/** Browsers only let a site claim schemes that start with `web+`. */
export const RELAY_LINK_SCHEME = "web+narrafork";
/** Where a claimed link opens. The fragment never reaches a server, so the key does not either. */
export const RELAY_IMPORT_PATH = "/settings/providers/add";
const RELAY_IMPORT_HASH = "#import=";

export const MAX_BACKUP_BASE_URLS = 5;
const MAX_INPUT_CHARS = 64 * 1024;

export const providerAddressSchema = z
	.string()
	.trim()
	.max(500)
	.refine((value) => {
		try {
			const url = new URL(value);
			return /^https?:$/.test(url.protocol) && !url.username && !url.password;
		} catch {
			return false;
		}
	}, "must be an http(s) address without a user name or password");

const relayProviderSchema = z.object({
	name: z.string().trim().min(1).max(100),
	protocol: z.enum([
		"anthropic-messages",
		"openai-responses",
		"completions-compatible",
		"gemini-compatible",
	]),
	baseUrl: providerAddressSchema,
	backupBaseUrls: z.array(providerAddressSchema).max(MAX_BACKUP_BASE_URLS).optional(),
	prefix: z.string().trim().max(50).optional(),
	apiKey: z.string().trim().max(2000).optional(),
});
const relayImportSchema = z.object({ providers: z.array(relayProviderSchema).min(1).max(10) });

export type RelayProvider = z.infer<typeof relayProviderSchema>;
export type RelayImport = z.infer<typeof relayImportSchema>;
/** `unrecognized`: no code in the text. `damaged`: cut off or altered. `invalid`: wrong content. */
export type RelayImportResult =
	| { ok: true; providers: RelayProvider[] }
	| { ok: false; error: "unrecognized" | "damaged" }
	| { ok: false; error: "invalid"; detail: string };

export function encodeRelayImport(value: RelayImport): string {
	let binary = "";
	for (const byte of new TextEncoder().encode(JSON.stringify(value)))
		binary += String.fromCharCode(byte);
	return `${CODE_PREFIX}${btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function decodeText(payload: string): string {
	const binary = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
	const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

/** Read a code, a link that carries one, or the bare JSON. Chat apps may have wrapped the text. */
export function parseRelayImport(text: string): RelayImportResult {
	const trimmed = text.trim();
	if (trimmed.length > MAX_INPUT_CHARS) return { ok: false, error: "unrecognized" };
	const payload = trimmed.replace(/\s+/g, "").match(/NFP1\.([A-Za-z0-9_-]+)/)?.[1];
	if (!payload && !trimmed.startsWith("{")) return { ok: false, error: "unrecognized" };
	let raw: unknown;
	try {
		raw = JSON.parse(payload ? decodeText(payload) : trimmed);
	} catch {
		return { ok: false, error: "damaged" };
	}
	const parsed = relayImportSchema.safeParse(raw);
	if (parsed.success) return { ok: true, providers: parsed.data.providers };
	const detail = parsed.error.issues
		.slice(0, 3)
		.map((issue) => `${issue.path.join(".")}: ${issue.message}`)
		.join("; ");
	return { ok: false, error: "invalid", detail };
}

/** The address pattern a browser opens for `web+narrafork:` links once the user allows it. */
export function relayLinkHandler(origin: string, routerBasepath = ""): string {
	return `${origin}${routerBasepath}${RELAY_IMPORT_PATH}${RELAY_IMPORT_HASH}%s`;
}

/** What the add page was opened with, or null when it carries no import. */
export function relayImportFromHash(hash: string): string | null {
	if (!hash.startsWith(RELAY_IMPORT_HASH)) return null;
	const value = hash.slice(RELAY_IMPORT_HASH.length);
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}
