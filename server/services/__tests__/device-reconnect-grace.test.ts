import { afterEach, expect, test } from "bun:test";
import {
	DEVICE_RECONNECT_GRACE_MS,
	isDeviceReconnecting,
	noteDeviceLastConnectedForTests,
} from "../device-connection-service";

const deviceId = "grace-device";

afterEach(() => noteDeviceLastConnectedForTests(deviceId, undefined));

test("an offline device that dropped moments ago is reconnecting until the grace runs out", () => {
	const now = 1_000_000;
	expect(isDeviceReconnecting(deviceId, now)).toBe(false);
	noteDeviceLastConnectedForTests(deviceId, now);
	expect(isDeviceReconnecting(deviceId, now + 1_000)).toBe(true);
	expect(isDeviceReconnecting(deviceId, now + DEVICE_RECONNECT_GRACE_MS)).toBe(false);
});
