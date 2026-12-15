// Loaded as a worker thread by worker-thread.test.ts; NARRAFORK_HOME comes from the Worker's env.
import { parentPort } from "node:worker_threads";
import { saveSettings, settings } from "../index";

let saveError: string | null = null;
try {
	saveSettings(settings);
} catch (error) {
	saveError = error instanceof Error ? error.message : String(error);
}
parentPort?.postMessage({ saveError, proxyMode: settings.proxy?.mode ?? null });
