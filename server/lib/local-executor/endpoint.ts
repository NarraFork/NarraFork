/**
 * The local executor as an execution endpoint.
 *
 * Executor connections (`server/services/device-connection-service.ts`) are
 * keyed by an endpoint id. A remote device's endpoint id is its row id; the
 * local executor uses this reserved id instead. It has no `remote_devices` row,
 * is never offered as a device to choose, and never routes agent tools, but
 * `sendRpc`, `isDeviceOnline` and the `device:status` events work for it as for
 * a device. So the session code written for remote devices
 * (`server/terminal/remote-session.ts`, `executor-session-cleanup`) runs against
 * it unchanged.
 *
 * Device ids are 21-character nanoids, so this id cannot collide with one.
 */
export const LOCAL_EXECUTOR_ENDPOINT_ID = "local-executor";

/** The deviceRef the local executor presents during the handshake. */
export const LOCAL_EXECUTOR_DEVICE_REF = "local";

export function isLocalExecutorEndpoint(endpointId: string): boolean {
	return endpointId === LOCAL_EXECUTOR_ENDPOINT_ID;
}

/**
 * Whether NarraFork uses a local executor on Windows. The executor and the
 * supervisor run there (ConPTY sessions, loopback transport, detached start),
 * but new work goes to it, and builds embed it, only once this is switched on
 * (general-executor phase 3.3).
 */
export const LOCAL_EXECUTOR_ON_WINDOWS = false;

/** Whether this machine's NarraFork uses a local executor at all. */
export function localExecutorEnabledOnPlatform(
	platform: NodeJS.Platform = process.platform,
): boolean {
	return platform !== "win32" || LOCAL_EXECUTOR_ON_WINDOWS;
}
