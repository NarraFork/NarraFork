import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "@server/lib/agent/types";
import { CapabilityBroker } from "@server/services/plugin-capability-broker";
import { PluginHostServices } from "@server/services/plugin-host-services";
import { PluginManager } from "@server/services/plugin-manager";
import { PluginPermissionStore } from "@server/services/plugin-permission-store";
import { createPluginPlatformServices } from "@server/services/plugin-platform-services";
import { PluginProviderRegistry } from "@server/services/plugin-provider-registry";
import { LocalProcessRunner } from "@server/services/plugin-runtime";
import { PluginStateStore } from "@server/services/plugin-state-store";

/**
 * Real processes behind the real manager and platform wiring: a plugin that was stopped for
 * being idle has to come back the next time any of its contributions is used.
 */

const PLUGIN_ID = "com.example.idle";
const IDLE_MS = 1_000;
const refreshCommand = { id: "refresh", title: "Refresh", handler: "server" };
const modelProvider = {
	id: "model",
	title: "Model",
	capabilities: { chat: true, listModels: true },
};

/** Minimal stdio plugin. It calls the host during `activate`, which only works once bound. */
const PLUGIN_SOURCE = `
const encoder = new TextEncoder();
let buffer = Buffer.alloc(0);
const waiting = new Map();
const send = (message) => {
	const body = encoder.encode(JSON.stringify({ jsonrpc: "2.0", ...message }));
	process.stdout.write("Content-Length: " + body.byteLength + "\\r\\n\\r\\n");
	process.stdout.write(body);
};
/** Ask the host for something before answering: only a correctly bound runtime is allowed to. */
const askHost = (id, answer) => {
	waiting.set("host-" + id, answer);
	send({ id: "host-" + id, method: "diagnostics.getOwn", params: {} });
};
const results = {
	initialize: () => ({ initialized: true }),
	activate: () => ({ activated: true }),
	health: () => ({ healthy: true }),
	deactivate: () => ({ deactivated: true }),
	"provider.describe": () => ({
		selectedProtocolVersion: "1.0",
		plugin: { id: "${PLUGIN_ID}", name: "Idle", version: "1.0.0" },
		providers: [{
			localId: "model", displayName: "Model", configSchema: { type: "object" },
			capabilities: { validateConfig: false, listModels: true, chat: true, generate: false },
			limits: {
				maxConcurrentChat: 1, maxConcurrentGenerate: 1, maxConfigBytes: 4096, maxModelPageSize: 10,
			},
		}],
	}),
};
const handle = (message) => {
	const { id, method, params } = message;
	const reply = (result) => send({ id, result });
	if (waiting.has(id)) {
		waiting.get(id)(message.error ? message.error.data?.code ?? "denied" : "allowed");
		waiting.delete(id);
	} else if (method === "shutdown") {
		reply({ shutdown: true });
		setTimeout(() => process.exit(0), 5);
	} else if (method === "commands.invoke") {
		setTimeout(
			() => askHost(id, (host) => reply({ output: { pid: process.pid, host } })),
			params.input?.delayMs ?? 0,
		);
	} else if (method === "tools.invoke") {
		askHost(id, (host) => reply({ output: host, isError: false }));
	} else if (method === "provider.listModels") {
		askHost(id, (host) => reply({ models: [], catalogVersion: host }));
	} else if (id !== undefined && method) {
		reply(results[method]?.() ?? {});
	}
};
process.stdin.on("data", (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const end = buffer.indexOf("\\r\\n\\r\\n");
		if (end < 0) return;
		const length = Number(/content-length: *(\\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
		if (buffer.length < end + 4 + length) return;
		const body = buffer.subarray(end + 4, end + 4 + length).toString();
		buffer = buffer.subarray(end + 4 + length);
		handle(JSON.parse(body));
	}
});
send({
	method: "hello",
	params: {
		pluginId: "${PLUGIN_ID}", version: "1.0.0", rpcProtocol: "narrafork.rpc/1",
		packageDigest: process.env.NF_PLUGIN_PACKAGE_DIGEST, features: ["host_api.requests"],
	},
});
`;

setDefaultTimeout(30_000);
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function eventually(predicate: () => boolean | Promise<boolean>): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await predicate())) {
		if (Date.now() > deadline) throw new Error("Condition was not met in time");
		await Bun.sleep(10);
	}
}

