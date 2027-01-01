// Derived from Penro Loop v1.2.1 (via dsh-live-compact v1.4.3) by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see licenses/extra/penro-loop.txt. Adapted for NarraFork Live Compact.
import { DEFAULT_ACTIVE_WORK_HYSTERESIS, type PenroPreset } from "./priors";

/** [uncachedIn, cachedIn, output] per 1M tokens, USD. */
export type PriceRates = readonly [number, number, number];

export interface CostCard {
	input?: number;
	cacheRead?: number;
	output?: number;
}

export interface BillingRoute {
	model?: string;
	provider?: string;
	baseUrl?: string;
	baseURL?: string;
	endpoint?: string;
	url?: string;
	billingMode?: string;
	cost?: CostCard;
	priceRates?: PriceRates;
	explicitRates?: PriceRates;
	engine?: string;
	transport?: string;
	source?: string;
}

export type BillingRegime = "local" | "flat" | "known_cloud" | "unlisted_cloud";

/**
 * Built-in reference cards: standard USD per million text tokens [input, cache read, output].
 * For metered routes, host-supplied priceRates or cost take precedence.
 */
const MODEL_CATALOG: Record<string, { rates: PriceRates; pricingCliffTokens?: number }> = {
	"gpt-6.3-astra": { rates: [8, 0.4, 40] },
	"gpt-5.4": { rates: [2.5, 0.25, 15], pricingCliffTokens: 272000 },
	"glm-5.3": { rates: [1.4, 0.26, 4.4] },
	"glm-5.3-flash": { rates: [0.15, 0.03, 0.5] },
	"qwen3.8-flash": { rates: [0.15, 0.016, 0.47] },
	hy3: { rates: [0.14, 0.035, 0.58] },
	hy4: { rates: [0.834, 0.042, 2.501] },
	"step-3.7-flash": { rates: [0.2, 0.04, 1.15] },
	"claude-opus-4-6": { rates: [5, 0.5, 25] },
	"claude-opus-4-7": { rates: [5, 0.5, 25] },
	"gpt-5.4-mini": { rates: [0.75, 0.075, 4.5] },
	"gpt-4.1-mini": { rates: [0.4, 0.1, 1.6] },
	"gpt-4o": { rates: [2.5, 1.25, 10] },
	"claude-sonnet-4-5": { rates: [3, 0.3, 15] },
	"claude-sonnet-4-6": { rates: [3, 0.3, 15] },
	"gemini-helium": { rates: [1.25, 0.125, 10] },
	"gemini-pro-orchestrator-neon": { rates: [1.25, 0.125, 10] },
	"gemini-4-pro": { rates: [1.25, 0.125, 10] },
	"gemini-4-flash": { rates: [0.3, 0.03, 2.5] },
	"gemini-2.5-flash-lite": { rates: [0.1, 0.01, 0.4] },
	"gemini-2.5-flash": { rates: [0.3, 0.03, 2.5] },
	"gemini-2.5-pro": { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
	"deepseek-flash": { rates: [0.15, 0.003, 0.6] },
	"deepseek-v4-flash": { rates: [0.15, 0.003, 0.6] },
	"deepseek-v4.1-flash": { rates: [0.15, 0.003, 0.6] },
	"deepseek-v4-pro": { rates: [0.66, 0.022, 1.98] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
	/-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

export function normalizeModelId(model?: string): string {
	const bare = model?.toLowerCase().split("/").at(-1) ?? "";
	if (!bare || Object.hasOwn(MODEL_CATALOG, bare)) return bare;
	return bare.replace(SNAPSHOT_SUFFIX, "");
}

export function resolvePricingCliff(model?: string): number | undefined {
	const key = normalizeModelId(model);
	return Object.hasOwn(MODEL_CATALOG, key) ? MODEL_CATALOG[key].pricingCliffTokens : undefined;
}

export const LOCAL_COMPUTE_RATES: PriceRates = Object.freeze([10, 1, 25]);
export const UNLISTED_CLOUD_RATES: PriceRates = Object.freeze([1, 0.05, 5]);

const LOCAL_PROVIDERS = new Set([
	"ollama",
	"lmstudio",
	"lm-studio",
	"vllm",
	"llama.cpp",
	"llamacpp",
	"mlx",
	"sglang",
	"localai",
	"jan",
	"koboldcpp",
	"exo",
	"tabby",
	"strata",
	"local",
]);

export function isLocalProviderId(provider?: string): boolean {
	return typeof provider === "string" && LOCAL_PROVIDERS.has(provider.trim().toLowerCase());
}

export function hostOf(baseURL?: string): string {
	const raw = String(baseURL || "").trim();
	if (!raw) return "";
	try {
		// A bare IPv6 literal needs brackets before URL can canonicalize it.
		const address = /^[\da-f]*:[\da-f]*:[\da-f:.]+$/i.test(raw) ? `[${raw}]` : raw;
		const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${address}`;
		return new URL(withScheme).hostname.replace(/^\[|\]$/g, "").toLowerCase();
	} catch {
		return "";
	}
}

function ipv4Parts(host: string): number[] | null {
	const parts = host.split(".").map((part) => Number(part));
	if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255))
		return null;
	return parts;
}

function ipv4Mapped(host: string): string {
	const dotted = host.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
	if (dotted) return dotted[1];
	const hex = host.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
	if (!hex) return "";
	const hi = Number.parseInt(hex[1], 16);
	const lo = Number.parseInt(hex[2], 16);
	return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function isLocalIPv6(host: string): boolean {
	const mapped = ipv4Mapped(host);
	if (mapped) return isLocalHost(mapped);
	const first = Number.parseInt(host.split(":")[0] || "0", 16);
	if (!Number.isFinite(first)) return false;
	if ((first & 0xfe00) === 0xfc00) return true;
	if ((first & 0xffc0) === 0xfe80) return true;
	return false;
}

export function isLocalHost(host?: string): boolean {
	const name = String(host || "").toLowerCase();
	if (!name || name === "localhost" || name.endsWith(".local") || name === "::1") return true;
	if (name.includes(":")) return isLocalIPv6(name);
	const parts = ipv4Parts(name);
	if (!parts) return false;
	const [a, b] = parts;
	if (a === 127 || a === 10 || (a === 169 && b === 254)) return true;
	if (a === 192 && b === 168) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 100 && b >= 64 && b <= 127) return true;
	return false;
}

function isLocalEngineEndpoint(raw: string, host: string): boolean {
	return /^(?:unix|socket):/i.test(raw) || isLocalProviderId(host);
}

function endpointTransport(baseUrl?: string): "local" | "address" | undefined {
	const raw = String(baseUrl || "").trim();
	if (!raw) return;
	// A bridge URI describes its transport, not the model's HTTP endpoint.
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && !/^(?:https?|unix|socket):/i.test(raw)) return;
	const host = hostOf(raw).replace(/\.$/, "");
	if (isLocalEngineEndpoint(raw, host)) return "local";
	if (host && isLocalHost(host)) return "address";
	return;
}

export function isLocalEndpointUrl(baseUrl?: string): boolean {
	return !!endpointTransport(baseUrl);
}

// Keep the strength of the hint across preset refreshes without storing URLs.
export function localTransport(route: BillingRoute): "local" | "address" | undefined {
	const local = route.engine === "local";
	if (
		route.transport === "local" ||
		(local && route.source !== "address" && route.source !== "unknown")
	)
		return "local";
	let address = local || route.transport === "address";
	for (const url of [route.baseUrl, route.baseURL, route.endpoint, route.url]) {
		if (!url) continue;
		const kind = endpointTransport(url);
		if (kind === "local") return kind;
		if (kind === "address") address = true;
	}
	if (address) return "address";
	return;
}

export function isZeroCostCard(cost?: CostCard): boolean {
	return !!cost && cost.input === 0 && cost.output === 0 && (cost.cacheRead ?? 0) === 0;
}

function referenceCard(model?: string): { rates: PriceRates; pricingCliffTokens?: number } | undefined {
	const key = normalizeModelId(model);
	if (Object.hasOwn(MODEL_CATALOG, key)) return MODEL_CATALOG[key];
	if (/^deepseek-v4\b/.test(key))
		return MODEL_CATALOG[/\bflash\b/.test(key) ? "deepseek-v4-flash" : "deepseek-v4-pro"];
	if (/^gemini-4-./.test(key))
		return MODEL_CATALOG[key.includes("flash") ? "gemini-4-flash" : "gemini-4-pro"];
	if (/^(?:tencent-)?hy4\b/.test(key)) return MODEL_CATALOG.hy4;
	return;
}

const positiveRates = (p: unknown): p is PriceRates =>
	Array.isArray(p) &&
	p.length === 3 &&
	Number.isFinite(p[0]) &&
	Number.isFinite(p[1]) &&
	Number.isFinite(p[2]) &&
	p[0] > 0 &&
	p[0] >= p[1] &&
	p[1] >= 0 &&
	p[2] >= 0;

const zeroRates = (p: unknown): boolean =>
	Array.isArray(p) && p.length === 3 && p[0] === 0 && p[1] === 0 && p[2] === 0;

const validHostCost = (cost?: CostCard): boolean =>
	!isZeroCostCard(cost) && positiveRates([cost?.input, cost?.cacheRead, cost?.output]);

export function resolveBillingRegime(
	route: BillingRoute = {},
	sources: readonly (BillingRoute | undefined)[] = [],
): BillingRegime {
	const { billingMode, cost, model, explicitRates = route.priceRates } = route;
	if (billingMode === "local" || billingMode === "free") return "local";
	if (billingMode === "flat" || billingMode === "subscription") return "flat";
	const hasPositiveTariff =
		(!isZeroCostCard(cost) && Number.isFinite(cost?.input) && (cost?.input ?? 0) > 0) ||
		positiveRates(explicitRates);
	if (billingMode !== "metered") {
		for (const source of [route, ...sources]) {
			if (!source) continue;
			if (
				isLocalProviderId(source.provider) ||
				isZeroCostCard(source.cost) ||
				zeroRates(source.priceRates) ||
				zeroRates(source.explicitRates)
			)
				return "local";
			const transport = localTransport(source);
			if (transport === "local" || (transport === "address" && !hasPositiveTariff)) return "local";
		}
	}
	return validHostCost(cost) || positiveRates(explicitRates) || referenceCard(model)
		? "known_cloud"
		: "unlisted_cloud";
}

export function resolvePriceRates(
	model: string | undefined,
	explicit?: PriceRates,
	cost?: CostCard,
	options: BillingRoute & { regime?: BillingRegime } = {},
): PriceRates {
	const regime =
		options.regime ??
		resolveBillingRegime({ ...options, model, explicitRates: explicit, cost });
	if (regime === "local" || regime === "flat") return [...LOCAL_COMPUTE_RATES] as PriceRates;
	const card = referenceCard(model);
	const ratio = card ? card.rates[1] / card.rates[0] : 0.05;
	const priced = ([input, cached, output]: PriceRates): PriceRates => [
		input,
		cached || ratio * input,
		output,
	];
	if (explicit != null && !zeroRates(explicit)) {
		if (!positiveRates(explicit)) throw Error("Invalid priceRates");
		return priced(explicit);
	}
	if (cost) {
		const host: [number, number | undefined, number | undefined] = [
			cost.input ?? 0,
			cost.cacheRead,
			cost.output,
		];
		if (positiveRates(host)) return priced(host as PriceRates);
	}
	return [...(card?.rates ?? UNLISTED_CLOUD_RATES)] as PriceRates;
}

export function resolveModelConservatism(
	model: string | undefined,
	override: "auto" | "light" | "standard" | number = "auto",
	preset?: PenroPreset,
	hysteresis?: number,
	{ regime, uncachedObserved }: { regime?: BillingRegime; uncachedObserved?: boolean } = {},
): { lambda: number; activeWorkHysteresis: number; fidelityContract: boolean } {
	if (regime === "unlisted_cloud" && override === "auto" && preset !== "paper-v1") {
		return {
			lambda: uncachedObserved ? 3 : 2,
			activeWorkHysteresis: hysteresis ?? 2,
			fidelityContract: true,
		};
	}
	const light =
		override === "light" ||
		(override === "auto" &&
			(/\b(?:flash|lite|mini|haiku|nano|small)\b/i.test(model ?? "") ||
				(/deepseek/i.test(model ?? "") && /flash/i.test(model ?? ""))));
	const lambda = Number.isFinite(override) && (override as number) > 0 ? (override as number) : light ? 2 : 1;
	return {
		lambda,
		activeWorkHysteresis: hysteresis ?? DEFAULT_ACTIVE_WORK_HYSTERESIS,
		fidelityContract: light || lambda >= 2,
	};
}
