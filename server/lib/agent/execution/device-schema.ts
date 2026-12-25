/** Static device parameter shared by filesystem and command tools. */
import type { AgentConfig } from "../types";

/** Device candidates and the session default belong in prompt context, not schemas. */
export function withDeviceParam(baseSchema: Record<string, unknown>): Record<string, unknown> {
	return {
		...baseSchema,
		properties: {
			...((baseSchema.properties as Record<string, unknown>) ?? {}),
			device: {
				type: "string",
				description:
					'Device id to run on. Omit for the session default; "local" is the NarraFork server.',
			},
		},
	};
}

/** Whether the session currently has at least one online device. */
export function hasOnlineDevices(config: AgentConfig): boolean {
	return (config.availableDevices ?? []).some((d) => d.online);
}
