import type { TokenDancePublicConnection } from "@shared/tokendance";
import type { NarraForkSettings } from "./index";

/** Stands for "a value is stored"; the interface only checks that the field is not empty. */
const PRESENT = "********";
const presence = (value: string | undefined): string => (value ? PRESENT : "");

/** What model lists and labels need from a configured connection. */
function connectionSummary(provider: {
	id: string;
	name: string;
	prefix: string;
	disabled?: boolean;
	defaultModel: string;
	apiKey: string;
}) {
	return {
		id: provider.id,
		name: provider.name,
		prefix: provider.prefix,
		disabled: provider.disabled,
		defaultModel: provider.defaultModel,
		apiKey: presence(provider.apiKey),
	};
}

/**
 * The stored settings as a regular (non-admin) user's interface sees them.
 *
 * Every field is listed: a setting added later stays out until a page that regular users can
 * open needs it. Never spread `source` or one of its sections here. Field names and shapes
 * match the administrator view, so the shared hooks read both.
 */
export function regularSettingsView(source: NarraForkSettings) {
	const { agent } = source;
	return {
		agent: {
			// Model pickers (frontend/hooks/useModels.ts).
			defaultModel: agent.defaultModel,
			summaryModel: agent.summaryModel,
			customModels: (agent.customModels ?? []).map(({ value, label, provider }) => ({
				value,
				label,
				provider,
			})),
			hiddenModels: agent.hiddenModels,
			providerOrder: agent.providerOrder,
			disabledProviders: agent.disabledProviders,
			// Routines pages (frontend/routes/routines).
			defaultSystemPrompt: agent.defaultSystemPrompt,
			planReflectionAutoApprove: agent.planReflectionAutoApprove,
			notificationPolicy: { allowSend: agent.notificationPolicy?.allowSend },
			commandWhitelist: (agent.commandWhitelist ?? []).map(({ pattern, enabled }) => ({
				pattern,
				enabled,
			})),
			commandBlacklist: (agent.commandBlacklist ?? []).map(({ pattern, denyPrompt, enabled }) => ({
				pattern,
				denyPrompt,
				enabled,
			})),
			webFetchPolicy: {
				allowAll: agent.webFetchPolicy?.allowAll,
				whitelist: (agent.webFetchPolicy?.whitelist ?? []).map(({ pattern, enabled }) => ({
					pattern,
					enabled,
				})),
				blacklist: (agent.webFetchPolicy?.blacklist ?? []).map(({ pattern, enabled }) => ({
					pattern,
					enabled,
				})),
			},
		},
		customApiProviders: (source.customApiProviders ?? []).map((provider) => ({
			...connectionSummary(provider),
			protocol: provider.protocol,
		})),
		openaiProviders: (source.openaiProviders ?? []).map(connectionSummary),
		anthropicProviders: (source.anthropicProviders ?? []).map(connectionSummary),
		geminiProviders: (source.geminiProviders ?? []).map(connectionSummary),
		nugProviders: (source.nugProviders ?? []).map((provider) => ({
			...connectionSummary(provider),
			// The picker treats a gateway without an address as not configured.
			baseUrl: presence(provider.baseUrl),
		})),
		commandCode: { disabled: source.commandCode?.disabled },
		// Devices page: shown read-only, explains why automatic key delivery is refused.
		devices: {
			allowPlaintextEnrollmentOnPrivateNetwork:
				source.devices?.allowPlaintextEnrollmentOnPrivateNetwork,
		},
	};
}

/** TokenDance connection state for the model picker and the recovery prompt. */
export function regularTokenDanceView(
	connection: TokenDancePublicConnection,
): TokenDancePublicConnection {
	return {
		connected: connection.connected,
		name: connection.name,
		disabled: connection.disabled,
		generation: connection.generation,
		billingInstance: connection.billingInstance,
		models: connection.models,
		recoveryAction: connection.recoveryAction,
	};
}
