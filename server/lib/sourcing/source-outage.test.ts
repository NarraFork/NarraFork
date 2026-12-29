import { afterEach, describe, expect, test } from "bun:test";
import { autoSourceFacts } from "../agent/auto-route-signals";
import { fetchWithNetworkDiagnostics } from "../agent/diagnostic-fetch";
import { NonJsonResponseError } from "../agent/response-body";
import { ApiError } from "../agent/types";
import {
	autoRoutingSources,
	isAutoSourceAvailable,
	registerAutoSourceProbe,
	resolveAutoSourceAfterFailure,
	resolveEffectiveModel,
	settings,
} from "../settings";
import {
	__resetSourceOutagesForTests,
	isSourceOut,
	noteSourceFailure,
	noteSourceReached,
	OUTAGE_SKIP_MS,
	unreachableScope,
} from "./source-outage";

const saved = structuredClone(settings);
afterEach(() => {
	__resetSourceOutagesForTests();
	registerAutoSourceProbe(null);
	Object.assign(settings, structuredClone(saved));
});

const refused = Object.assign(new Error("refused"), {
	name: "NetworkRequestError",
	category: "connection_refused",
});
const t0 = 1_000_000;

describe("unreachable sources", () => {
	test("tells an unreachable source from one that answered", async () => {
		const failure = await fetchWithNetworkDiagnostics("http://127.0.0.1:9/v1").catch((e) => e);
		expect(unreachableScope(failure)).toBe("source");
		expect(unreachableScope(new Error("wrapped", { cause: failure }))).toBe("source");
		expect(unreachableScope(new ApiError(502, "Bad gateway"))).toBe("model");
		for (const status of [400, 401, 429, 500, 503, 529])
			expect(unreachableScope(new ApiError(status, "answered"))).toBeNull();
		// A web page where JSON was expected: the class says 502, the server said 200.
		const page = new NonJsonResponseError({ label: "models", status: 200, bodyText: "<html>" });
		expect(unreachableScope(page)).toBeNull();
		expect(
			unreachableScope(
				Object.assign(new Error(), { name: "NetworkRequestError", category: "aborted" }),
			),
		).toBeNull();
		expect(unreachableScope(new Error("stream cut half way"))).toBeNull();
	});

	test("three failures in a row set it aside for a while", () => {
		noteSourceFailure("relay", "relay:m", refused, t0);
		noteSourceFailure("relay", "relay:m", refused, t0 + 5_000);
		expect(isSourceOut("relay", "relay:m", t0 + 5_000)).toBe(false);
		noteSourceFailure("relay", "relay:m", refused, t0 + 15_000);
		expect(isSourceOut("relay", "relay:other", t0 + 15_000)).toBe(true);
		expect(isSourceOut("other", "other:m", t0 + 15_000)).toBe(false);
		// Then it may be tried again, and one more failure is enough to skip it again.
		const later = t0 + 15_000 + OUTAGE_SKIP_MS;
		expect(isSourceOut("relay", "relay:m", later)).toBe(false);
		noteSourceFailure("relay", "relay:m", refused, later);
		expect(isSourceOut("relay", "relay:m", later)).toBe(true);
		noteSourceReached("relay", "relay:m");
		expect(isSourceOut("relay", "relay:m", later)).toBe(false);
	});

	test("many sessions failing in one instant are one blip", () => {
		for (let i = 0; i < 10; i++) noteSourceFailure("relay", "relay:m", refused, t0 + i);
		expect(isSourceOut("relay", "relay:m", t0 + 10)).toBe(false);
	});

	test("an address that does not exist counts at once", () => {
		const unknown = Object.assign(new Error(), {
			name: "NetworkRequestError",
			category: "dns",
			code: "ENOTFOUND",
		});
		noteSourceFailure("relay", "relay:m", unknown, t0);
		expect(isSourceOut("relay", "relay:m", t0)).toBe(true);
	});

	test("a gateway error only sets aside that model; any other answer ends the streak", () => {
		const gateway = new ApiError(504, "Gateway timeout");
		for (const at of [0, 5_000, 15_000]) noteSourceFailure("relay", "relay:m", gateway, t0 + at);
		expect(isSourceOut("relay", "relay:m", t0 + 15_000)).toBe(true);
		expect(isSourceOut("relay", "relay:other", t0 + 15_000)).toBe(false);
		noteSourceFailure("relay", "relay:m", new ApiError(429, "Slow down"), t0 + 16_000);
		expect(isSourceOut("relay", "relay:m", t0 + 16_000)).toBe(false);
	});

	test("auto routing leaves it, and stays when nothing else can serve", () => {
		settings.customApiProviders = ["down", "spare"].map((prefix) => ({
			id: prefix,
			name: prefix,
			prefix,
			apiKey: "k",
			baseUrl: `https://${prefix}.example/v1`,
			defaultModel: "gpt-5.5",
			protocol: "openai-responses",
		}));
		settings.agent = {
			...settings.agent,
			customModels: ["down", "spare"].map((prefix) => ({
				value: `${prefix}:gpt-5.5`,
				label: "gpt-5.5",
				provider: prefix,
			})),
		};
		registerAutoSourceProbe((prefix, value) => autoSourceFacts(prefix, Date.now(), value));
		const first = resolveEffectiveModel("auto:gpt-5.5", "down:gpt-5.5");
		expect(first).toBe("down:gpt-5.5");
		const now = Date.now();
		for (const ago of [15_000, 10_000, 0]) noteSourceFailure("down", first, refused, now - ago);
		expect(isAutoSourceAvailable(first)).toBe(false);
		expect(resolveEffectiveModel("auto:gpt-5.5", first)).toBe("spare:gpt-5.5");
		expect(resolveAutoSourceAfterFailure("auto:gpt-5.5", first)).toBe("spare:gpt-5.5");
		// The menu still offers it: only automatic routing goes elsewhere.
		expect(autoRoutingSources("gpt-5.5").find((it) => it.value === first)).toMatchObject({
			available: true,
			unreachable: true,
		});
		// A session that names the source stays on it.
		expect(resolveEffectiveModel("down:gpt-5.5")).toBe("down:gpt-5.5");
		for (const ago of [15_000, 10_000, 0])
			noteSourceFailure("spare", "spare:gpt-5.5", refused, now - ago);
		expect(resolveEffectiveModel("auto:gpt-5.5", first)).toBe(first);
	});
});