async function makeHost(contributes: Record<string, unknown>, pauseHandshake = false) {
	const root = await realpath(await mkdtemp(join(tmpdir(), "narrafork-plugin-idle-")));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const source = join(root, "source");
	await mkdir(source);
	const gate = join(root, "allow-hello");
	const prelude = pauseHandshake
		? `while (!(await Bun.file(${JSON.stringify(gate)}).exists())) await Bun.sleep(5);\n`
		: "";
	await Bun.write(join(source, "server.js"), prelude + PLUGIN_SOURCE);
	await Bun.write(
		join(source, "manifest.json"),
		JSON.stringify({
			schemaVersion: 1,
			pluginId: PLUGIN_ID,
			version: "1.0.0",
			displayName: "Idle fixture",
			engine: { runtime: "bun", hostApi: ">=1.0 <2", rpc: "narrafork.rpc/1" },
			server: { entry: "server.js", transport: "stdio", protocol: "narrafork.rpc/1" },
			activationEvents: [],
			contributes,
			permissions: { host: ["diagnostics.readOwnLogs", "provider.use"] },
		}),
	);

	const storeRoot = join(root, "plugins");
	const stateStore = new PluginStateStore(storeRoot);
	const permissionStore = new PluginPermissionStore({ root: storeRoot, stateStore });
	const capabilityBroker = new CapabilityBroker();
	const platform = createPluginPlatformServices({
		stateStore,
		permissionStore,
		capabilityBroker,
		hostServices: new PluginHostServices({ capabilityBroker, permissionStore }),
		providerRegistry: new PluginProviderRegistry(),
	});
	const manager = new PluginManager({
		root: storeRoot,
		disabled: false,
		stateStore,
		permissionStore,
		hostServices: platform.hostServices,
		runtimeSupervisor: platform.runtimeSupervisor,
		contributionRegistry: platform.contributionRegistry,
		toolRegistry: platform.toolRegistry,
		agentToolBridge: platform.toolBridge,
		contributionCoordinator: platform.contributionCoordinator,
		providerCatalogRefresher: platform.providerCatalogRefresher,
		lifecycleRevokeCoordinator: platform.lifecycleRevokeCoordinator,
		restorePluginLifecycle: platform.restorePlugin,
		runtimeOptionsFactory: ({ package: pkg, packagePath }) => ({
			pluginId: PLUGIN_ID,
			pluginVersion: "1.0.0",
			packageDigest: pkg.hash,
			command: [process.execPath, join(packagePath, "server.js")],
			cwd: packagePath,
			env: { NF_PLUGIN_PACKAGE_DIGEST: pkg.hash },
			runner: new LocalProcessRunner({ allowUnboundedResourceUsage: true }),
			idleTimeoutMs: IDLE_MS,
		}),
	});
	cleanups.push(() => manager.shutdown());
	await manager.install(source);
	await manager.enable(PLUGIN_ID);
	const runtime = () => {
		const current = platform.runtimeSupervisor.get(PLUGIN_ID);
		if (!current) throw new Error("Runtime was not registered");
		return current;
	};
	return {
		manager,
		platform,
		runtime,
		releaseHandshake: () => Bun.write(gate, "go"),
		async status() {
			const status = await manager.getStatus(PLUGIN_ID);
			if (!status) throw new Error("Plugin status is missing");
			return status;
		},
		/** Wait for the idle stop itself, then for the manager to record it. */
		async idleStop() {
			await eventually(() => runtime().state === "stopped");
			await eventually(async () => (await this.status()).runtimeState === "inactive");
		},
	};
}

function runCommand(host: Awaited<ReturnType<typeof makeHost>>, delayMs = 0) {
	return host.platform.pluginCommandRegistry.invoke(
		"refresh",
		PLUGIN_ID,
		{ delayMs },
		{ requestId: "panel" },
	);
}

