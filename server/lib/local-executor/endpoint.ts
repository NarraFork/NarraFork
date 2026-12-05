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

/**
 * Windows only, during an upgrade: the previous executor, which no longer takes
 * sessions and exits once the ones it holds are done. Nothing addresses it
 * directly: calls to {@link LOCAL_EXECUTOR_ENDPOINT_ID} for a session it holds
 * are routed to it (`device-connection-service`), so the rows that record
 * those sessions keep the one local id.
 */
export const LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID = "local-executor-predecessor";

/** The deviceRef the local executor presents during the handshake. */
export const LOCAL_EXECUTOR_DEVICE_REF = "local";

export function isLocalExecutorEndpoint(endpointId: string): boolean {
	return (
		endpointId === LOCAL_EXECUTOR_ENDPOINT_ID ||
		endpointId === LOCAL_EXECUTOR_PREDECESSOR_ENDPOINT_ID
	);
}
