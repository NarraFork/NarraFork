import { catalogError } from "./errors";
import { isIpLiteralHostname, isPrivateNetworkHostname } from "./public-origin";

/**
 * Does the address name this machine or its local network? Literal addresses and `localhost`
 * only, like `isPrivateNetworkHostname`: names are not resolved.
 */
function isLocalWebhookHost(hostname: string): boolean {
	const host = hostname
		.replace(/^\[|\]$/g, "")
		.replace(/\.+$/, "")
		.toLowerCase();
	if (host.endsWith(".localhost")) return true;
	// "Unspecified" addresses reach the local machine as well.
	if (host === "::" || (isIpLiteralHostname(host) && host.startsWith("0."))) return true;
	// The URL parser writes an IPv4 address inside IPv6 as two hex groups (::ffff:7f00:1).
	const embedded = /^::(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
	if (embedded) {
		const [high, low] = [Number.parseInt(embedded[1], 16), Number.parseInt(embedded[2], 16)];
		return isLocalWebhookHost(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
	}
	return isPrivateNetworkHostname(host);
}

/**
 * The one check for a DingTalk/Feishu webhook address, before it is tested or saved.
 * Delivery does not run it, so addresses saved earlier keep working.
 */
export function assertNotificationWebhook(webhook: string, user: { role: string }): void {
	const url = webhook.startsWith("https://") && URL.canParse(webhook) ? new URL(webhook) : null;
	if (!url) throw catalogError("NOTIFICATION_WEBHOOK_HTTPS_REQUIRED");
	// A relay on the local network is an administrator's decision.
	if (user.role !== "admin" && isLocalWebhookHost(url.hostname)) {
		throw catalogError("NOTIFICATION_WEBHOOK_LOCAL_ADDRESS");
	}
}
