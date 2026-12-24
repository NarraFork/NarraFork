import { z } from "zod";
import {
	DEFAULT_CPU_PROFILE_DURATION_MS,
	MAX_CPU_PROFILE_DURATION_MS,
} from "../../services/cpu-profiler";

/**
 * `gc` collects garbage on the main thread first and reports both sides. `detail` keeps every
 * list whole and breaks each holder into its biggest entries.
 */
export const memoryReportSchema = z.strictObject({
	gc: z.boolean().default(false),
	detail: z.boolean().default(false),
});

export const cpuProfileSchema = z.strictObject({
	durationMs: z
		.number()
		.int()
		.min(1)
		.max(MAX_CPU_PROFILE_DURATION_MS)
		.default(DEFAULT_CPU_PROFILE_DURATION_MS),
});
