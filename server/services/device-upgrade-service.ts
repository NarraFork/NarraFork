/**
 * Upgrading a device's executor from the settings page.
 *
 * NarraFork sends the program to the device over the connection they already have
 * (`executor.upgrade*`), so it works behind NAT and for devices NarraFork dials, and the
 * device needs no address or credential for this. The executor checks the program and
 * switches to it itself, keeping its sessions; see executor/cmd/narrafork-executor/upgrade.go.
 * A device that cannot do that says why, and its owner re-runs the install command.
 *
 * The upgrade is a background job kept in memory: it lasts seconds to minutes, and after a
 * NarraFork restart the version the device reports says all there is to know.
 */
import { type FileHandle, open } from "node:fs/promises";
import { isExecutorPlatform, isExecutorUpgradeAvailable } from "@shared/executor";
import {
	EXECUTOR_UPGRADE_BLOCKERS,
	EXECUTOR_UPGRADE_FEATURE,
	type ExecutorUpgradeBeginResult,
	type ExecutorUpgradeBlocker,
	type ExecutorUpgradeCommitResult,
} from "@shared/executor-protocol";
import { wasRpcNotSent } from "../lib/device-rpc-not-sent";
import { ValidationError } from "../lib/errors";
import {
	ensureExecutorBinary,
	type ExecutorArtifactBinding,
	freezeExecutorArtifact,
	getExecutorManifest,
} from "../lib/executor-binaries";
import { ensureExecutorGzip } from "../lib/executor-binary-gzip";
import { logger } from "../lib/logger";
import {
	DeviceOfflineError,
	DeviceRpcTimeoutError,
	getConnectedDeviceHello,
	hasDeviceProtocolFeature,
	sendRpc,
} from "./device-connection-service";

/** Raw bytes per call: small enough for a slow link to finish one within the RPC timeout. */
const CHUNK_BYTES = 512 * 1024;
/** The device checks the program and freezes its sessions before it answers. */
const COMMIT_TIMEOUT_MS = 60_000;
/** Dialing back after the switch; a direct connection is redialed with backoff. */
const RECONNECT_TIMEOUT_MS = 90_000;
const RECONNECT_POLL_MS = 500;

export interface DeviceUpgrade {
	/**
	 * `queued`: a Windows device switches once the sessions left from its previous upgrade
	 * have ended.
	 */
	status: "running" | "queued" | "succeeded" | "failed";
	/** What is being done, or was when it failed. */
	step: "download" | "send" | "switch";
	version: string;
	sentBytes: number;
	totalBytes: number;
	error?: string;
}

/** Why the install command has to be run on the device instead. */
export type DeviceUpgradeBlocker = ExecutorUpgradeBlocker | "executor_too_old";

export type StartDeviceUpgradeResult =
	| { started: true; upgrade: DeviceUpgrade }
	| { started: false; blocker: DeviceUpgradeBlocker; detail?: string };

const upgrades = new Map<string, DeviceUpgrade>();

/** The latest upgrade of this device since NarraFork started, if any. */
export function getDeviceUpgrade(deviceId: string): DeviceUpgrade | null {
	const upgrade = upgrades.get(deviceId);
	if (!upgrade) return null;
	if (upgrade.status === "queued" && runsVersion(deviceId, upgrade.version)) {
		upgrade.status = "succeeded";
	}
	return { ...upgrade };
}

export function resetDeviceUpgradesForTests(): void {
	upgrades.clear();
}

function runsVersion(deviceId: string, version: string): boolean {
	return getConnectedDeviceHello(deviceId)?.agentVersion === version;
}

/**
 * Start upgrading a device to the executor release this NarraFork is built for. Returns once
 * the device agreed (the rest runs in the background, see {@link getDeviceUpgrade}) or said
 * what is in the way.
 */
export async function startDeviceUpgrade(
	deviceId: string,
	options: { reconnectTimeoutMs?: number } = {},
): Promise<StartDeviceUpgradeResult> {
	const running = upgrades.get(deviceId);
	if (running?.status === "running") return { started: true, upgrade: { ...running } };

	const hello = getConnectedDeviceHello(deviceId);
	if (!hello) throw new ValidationError("The device is offline", "DEVICE_OFFLINE");
	const manifest = await getExecutorManifest();
	if (!manifest) {
		throw new ValidationError(
			"No compatible executor release is available. Check the selected update source in settings.",
		);
	}
	if (!isExecutorUpgradeAvailable(hello.agentVersion, manifest.version)) {
		throw new ValidationError(`The device already runs executor v${hello.agentVersion}`);
	}
	if (!hasDeviceProtocolFeature(deviceId, EXECUTOR_UPGRADE_FEATURE)) {
		return { started: false, blocker: "executor_too_old" };
	}
	const platform = `${hello.platform.os}-${hello.platform.arch}`;
	if (!isExecutorPlatform(platform) || !manifest.platforms[platform]) {
		throw new ValidationError(
			`Executor v${manifest.version} does not publish a build for ${platform}`,
		);
	}
	const artifact = freezeExecutorArtifact(manifest, platform);

	const upgrade: DeviceUpgrade = {
		status: "running",
		step: "download",
		version: artifact.version,
		sentBytes: 0,
		totalBytes: 0,
	};
	// Registered before the first await below, so a second click joins this upgrade.
	const previous = upgrades.get(deviceId);
	upgrades.set(deviceId, upgrade);
	const putBack = () => {
		if (previous) upgrades.set(deviceId, previous);
		else upgrades.delete(deviceId);
	};
	try {
		const begun = await begin(deviceId, artifact);
		if (!begun.ready) {
			putBack();
			return {
				started: false,
				blocker: knownBlocker(begun.blocker),
				...(begun.detail ? { detail: begun.detail } : {}),
			};
		}
	} catch (error) {
		putBack();
		throw error;
	}
	void run(deviceId, artifact, upgrade, options.reconnectTimeoutMs ?? RECONNECT_TIMEOUT_MS);
	return { started: true, upgrade: { ...upgrade } };
}

