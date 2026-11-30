/**
 * The device a session runs on, and the directory it runs in there.
 *
 * Shared by every creation surface: the HTTP create route and the scheduled-task service
 * both need this answer, and a second copy would drift on the parts that matter. The
 * device must be one the caller can already see (and online), and a remote directory must
 * be checked in THAT machine's grammar by that machine's own filesystem call.
 */
import { isAbsoluteForFlavor, normalizeWorkspacePathFlavor } from "@shared/workspace-directories";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
import { resolveBackend } from "../lib/agent/execution/registry";
import { ValidationError } from "../lib/errors";
import { resolveNarratorDefaultDeviceRequest, resolveSessionDevices } from "./narrator-session";

/**
 * Which device a new session starts on.
 *
 * Only devices this caller can already see through the project axis (plus the OAuth
 * allowlist) — the same list its tools are authorized against — and a remote one has to
 * be online: creating a session on a device that cannot run anything would leave it
 * stuck from its first tool call.
 */
export async function resolveCreationDevice(
	userId: string,
	projectId: string | null | undefined,
	requested: string,
): Promise<string> {
	const devices = (await resolveSessionDevices(projectId ?? null, userId)) ?? [];
	const resolved = resolveNarratorDefaultDeviceRequest(requested, devices, { allowLocal: true });
	return resolved ?? LOCAL_DEVICE_ID;
}

/**
 * Validate a creation directory on a remote device.
 *
 * The path belongs to that machine, so it is checked in that machine's grammar and by
 * that machine's own filesystem call — resolving it here would both misjudge a Windows
 * path as relative and silently accept a directory that only exists on the server.
 * There is deliberately no fallback to the device default directory: the session would
 * then start somewhere the user did not pick.
 */
export async function resolveRemoteCreationCwd(
	deviceId: string,
	requestedCwd: string | undefined,
): Promise<string> {
	let backend: ReturnType<typeof resolveBackend>;
	try {
		backend = resolveBackend({ requested: deviceId });
	} catch {
		throw new ValidationError(`Device is offline: ${deviceId}`);
	}
	const flavor = normalizeWorkspacePathFlavor(backend.pathFlavor);
	const requested = requestedCwd?.trim();
	if (!requested)
		throw new ValidationError("Choose a working directory for the selected execution device");
	if (!isAbsoluteForFlavor(requested, flavor))
		throw new ValidationError("Working directory must be an absolute path on that device");
	const normalized = backend.paths.normalize(requested);
	let isDirectory = false;
	let resolvedPath: string | undefined;
	try {
		const stat = await backend.statFile(normalized);
		isDirectory = stat?.isDirectory === true;
		resolvedPath = stat?.resolvedPath;
	} catch (err) {
		throw new ValidationError(err instanceof Error ? err.message : String(err));
	}
	if (!isDirectory)
		throw new ValidationError("Working directory does not exist or is not accessible");
	return resolvedPath ?? normalized;
}
