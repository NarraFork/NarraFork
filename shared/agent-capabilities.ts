/** Editable delegation settings. An explicit allow never overrides an upstream ceiling. */
export const AGENT_CAPABILITY_KEYS = ["write", "terminal", "browser", "delegate"] as const;
export type AgentCapabilityKey = (typeof AGENT_CAPABILITY_KEYS)[number];
export type AgentCapabilityMode = "inherit" | "allow" | "deny";
export type AgentCapabilityChanges = Partial<Record<AgentCapabilityKey, AgentCapabilityMode>>;

/** Approval and plan-mode hints must classify the same launch, including legacy inputs. */
export function isReadOnlyAgentLaunch(input: Record<string, unknown>): boolean {
	if (
		input.update != null ||
		input.archive != null ||
		input.unarchive != null ||
		input.isolation != null
	)
		return false;
	const changes = input.capabilities as Record<string, unknown> | undefined;
	if (changes?.write !== undefined) return changes.write === false;
	if (input.readOnly !== undefined) return input.readOnly === true;
	if (Array.isArray(input.deny) && input.deny.includes("Write")) return true;
	const preset = input.template ?? input.subagent_type;
	return preset === "explore" || preset === "plan";
}

export interface AgentCapabilityPatch {
	capabilities?: AgentCapabilityChanges;
	/** Only a human with write access can change the locks. */
	locks?: Partial<Record<AgentCapabilityKey, boolean>>;
}

export interface AgentCapabilityView {
	readOnly: boolean;
	capabilities: Record<AgentCapabilityKey, AgentCapabilityMode>;
	locked: AgentCapabilityKey[];
	effective: Record<AgentCapabilityKey, boolean>;
}
