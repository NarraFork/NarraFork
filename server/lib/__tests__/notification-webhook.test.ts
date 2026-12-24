import { describe, expect, test } from "bun:test";
import type { AppError } from "../errors";
import { assertNotificationWebhook } from "../notification-webhook";

function refusal(webhook: string, role: "admin" | "user" = "user"): string | undefined {
	try {
		assertNotificationWebhook(webhook, { role });
	} catch (error) {
		return (error as AppError).messageCode;
	}
	return undefined;
}

describe("assertNotificationWebhook", () => {
	test("accepts public https addresses for everyone", () => {
		for (const webhook of [
			"https://oapi.dingtalk.com/robot/send?access_token=token",
			"https://open.feishu.cn/open-apis/bot/v2/hook/token",
			"https://203.0.113.10/hook",
			"https://[2001:db8::1]/hook",
			"https://0.example.com/hook",
		]) {
			expect(refusal(webhook)).toBeUndefined();
			expect(refusal(webhook, "admin")).toBeUndefined();
		}
	});

	test("requires a complete https address from everyone", () => {
		for (const webhook of [
			"http://oapi.dingtalk.com/robot/send",
			"oapi.dingtalk.com/robot/send",
			"file:///tmp/hook",
			"https://",
			"********3456",
		]) {
			expect(refusal(webhook)).toBe("NOTIFICATION_WEBHOOK_HTTPS_REQUIRED");
			expect(refusal(webhook, "admin")).toBe("NOTIFICATION_WEBHOOK_HTTPS_REQUIRED");
		}
	});

	test("leaves local addresses to administrators", () => {
		for (const host of [
			"localhost",
			"localhost.",
			"relay.localhost",
			"127.0.0.1:8443",
			"127.1",
			"0x7f000001",
			"0.0.0.0",
			"10.0.0.8",
			"172.16.4.4",
			"192.168.1.20",
			"169.254.1.1",
			"100.64.0.1",
			"[::]",
			"[::1]",
			"[::ffff:127.0.0.1]",
			"[::ffff:192.168.1.20]",
			"[fe80::1]",
			"[fd00::1]",
		]) {
			expect(refusal(`https://${host}/hook`), host).toBe("NOTIFICATION_WEBHOOK_LOCAL_ADDRESS");
			expect(refusal(`https://${host}/hook`, "admin"), host).toBeUndefined();
		}
	});
});
