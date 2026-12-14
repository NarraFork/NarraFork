/**
 * Where an `Agent` subagent of a remote session runs on that device.
 *
 * A session on a remote device keeps two directories: `ToolContext.cwd` is its directory
 * on this server, and the session backend's bound `defaultCwd` is the one on the device;
 * only the latter is a base here.
 * The subagent's directory belongs to the device, so it is resolved with the device's
 * grammar, exactly as Bash's `workdir` is. Resolving it with this server's `node:path`
 * turned a Linux device's `/srv/app` into `C:/srv/app` on a Windows server.
 */
import type { ExecutionBackend, TargetPathSemantics } from "./backend";
import { LOCAL_DEVICE_ID } from "./backend";
import { resolveBackendPath, targetPathSemantics } from "./path-resolve";

export type RemoteSubagentDirectory =
	| { deviceId: string; cwd: string; pathFlavor: "posix" | "windows" }
	| { error: string };

/** Null for a local session; an error when the device directory cannot be known. */
export function resolveRemoteSubagentDirectory(
	resolveSessionBackend: () => ExecutionBackend,
	input: { defaultDeviceId?: string | null; workdir?: string },
): RemoteSubagentDirectory | null {
	let backend: ExecutionBackend;
	try {
		backend = resolveSessionBackend();
	} catch (err) {
		// A session on a remote device must never fall back to this server's directories.
		if (!input.defaultDeviceId || input.defaultDeviceId === "local") return null;
		return {
			error: `Agent error: the session's device ${input.defaultDeviceId} is not available: ${err instanceof Error ? err.message : String(err)}`,
		};
	}
	if (backend.kind !== "remote") return null;
	// Only the device's own directory is a base. The session's directory on this server
	// (`ToolContext.cwd`) would pass for a device path whenever the grammars match.
	const base = backend.defaultCwd?.trim();
	const known = base && backend.paths.isAbsolute(base) ? base : null;
	let cwd: string | null = null;
	if (input.workdir && backend.paths.isAbsolute(input.workdir))
		cwd = backend.paths.normalize(input.workdir);
	else if (known) cwd = input.workdir ? resolveBackendPath(backend, known, input.workdir) : known;
	if (!cwd)
		return {
			error: `Agent error: the working directory on device ${backend.deviceId} is unknown; pass workdir as an absolute path on that device.`,
		};
	return {
		deviceId: backend.deviceId,
		cwd,
		pathFlavor: backend.paths.flavor === "windows" ? "windows" : "posix",
	};
}

/** What an `Agent` permission decision compares on a remote session. */
export interface SubagentDecisionDirectory {
	deviceId: string;
	paths: TargetPathSemantics;
	/** The session's directory on the device; null when it is unknown. */
	base: string | null;
	/** The requested `workdir` on the device; null when it is not given or cannot be known. */
	workdir: string | null;
}

/**
 * The directories an `Agent` approval compares for a session on a remote device, resolved
 * exactly as the tool resolves them (`resolveRemoteSubagentDirectory`). `Agent` is not a
 * routed tool, so the permission layer has no frozen device context of its own, and the
 * session's server directory must not stand in for the device's. Null for a local session.
 */
export function subagentDecisionDirectory(
	resolveSessionBackend: () => ExecutionBackend,
	session: { deviceId: string; pathFlavor: "posix" | "windows" },
	workdir?: string,
): SubagentDecisionDirectory | null {
	if (session.deviceId === LOCAL_DEVICE_ID) return null;
	const input = { defaultDeviceId: session.deviceId };
	const base = resolveRemoteSubagentDirectory(resolveSessionBackend, input);
	if (base === null) return null;
	const target = workdir
		? resolveRemoteSubagentDirectory(resolveSessionBackend, { ...input, workdir })
		: null;
	return {
		deviceId: session.deviceId,
		paths: targetPathSemantics(session.pathFlavor),
		base: "error" in base ? null : base.cwd,
		workdir: target && !("error" in target) ? target.cwd : null,
	};
}
