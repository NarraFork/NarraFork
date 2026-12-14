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
import type { ExecutionBackend } from "./backend";
import { resolveBackendPath } from "./path-resolve";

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
