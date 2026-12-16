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

/**
 * One RPC method: its Go constant name and, when it has them, its parameter and
 * result types. A method without `params` takes `{}`; one without `result`
 * answers `{}`, unless its module says its shapes are defined elsewhere.
 */
export interface ProtocolMethod {
	goName: string;
	params?: z.ZodObject;
	result?: z.ZodObject;
}

/** One generated Go file: constants (Go name → value) and the structs it holds. */
export interface ProtocolModule {
	name: string;
	features: Readonly<Record<string, string>>;
	methods: Readonly<Record<string, ProtocolMethod>>;
	constants: Readonly<Record<string, string>>;
	types: readonly z.ZodObject[];
}

/**
 * A protocol module. Its Go constants are the feature names, the stream channels,
 * any other constants (such as frame types), and one `Method…` constant per method.
 */
export function protocolModule(
	name: string,
	parts: {
		features?: Readonly<Record<string, string>>;
		channels?: Readonly<Record<string, string>>;
		constants?: Readonly<Record<string, string>>;
		methods: Readonly<Record<string, ProtocolMethod>>;
		types?: readonly z.ZodObject[];
	},
): ProtocolModule {
	const features = parts.features ?? {};
	return {
		name,
		features,
		methods: parts.methods,
		constants: {
			...features,
			...parts.channels,
			...parts.constants,
			...Object.fromEntries(
				Object.entries(parts.methods).map(([method, spec]) => [spec.goName, method]),
			),
		},
		types: parts.types ?? [],
	};
}
