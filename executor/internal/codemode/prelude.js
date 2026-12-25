// Runs before the script, in its realm. `host` holds the Go functions; the script
// never sees it. Returns what Go calls to start the script and to settle its calls.
(host, names) => {
	"use strict";
	const { stringify, parse } = JSON;
	const open = new Map();
	let lastId = 0;

	const asText = (value) => {
		if (typeof value === "string") return value;
		try {
			const json = stringify(value);
			if (json !== undefined) return json;
		} catch {}
		return String(value);
	};
	// Host functions answer null, or why they refused.
	const must = (refusal) => {
		if (refusal !== null) throw new Error(refusal);
	};
	const text = (value) => must(host.output(asText(value)));

	const tools = { __proto__: null };
	for (const name of names) {
		tools[name] = (input = {}) =>
			new Promise((resolve, reject) => {
				const json = stringify(input);
				if (json === undefined) throw new TypeError(`tools.${name} takes a plain object`);
				const id = ++lastId;
				must(host.call(id, name, json));
				// Made here for its stack: a call that fails names the line that made it.
				open.set(id, { resolve, reject, error: new Error(), name });
			});
	}
	Object.freeze(tools);

	const define = (name, value) =>
		Object.defineProperty(globalThis, name, { value, writable: true, configurable: true });
	define(
		"tools",
		new Proxy(tools, {
			get(target, name) {
				if (name in target || typeof name === "symbol" || name === "then" || name === "toJSON")
					return target[name];
				throw new ReferenceError(`tools.${name} does not exist. Available: ${names.join(", ")}`);
			},
		}),
	);
	define("text", text);
	const log = (...values) => text(values.map(asText).join(" "));
	define("console", { log, info: log, warn: log, error: log, debug: log });
	define("store", (key, value) => {
		const json = stringify(value);
		if (json === undefined) throw new TypeError(`store(${asText(key)}): the value is not JSON`);
		must(host.store(String(key), json));
	});
	define("load", (key) => {
		const json = host.load(String(key));
		return json === null ? undefined : parse(json);
	});
	define("image", (value) => {
		const images = Array.isArray(value?.images) ? value.images : [value];
		for (const image of images) must(host.image(String(image?.imageId ?? "")));
	});
	define("exit", () => {
		host.finish(null);
		// Finishing also interrupts the script; this stops it before the next statement.
		throw new Error("exit");
	});

	const describe = (error) => {
		if (!(error instanceof Error)) return stringify({ message: asText(error) });
		return stringify({
			name: String(error.name),
			message: String(error.message),
			stack: String(error.stack ?? ""),
		});
	};
	return {
		run(main) {
			main()
				.then((value) => {
					// `return x` prints x, so both styles of script work.
					if (value !== undefined) text(value);
					host.finish(null);
				})
				.catch((error) => host.finish(describe(error)));
		},
		settle(id, ok, payload) {
			const call = open.get(id);
			if (!call) return false;
			open.delete(id);
			if (ok) call.resolve(payload === "" ? undefined : parse(payload));
			else {
				call.error.message = `tools.${call.name}: ${payload}`;
				call.reject(call.error);
			}
			return true;
		},
	};
};
