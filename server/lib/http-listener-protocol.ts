import type { TlsConfig } from "./settings/types";

/** Only the public TLS listener may opt into HTTP/2. Keep HTTP/1.1 for WebSocket upgrades. */
export function publicListenerTransport(
	config: TlsConfig | undefined,
	http2Flag: string | undefined,
) {
	if (!config?.enabled || !config.certFile || !config.keyFile) {
		return { tls: undefined, http2: false };
	}
	return {
		tls: {
			cert: Bun.file(config.certFile),
			key: Bun.file(config.keyFile),
			...(config.passphrase && { passphrase: config.passphrase }),
			...(config.caFile && { ca: Bun.file(config.caFile) }),
		},
		http2: http2Flag === "1",
	};
}