function begin(
	deviceId: string,
	artifact: ExecutorArtifactBinding,
): Promise<ExecutorUpgradeBeginResult> {
	return sendRpc(deviceId, "executor.upgradeBegin", {
		version: artifact.version,
		sha256: artifact.sha256,
		size: artifact.size,
	}) as Promise<ExecutorUpgradeBeginResult>;
}

/** A newer executor may name a blocker this build does not know; its detail still says why. */
function knownBlocker(blocker: string | undefined): ExecutorUpgradeBlocker {
	return EXECUTOR_UPGRADE_BLOCKERS.find((known) => known === blocker) ?? "no_handover";
}

async function run(
	deviceId: string,
	artifact: ExecutorArtifactBinding,
	upgrade: DeviceUpgrade,
	reconnectTimeoutMs: number,
): Promise<void> {
	const from = getConnectedDeviceHello(deviceId)?.agentVersion;
	try {
		const binary = await ensureExecutorBinary(artifact.platform, { binding: artifact });
		const packed = await ensureExecutorGzip(binary.path, binary.sha256);
		upgrade.step = "send";
		upgrade.totalBytes = packed?.size ?? binary.size;
		await sendProgram(deviceId, packed?.path ?? binary.path, artifact.sha256, upgrade);

		upgrade.step = "switch";
		const queued = await commit(deviceId, artifact.sha256, packed !== null);
		if (queued) {
			upgrade.status = "queued";
		} else {
			await waitForVersion(deviceId, artifact.version, reconnectTimeoutMs);
			upgrade.status = "succeeded";
		}
		logger.info("Device executor upgraded over its connection", {
			deviceId,
			from,
			to: artifact.version,
			queued,
		});
	} catch (error) {
		upgrade.status = "failed";
		upgrade.error = error instanceof Error ? error.message : String(error);
		logger.warn("Upgrading a device's executor failed", {
			deviceId,
			from,
			to: artifact.version,
			step: upgrade.step,
			error: upgrade.error,
		});
	}
}

async function sendProgram(
	deviceId: string,
	path: string,
	sha256: string,
	upgrade: DeviceUpgrade,
): Promise<void> {
	const file: FileHandle = await open(path, "r");
	try {
		const buffer = Buffer.alloc(CHUNK_BYTES);
		for (;;) {
			const { bytesRead } = await file.read(buffer, 0, CHUNK_BYTES, upgrade.sentBytes);
			if (bytesRead === 0) break;
			await sendRpc(deviceId, "executor.upgradeChunk", {
				sha256,
				offset: upgrade.sentBytes,
				dataBase64: buffer.toString("base64", 0, bytesRead),
			});
			upgrade.sentBytes += bytesRead;
		}
	} finally {
		await file.close();
	}
}

/** Returns whether the switch is queued. */
async function commit(deviceId: string, sha256: string, gzip: boolean): Promise<boolean> {
	try {
		const result = (await sendRpc(
			deviceId,
			"executor.upgradeCommit",
			{ sha256, gzip },
			{ timeoutMs: COMMIT_TIMEOUT_MS },
		)) as ExecutorUpgradeCommitResult;
		return result.queued;
	} catch (error) {
		// The connection closes as the device switches, which can outrun its answer. The
		// version it reports next tells.
		const unanswered =
			error instanceof DeviceOfflineError || error instanceof DeviceRpcTimeoutError;
		if (unanswered && !wasRpcNotSent(error)) return false;
		throw error;
	}
}

async function waitForVersion(deviceId: string, version: string, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!runsVersion(deviceId, version)) {
		if (Date.now() >= deadline) {
			const now = getConnectedDeviceHello(deviceId);
			throw new Error(
				now
					? `The device is back with executor v${now.agentVersion}, not v${version}. Its executor log says why.`
					: `The device has not reconnected with executor v${version}. Check the executor service on that machine.`,
			);
		}
		await Bun.sleep(RECONNECT_POLL_MS);
	}
}