describe("idle plugin processes", () => {
	test("stop quietly instead of being restarted as crashed", async () => {
		const host = await makeHost({ commands: [refreshCommand] });
		await host.manager.activate(PLUGIN_ID);
		await host.idleStop();
		// Long enough for the first recovery attempts, had this been treated as a failure.
		await Bun.sleep(IDLE_MS);
		expect(host.runtime().state).toBe("stopped");
		expect(host.runtime().generation).toBe(1);
		expect(await host.status()).toMatchObject({
			desiredState: "enabled",
			runtimeState: "inactive",
			crashCount: 0,
			restartCount: 0,
			consecutiveFailures: 0,
			lastError: null,
		});
	});

	test("come back for the commands of a panel that stayed open", async () => {
		const host = await makeHost({ commands: [refreshCommand] });
		// Opening a panel is what starts the backend; a command alone never did.
		await expect(runCommand(host)).rejects.toThrow("Plugin runtime is unavailable");
		await host.manager.activate(PLUGIN_ID);
		await host.idleStop();
		// A panel usually asks for several things at once.
		const results = await Promise.all([runCommand(host), runCommand(host), runCommand(host)]);
		const outputs = results.map((result) => result.output as { pid: number; host: string });
		expect(outputs.map((output) => output.host)).toEqual(["allowed", "allowed", "allowed"]);
		expect(new Set(outputs.map((output) => output.pid)).size).toBe(1);
		expect(host.runtime().generation).toBe(2);
		expect((await host.status()).restartCount).toBe(0);
	});

	test("come back for an Agent tool, which stays offered meanwhile", async () => {
		const host = await makeHost({
			tools: [
				{
					id: "look",
					title: "Look",
					description: "Look",
					execution: "server",
					inputSchema: { type: "object" },
				},
			],
		});
		await host.manager.activate(PLUGIN_ID);
		await host.idleStop();
		const [binding] = host.platform.toolBridge.listBindings();
		expect(host.platform.toolRegistry.get(binding.fullId)?.status).toBe("available");
		const context = { signal: new AbortController().signal } as ToolContext;
		const result = await host.platform.toolBridge.invokeCanonical(
			binding.canonicalName,
			{},
			context,
		);
		expect(result.output).toBe("allowed");
		expect(host.runtime().generation).toBe(2);
	});

	test("finish activation alongside a forced provider refresh during handshake", async () => {
		const host = await makeHost({ commands: [refreshCommand], providers: [modelProvider] }, true);
		const [entry] = host.platform.providerRegistry.list();
		expect(entry.catalogStale).toBe(true);
		const activation = host.manager.activate(PLUGIN_ID);
		await eventually(() => host.platform.runtimeSupervisor.get(PLUGIN_ID)?.state === "handshaking");
		const refresh = host.platform.providerCatalogRefresher.refresh(entry.providerInstanceId, {
			force: true,
		});
		const command = runCommand(host);
		await host.releaseHandshake();
		const [status, catalog, result] = await Promise.all([activation, refresh, command]);
		expect(status.runtimeState).toBe("active");
		expect(catalog).toMatchObject({ stale: false, catalogVersion: "allowed" });
		expect(result.output).toMatchObject({ host: "allowed" });
		expect(host.runtime().generation).toBe(1);
	});

	test("wait for the current host binding even when the process is already active", async () => {
		const host = await makeHost({ commands: [refreshCommand], providers: [modelProvider] });
		await host.manager.activate(PLUGIN_ID);
		await host.idleStop();
		const { runtimeSupervisor, hostServices, providerRegistry, providerCatalogRefresher } =
			host.platform;
		const [entry] = providerRegistry.list();
		// The supervisor reuses the id; the manager binds the new generation asynchronously.
		const runtime = await runtimeSupervisor.start(PLUGIN_ID);
		expect(runtime.state).toBe("active");
		expect(
			hostServices.getRuntimeBinding(PLUGIN_ID, runtime.runtimeId)?.plugin.runtimeGeneration,
		).not.toBe(runtime.generation);
		const [command, catalog] = await Promise.all([
			runCommand(host),
			providerCatalogRefresher.refresh(entry.providerInstanceId, { force: true }),
		]);
		expect(command.output).toMatchObject({ host: "allowed" });
		expect(catalog).toMatchObject({ stale: false, catalogVersion: "allowed" });
		expect(runtime.generation).toBe(2);
	});

	test("come back for a provider, bound to the host before its first request", async () => {
		const host = await makeHost({ providers: [modelProvider] });
		await host.manager.activate(PLUGIN_ID);
		await host.idleStop();
		const [entry] = host.platform.providerRegistry.list();
		const { providerTypeId, providerInstanceId } = entry;
		expect(entry.status).toBe("available");
		// Chat, model discovery and plugin search all reach the process through this pool.
		const client = await host.platform.providerClientPool
			.get({ pluginId: PLUGIN_ID, providerTypeId, providerInstanceId })
			.acquire();
		const catalog = await client.listModels({ providerTypeId, providerInstanceId, config: {} });
		expect(catalog.catalogVersion).toBe("allowed");
		expect((await host.status()).restartCount).toBe(0);
	});

	test("are not stopped while a request is running", async () => {
		const host = await makeHost({ commands: [refreshCommand] });
		await host.manager.activate(PLUGIN_ID);
		const result = await runCommand(host, 2 * IDLE_MS);
		expect(result.output).toMatchObject({ host: "allowed" });
		expect(host.runtime().generation).toBe(1);
		await host.idleStop();
	});
});
