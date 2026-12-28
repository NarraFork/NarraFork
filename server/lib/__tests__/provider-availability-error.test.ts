import { describe, expect, test } from "bun:test";
import { serializeCatalogErrorMessage } from "@shared/error-catalog";
import { ProviderRegistryError } from "../../services/plugin-provider-registry";
import { resolveProviderAndModel } from "../agent/provider";
import {
	isProviderUnavailableError,
	isStoredProviderUnavailableError,
} from "../provider-availability-error";
import { DefaultModelNotConfiguredError } from "../settings/provider";

describe("isProviderUnavailableError", () => {
	test("matches every resolver error that means the model reference is unusable", () => {
		// These three strings are produced verbatim by resolveProviderAndModel().
		expect(
			isProviderUnavailableError(
				new Error(
					'Provider "cun" is not configured. Please check your provider settings or choose a different model.',
				),
			),
		).toBe(true);
		expect(
			isProviderUnavailableError(
				new Error(
					"Provider is not available. Please check your provider connection and try again.",
				),
			),
		).toBe(true);
		expect(
			isProviderUnavailableError(
				new Error("Provider is disabled. Please choose a different model or enable it."),
			),
		).toBe(true);
	});

	test("matches an unconfigured default model, which retrying cannot fix", () => {
		// Matched by `name`, so this must hold even though the wording carries no
		// "not configured"/"is disabled" phrase that the string checks would catch.
		// The cost of missing it is silent: withSummaryRetry() treats anything it
		// does not recognize as transient, so an unconfigured default model was
		// retried with backoff for minutes and surfaced as a hang rather than as
		// "no default model is configured".
		const err = new Error("No default model is configured. Set agent.defaultModel in settings.");
		err.name = "DefaultModelNotConfiguredError";
		expect(isProviderUnavailableError(err)).toBe(true);
	});

	test("matches plugin provider registry errors by code, not wording", () => {
		const unavailable = new ProviderRegistryError(
			"PROVIDER_UNAVAILABLE",
			"Provider plug is unavailable: runtime-crash",
		);
		expect(isProviderUnavailableError(unavailable)).toBe(true);
		expect(
			isProviderUnavailableError(
				new ProviderRegistryError("PROVIDER_NOT_FOUND", "Provider is not registered: plug"),
			),
		).toBe(true);
		// A catalog miss is a bad model id, handled elsewhere; not a provider outage.
		expect(
			isProviderUnavailableError(new ProviderRegistryError("MODEL_NOT_FOUND", "Model x missing")),
		).toBe(false);
	});

	test("does not claim transient upstream failures, which must be retried instead", () => {
		expect(isProviderUnavailableError(new Error("429 Too Many Requests"))).toBe(false);
		expect(isProviderUnavailableError(new Error("Overloaded"))).toBe(false);
		expect(isProviderUnavailableError(new Error("fetch failed: ECONNRESET"))).toBe(false);
		expect(isProviderUnavailableError(new Error("Continuation claim was lost"))).toBe(false);
	});

	test("accepts a bare string reason, since rejections are not always Errors", () => {
		expect(isProviderUnavailableError('Provider "x" is not configured.')).toBe(true);
		expect(isProviderUnavailableError("socket hang up")).toBe(false);
	});

	test("ignores values that carry no message", () => {
		expect(isProviderUnavailableError(undefined)).toBe(false);
		expect(isProviderUnavailableError(null)).toBe(false);
		expect(isProviderUnavailableError({ code: "not configured" })).toBe(false);
	});
});

describe("isStoredProviderUnavailableError", () => {
	test("recognizes what a failed run stores for an unusable provider", () => {
		const thrown: unknown[] = [
			new DefaultModelNotConfiguredError(),
			new ProviderRegistryError("PROVIDER_UNAVAILABLE", "Provider x is unavailable: runtime-crash"),
			new Error('OpenAI API key not configured for provider "x".'),
		];
		try {
			resolveProviderAndModel("deleted-provider:m1");
		} catch (error) {
			thrown.push(error);
		}
		expect(thrown).toHaveLength(4);
		for (const error of thrown) {
			expect(isStoredProviderUnavailableError(serializeCatalogErrorMessage(error))).toBe(true);
			expect(isStoredProviderUnavailableError(String(error))).toBe(true);
		}
	});

	test("does not claim other failures that merely sound similar", () => {
		for (const message of [
			"404 The requested model is not available in your region.",
			'MCP server "files" is not configured',
			"Plugin is disabled",
			"Device abc is not available to this narrator",
			'400 {"error":"Provider \\"x\\" is not configured. Contact support"}',
			'{"type":"catalog_error","error":"busy","messageCode":"DB_BUSY"}',
			"{not json",
			"",
			null,
		])
			expect(isStoredProviderUnavailableError(message)).toBe(false);
	});
});
