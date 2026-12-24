/** Causes the settings page explains in its own words; anything else comes as `error`. */
export type GatewayConnectReason = "connecting" | "missing_credentials" | "timeout";

/** Latest connection result of one enabled platform. Platforms that are off are not listed. */
export interface GatewayPlatformStatus {
	platform: string;
	connected: boolean;
	reason?: GatewayConnectReason;
	/** Short text from the platform or the network, with configured credentials removed. */
	error?: string;
}

export interface GatewayRuntimeStatus {
	/** The gateway is on and has at least one enabled platform. */
	started: boolean;
	platforms: GatewayPlatformStatus[];
}

/** `GET /api/gateway/status`, and the result of `POST /api/gateway/reload`. */
export interface GatewayStatusResponse extends GatewayRuntimeStatus {
	/** The account whose saved configuration the gateway runs with. */
	configOwner: { id: string; username: string } | null;
}
