#!/usr/bin/env bun
/**
 * Starts fake-ocu.ts as a child with inherited stdio, as the npm launcher of open-computer-use
 * (and its `.cmd` shim on Windows) does with the real program. Killing only this process leaves
 * the one that drives the desktop running.
 */
import { join } from "node:path";

const child = Bun.spawn(
	[process.execPath, join(import.meta.dir, "fake-ocu.ts"), ...process.argv.slice(2)],
	{ stdio: ["inherit", "inherit", "inherit"] },
);
process.exit(await child.exited);
