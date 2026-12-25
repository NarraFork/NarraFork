/**
 * Requests to external services through the configured outbound proxy.
 *
 * `outboundFetch` takes an already resolved proxy; these resolve it for the target
 * first. Both make a single attempt and leave the caller's signal, redirect mode,
 * headers and streaming body alone, so they can stand in for a plain `fetch`.
 */
import { isIpLiteralHostname, isPrivateNetworkHostname } from "../public-origin";
import type { ProxyOverride } from "../settings/types";
import { outboundFetch } from "./outbound-fetch";
import { resolveProxyForUrl } from "./proxy";

/** Fetch an external address; `override` absent or "default" follows the global policy. */
export function proxiedFetch(
	input: string | URL,
	init?: RequestInit,
	override?: ProxyOverride,
): Promise<Response> {
	return outboundFetch(input, init, {
		proxyUrl: resolveProxyForUrl(input, override),
		retryPolicy: "never",
	});
}

/**
 * Whether a host name plainly means this machine or its local network: a private,
 * link-local, ULA or CGNAT address, a single-label name, or a name under a suffix
 * that public DNS does not serve. Names are not resolved.
 */
export function isLocalNetworkHost(hostname: string): boolean {
	const host = hostname.replace(/\.$/, "").toLowerCase();
	if (isIpLiteralHostname(host)) return isPrivateNetworkHostname(host);
	return !host.includes(".") || /\.(?:localhost|local|lan|internal|home\.arpa)$/.test(host);
}

/**
 * Resolve the proxy for an address the user typed in (an MCP server, an identity
 * provider, a search service, a notification webhook). Unlike `resolveProxyForUrl`,
 * a target on the local network is reached directly.
 */
export function resolveProxyForEndpoint(
	target: string | URL,
	override?: ProxyOverride,
): string | undefined {
	const url = typeof target === "string" ? URL.parse(target) : target;
	if (url && isLocalNetworkHost(url.hostname)) return undefined;
	return resolveProxyForUrl(target, override);
}

/** `proxiedFetch` for an address the user typed in; local-network targets go direct. */
export function endpointFetch(
	input: string | URL,
	init?: RequestInit,
	override?: ProxyOverride,
): Promise<Response> {
	return outboundFetch(input, init, {
		proxyUrl: resolveProxyForEndpoint(input, override),
		retryPolicy: "never",
	});
}
