/** Turns a platform's raw error or address into a short text for a page or the log. */

import { redactDiagnosticText } from "../lib/net/diagnostic-redaction";
import type { PlatformConfigUnion } from "./types";

const MAX_LENGTH = 200;
const CREDENTIAL_FIELDS = [
	"token",
	"botToken",
	"appToken",
	"appSecret",
	"secret",
	"clientSecret",
] as const;

export function describeConnectionError(
	raw: string | undefined,
	config: PlatformConfigUnion | undefined,
): string | undefined {
	if (!raw?.trim()) return undefined;
	let text = raw;
	for (const value of [...CREDENTIAL_FIELDS.map((field) => config?.[field]), config?.proxy?.url]) {
		if (typeof value === "string" && value) text = text.replaceAll(value, "***");
	}
	text = redactDiagnosticText(text);
	// The host says where the request went; paths and queries may carry credentials.
	text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, (match) => {
		try {
			const url = new URL(match);
			return `${url.protocol}//${url.host}`;
		} catch {
			return "***";
		}
	});
	text = text.replace(/\s+/g, " ").trim();
	return text.length > MAX_LENGTH ? `${text.slice(0, MAX_LENGTH)}…` : text;
}
