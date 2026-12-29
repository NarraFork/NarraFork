/**
 * Backup addresses of a custom API provider: the same service, reached under another URL.
 *
 * Adapters build each request as `${baseUrl}${path}`. When that address cannot be reached, the
 * request goes to the next one in the list, with the same key, before anything is reported as
 * failed. A backup that answered is kept for a while, then the main address is tried again.
 *
 * Only "cannot be reached" moves on (no HTTP response, or a gateway saying the server behind it
 * is away). Any other answer comes from the service itself, and would be the same elsewhere.
 * Providers without backup addresses pass straight through.
 */
import { connect } from "node:net";
import { logger } from "../logger";
import { resolveProxyForUrl } from "../net/proxy";
import type { ProxyOverride } from "../settings/types";
import { isUnreachableError, isUnreachableStatus } from "../sourcing/source-outage";

/** How long the address that answered is used without looking at the others. */
export const ADDRESS_KEEP_MS = 10 * 60_000;
/** A blocked host often swallows packets instead of refusing; do not wait minutes for it. */
const CONNECT_CHECK_MS = 5_000;

export interface AddressedProvider {
	baseUrl?: string;
	backupBaseUrls?: string[];
	proxy?: ProxyOverride;
}
type Send = (url: string, init?: RequestInit) => Promise<Response>;

/** Address list → the one that last answered, and since when it has been in use. */
const inUse = new Map<string, { url: string; since: number }>();

export function providerAddresses(config: AddressedProvider): string[] {
	const urls = [config.baseUrl ?? "", ...(config.backupBaseUrls ?? [])];
	return [...new Set(urls.map((url) => url.trim().replace(/\/+$/, "")).filter(Boolean))];
}

/** Whether a TCP connection opens in time. Sends nothing, so asking is always safe. */
function canConnect(address: string, signal?: AbortSignal | null): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	return new Promise((resolve) => {
		const { hostname, port, protocol } = new URL(address);
		const socket = connect({
			host: hostname.replace(/^\[|\]$/g, ""),
			port: Number(port) || (protocol === "http:" ? 80 : 443),
		});
		const finish = (ok: boolean) => {
			signal?.removeEventListener("abort", onAbort);
			socket.destroy();
			resolve(ok);
		};
		const onAbort = () => finish(false);
		socket.setTimeout(CONNECT_CHECK_MS, () => finish(false));
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function fetchWithBackupAddresses<T extends string | URL | Request>(
	config: AddressedProvider,
	input: T,
	init: RequestInit | undefined,
	send: (input: T | string, init?: RequestInit) => Promise<Response>,
): Promise<Response> {
	const addresses = config.backupBaseUrls?.length ? providerAddresses(config) : [];
	const main = addresses[0];
	const url = input instanceof Request ? "" : String(input);
	if (
		addresses.length < 2 ||
		!(url.startsWith(`${main}/`) || url.startsWith(`${main}?`)) ||
		// A stream can be read once, so it cannot be sent again.
		init?.body instanceof ReadableStream
	)
		return send(input, init);
	return sendToFirstReachable(addresses, config.proxy, url.slice(main.length), init, send);
}

async function sendToFirstReachable(
	addresses: string[],
	proxy: ProxyOverride | undefined,
	path: string,
	init: RequestInit | undefined,
	send: Send,
): Promise<Response> {
	const key = addresses.join("\n");
	const known = inUse.get(key);
	const kept = known && Date.now() - known.since < ADDRESS_KEEP_MS ? known.url : undefined;
	const order = kept ? [kept, ...addresses.filter((it) => it !== kept)] : addresses;

	for (const [index, address] of order.entries()) {
		// The last one always gets the request, so a failure is reported as it really is.
		const last = index === order.length - 1;
		const target = `${address}${path}`;
		if (!last && address !== kept && !resolveProxyForUrl(target, proxy)) {
			if (!(await canConnect(address, init?.signal))) {
				init?.signal?.throwIfAborted();
				continue;
			}
		}
		let response: Response;
		try {
			response = await send(target, init);
		} catch (err) {
			if (last || init?.signal?.aborted || !isUnreachableError(err)) throw err;
			continue;
		}
		if (isUnreachableStatus(response.status)) {
			if (last) return response;
			void response.body?.cancel().catch(() => {});
			continue;
		}
		if (address !== kept) {
			inUse.set(key, { url: address, since: Date.now() });
			if (address !== (known?.url ?? addresses[0]))
				logger.warn("Model provider answers at another address", {
					from: new URL(known?.url ?? addresses[0]).host,
					to: new URL(address).host,
				});
		}
		return response;
	}
	throw new Error("No provider address to send to");
}

export function __resetProviderAddressesForTests(): void {
	inUse.clear();
}
