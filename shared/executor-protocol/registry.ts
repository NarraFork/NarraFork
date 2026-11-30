/**
 * Registry of the executor protocol's named types. Every schema registered here
 * becomes a Go struct of the same name (see scripts/generate-executor-protocol.ts);
 * nested registered schemas become references between those structs.
 */
import { z } from "zod";

export const executorProtocolRegistry = z.registry<{ id: string }>();

/** Register `schema` as the protocol type `name` (also its Go struct name). */
export function protocolType<T extends z.ZodObject>(name: string, schema: T): T {
	executorProtocolRegistry.add(schema, { id: name });
	return schema;
}
