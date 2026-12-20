import { AGENT_CAPABILITY_KEYS } from "@shared/agent-capabilities";
import { z } from "zod";

const key = z.enum(AGENT_CAPABILITY_KEYS);
export const agentCapabilityPatchSchema = z
	.strictObject({
		capabilities: z.partialRecord(key, z.enum(["inherit", "allow", "deny"])).optional(),
		locks: z.partialRecord(key, z.boolean()).optional(),
	})
	.refine(
		(patch) =>
			AGENT_CAPABILITY_KEYS.some((k) => patch.capabilities?.[k] || patch.locks?.[k] !== undefined),
		"Specify at least one capability or lock to change.",
	);
