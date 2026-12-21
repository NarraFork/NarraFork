/**
 * Whether a device or executor call was never sent. Kept apart from the
 * connection service so the services that classify failures (local Git on the
 * local executor) need not load it.
 */
const RPC_NOT_SENT = Symbol.for("narrafork.deviceRpcNotSent");

/** Mark an error of a call refused before anything was sent to the device. */
export function markRpcNotSent<E extends Error>(error: E): E {
	(error as E & { [RPC_NOT_SENT]?: true })[RPC_NOT_SENT] = true;
	return error;
}

/**
 * Whether `error` comes from a call that was never sent (the device was offline,
 * its connection had changed, it lacked a feature, the call queue was full, or
 * the frame could not be written): the device cannot have started the work. An
 * in-flight call failed by a disconnect is not such a call, though it fails with
 * the same error class.
 */
export function wasRpcNotSent(error: unknown): boolean {
	return (
		error instanceof Error && (error as Error & { [RPC_NOT_SENT]?: true })[RPC_NOT_SENT] === true
	);
}
