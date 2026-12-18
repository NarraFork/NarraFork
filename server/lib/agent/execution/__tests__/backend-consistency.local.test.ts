/**
 * The shared backend cases against the in-process implementation. The same cases run
 * against the real executor in backend-consistency.executor.integration.ts.
 */
import { LocalBackend } from "../local-backend";
import { describeBackendConsistency } from "./backend-consistency.cases";

const backend = new LocalBackend();
describeBackendConsistency("LocalBackend", () => backend);
