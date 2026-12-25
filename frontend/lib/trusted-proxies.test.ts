import { describe, expect, test } from "bun:test";
import { isValidTrustedProxyCidr } from "../../server/lib/client-ip";
import { parseTrustedProxies } from "./trusted-proxies";

const VALID = [
	"127.0.0.0/8",
	"::1/128",
	"172.18.0.2",
	"10.0.0.0/24",
	"0.0.0.0/0",
	"2001:db8::/32",
	"2001:DB8::5",
	"fd00::/8",
	"::/0",
	"::ffff:10.0.0.1",
	"::ffff:10.0.0.1/32",
];
const INVALID = [
	"not-an-ip",
	"10.0.0",
	"10.0.0.256",
	"10.0.0.01",
	"10.0.0.0/33",
	"10.0.0.0/",
	"10.0.0.0/8/8",
	"10.0.0.0/-1",
	"10.0.0.0/1e1",
	"10.0.0.0/0x8",
	"2001:db8::/129",
	"2001:db8:::1",
	"::ffff:10.0.0.1/104",
	"proxy.example.com",
	"10.0.0.1, 10.0.0.2",
];

describe("parseTrustedProxies", () => {
	test("reads one entry per line and ignores blank lines", () => {
		expect(parseTrustedProxies(" 127.0.0.0/8 \n\n172.18.0.2\r\n")).toEqual({
			entries: ["127.0.0.0/8", "172.18.0.2"],
			invalid: [],
			everything: [],
		});
	});

	test("agrees with the server's check", () => {
		expect(parseTrustedProxies(VALID.join("\n")).invalid).toEqual([]);
		expect(VALID.filter((entry) => !isValidTrustedProxyCidr(entry))).toEqual([]);
		expect(parseTrustedProxies(INVALID.join("\n")).invalid).toEqual(INVALID);
		expect(INVALID.filter(isValidTrustedProxyCidr)).toEqual([]);
	});

	test("points out ranges that cover every address", () => {
		expect(parseTrustedProxies(VALID.join("\n")).everything).toEqual(["0.0.0.0/0", "::/0"]);
	});
});
