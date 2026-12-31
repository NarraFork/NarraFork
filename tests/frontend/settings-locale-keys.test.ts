/**
 * Every entry of the `settings` namespace is used, and both languages hold the same ones.
 *
 * A key counts as used when frontend code contains it as a string literal, or when it belongs
 * to a family listed below that code builds from a template. The families name exact prefixes on
 * purpose: a short one such as `storage` would cover dead entries too.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	STORAGE_CATEGORY_KEYS,
	STORAGE_CATEGORY_PROGRESS_MESSAGE,
} from "@shared/storage-categories";
import en from "../../frontend/locales/en/settings.json";
import zh from "../../frontend/locales/zh-CN/settings.json";

const ROOT = join(import.meta.dir, "../..");

/** Families whose suffix is a value code knows elsewhere: `t(`${prefix}${value}`)`. */
const TEMPLATE_PREFIXES = [
	"card.components.",
	"card.modalities.",
	"card.tiers.",
	"card.units.",
	"catalog.editor.",
	"catalog.field.",
	"catalog.invalid.",
	"catalog.modality.",
	"catalog.origin.",
	"catalog.price.",
	"catalog.source.",
	"credentialNetwork.invalid.",
	"credentialTransfer.kinds.",
	"credentialTransfer.methods.",
	"dangerReflectionRuleSeverity_",
	"deviceDiagnosticStage_",
	"deviceTransferStatus.",
	"deviceUpgradeBlocked_",
	"deviceUpgradeFailed_",
	"deviceUpgradeStep_",
	"diskSafetyMode_",
	"executorRouteCapability_",
	"executorRouteChoice_",
	"executorRouteFallbackReason_",
	"executorRouteFixed_",
	"executorRouteStage_",
	"gatewayConnectReason_",
	"gatewayProxyScope_",
	"integrationsAttention_",
	"ldapStage_",
	"modelLibrary.issue.",
	"modelLibrary.title.",
	"modelTestErrorCategory_",
	"modelTestHint_",
	"modelTestOutcome_",
	"modelTestRoute_",
	"nugOAuthError_",
	"nugRange_",
	"oauthAppsPolicyDeviceAccess",
	"oauthAppsPolicyMessageDetail",
	"providerKeys.cooldownReason.",
	"providerNames.",
	"relayImport.error.",
	"remoteAccess.state.",
	"requestEvidenceAutoPin_",
	"routineCategory.",
	"routineType.",
	"routing.factor.",
	"routing.reason.",
	"specImportAdminBackend.",
	"specImportAdminMode.",
	"specImportAdminState.",
	"storageDatabaseBlockedReason_",
	"storageDatabaseScanMode_",
	"storageDatabaseTarget_",
	"storageDatabaseUsageCategory_",
	"storageIntegrityRepair_",
	"storageIntegrityStatus_",
	"storageLockSource.",
	"storageRetentionDescription_",
	"storageRetentionStatus_",
	"storageRetentionTarget_",
	"storageSessionCleanup_",
	"systemLifecyclePhase_",
	"tableRetentionDefault",
	"tableRetentionFieldDescription_",
	"tableRetentionField_",
	"tableRetentionUnit",
	"tlsTrustGuideSteps_",
	"tlsTrustGuide_",
	"unattendedPhase_",
];

/** Families that share their prefix with literal keys, so every member is spelled out. */
const TEMPLATE_KEYS = [
	...STORAGE_CATEGORY_KEYS.flatMap((key) => {
		const label = `storage${key.charAt(0).toUpperCase()}${key.slice(1)}`;
		return [label, `${label}Desc`, `storageScanProgress_${STORAGE_CATEGORY_PROGRESS_MESSAGE[key]}`];
	}),
	...["pending", "probing", "supported", "unsupported", "error"].map((s) => `providerBalance.${s}`),
	...["top_up_balance", "reauthorize_api_key", "api_key_quota"].map((a) => `tokendance.${a}`),
	...["ready", "unknown", "unavailable", "missing", "partial", "hidden"].map(
		(s) => `modelFlow.${s}`,
	),
	...["not_checked", "ready", "login_required", "incompatible", "unavailable"].map(
		(state) => `antigravity.${state}`,
	),
	...["ReadOnly", "DontAsk", "Bypass"].map((mode) => `oauthAppsPolicyPermissionMode${mode}Desc`),
	...["Gentle", "Chime", "Alert", "Soft"].map((name) => `notifySound${name}`),
];

/** Set by the server's channel presets, not by frontend code. */
const SERVER_KEY_SOURCE = "server/lib/sourcing/presets.ts";

function flatten(value: object, prefix = ""): string[] {
	return Object.entries(value).flatMap(([key, child]) =>
		child && typeof child === "object" ? flatten(child, `${prefix}${key}.`) : [`${prefix}${key}`],
	);
}

function frontendSource(): string {
	const files = [...new Bun.Glob("frontend/**/*.{ts,tsx}").scanSync({ cwd: ROOT })].filter(
		(file) => !/\.test\.|__tests__|fixture|frontend[\\/](locales|generated)[\\/]/.test(file),
	);
	return [...files, SERVER_KEY_SOURCE]
		.map((file) => readFileSync(join(ROOT, file), "utf8"))
		.join("\n");
}

describe("settings locale entries", () => {
	const keys = flatten(zh);
	const source = frontendSource();

	test("both languages hold the same keys", () => {
		expect(flatten(en).sort()).toEqual([...keys].sort());
	});

	test("every key is used by code or belongs to a listed family", () => {
		const literals = new Set<string>();
		for (const match of source.matchAll(/["'`](?:settings:)?([\w.-]+)["'`]/g))
			literals.add(match[1]);
		const templateKeys = new Set(TEMPLATE_KEYS);
		const unused = keys.filter((key) => {
			const base = key.replace(/_(one|other)$/, "");
			return !(
				literals.has(key) ||
				literals.has(base) ||
				templateKeys.has(key) ||
				TEMPLATE_PREFIXES.some((prefix) => key.startsWith(prefix))
			);
		});
		expect(unused).toEqual([]);
	});

	test("keys built from known values all exist", () => {
		const present = new Set(keys);
		expect(TEMPLATE_KEYS.filter((key) => !present.has(key))).toEqual([]);
	});

	test("every listed family is still built somewhere", () => {
		expect(TEMPLATE_PREFIXES.filter((prefix) => !source.includes(`\`${prefix}\${`))).toEqual([]);
	});
});
