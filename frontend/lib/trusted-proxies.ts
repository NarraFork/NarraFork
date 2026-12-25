/**
 * The reverse-proxy list as typed on the authentication page: one IP or CIDR per line.
 *
 * Mirrors the server's `isValidTrustedProxyCidr` (`server/lib/client-ip.ts`) for what people
 * write here; the server stays the gate. The browser has no `isIP`, so IPv6 goes through `URL`.
 */
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/** Longest prefix the address allows; null when it is no IP address. */
function maxPrefix(address: string): 32 | 128 | null {
	if (IPV4.test(address)) return 32;
	if (!/^[0-9a-f:.]*:[0-9a-f:.]*$/i.test(address)) return null;
	try {
		// An IPv4 address in IPv6 notation is matched as IPv4.
		return new URL(`http://[${address}]/`).hostname.startsWith("[::ffff:") ? 32 : 128;
	} catch {
		return null;
	}
}

export interface TrustedProxyList {
	entries: string[];
	/** Entries that are neither an IP nor a CIDR. */
	invalid: string[];
	/** Entries that match every address (`/0`). */
	everything: string[];
}

export function parseTrustedProxies(text: string): TrustedProxyList {
	const entries = text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
	const invalid: string[] = [];
	const everything: string[] = [];
	for (const entry of entries) {
		const [address, prefix, ...rest] = entry.split("/");
		const max = maxPrefix(address);
		if (
			max === null ||
			rest.length > 0 ||
			(prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > max))
		)
			invalid.push(entry);
		else if (prefix !== undefined && Number(prefix) === 0) everything.push(entry);
	}
	return { entries, invalid, everything };
}
