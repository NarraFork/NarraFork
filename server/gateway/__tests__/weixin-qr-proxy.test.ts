import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { pollQrStatus, startQrLogin } from "../platforms/weixin-qr-login";

const proxies: unknown[] = [];
let status = "wait";
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
	url: string,
	init?: BunFetchRequestInit,
) => {
	proxies.push(init?.proxy);
	return Response.json(
		url.includes("get_bot_qrcode") ? { qrcode: "token", qrcode_img_content: "url" } : { status },
	);
}) as unknown as typeof fetch);
afterAll(() => fetchSpy.mockRestore());
beforeEach(() => {
	proxies.length = 0;
	status = "wait";
});

test("the whole QR login goes through the proxy chosen on the card", async () => {
	const session = await startQrLogin({ mode: "custom", url: "http://127.0.0.1:3128" });
	await pollQrStatus(session);
	status = "expired"; // fetches a new code as well
	await pollQrStatus(session);
	expect(proxies).toEqual(Array(4).fill("http://127.0.0.1:3128/"));
});
