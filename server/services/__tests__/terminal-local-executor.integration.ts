/**
 * Local terminals in local executor sessions, end to end with the real executor
 * built from source.
 *
 * Needs Go, so it is not a `*.test.ts` file: the executor workflow runs it
 * explicitly with
 *   bun test ./server/services/__tests__/terminal-local-executor.integration.ts
 * on Linux and on its Windows runners (Git Bash on ConPTY there).
 */
import { afterAll, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import { db } from "../../db";
import { terminals } from "../../db/schema";
import { LOCAL_EXECUTOR_ENDPOINT_ID } from "../../lib/local-executor/endpoint";
import {
	localExecutorPaths,
	localExecutorSupervisor,
	readProcessRecord,
} from "../../lib/local-executor/supervisor";
import { IS_WINDOWS } from "../../lib/platform";
import { settings } from "../../lib/settings";
import { sendRpc } from "../device-connection-service";
import { terminalService } from "../terminal-service";

settings.workspace.localExecutor = true;
const supervisor = localExecutorSupervisor();

afterAll(async () => {
	await terminalService.shutdownAll().catch(() => {});
	supervisor.stop();
	settings.workspace.localExecutor = false;
	const record = await readProcessRecord(localExecutorPaths().processFile);
	if (record) {
		try {
			process.kill(record.pid, "SIGTERM");
		} catch {
			// gone
		}
	}
});

/** The terminal under test, described when a wait times out. */
let terminalId: string | undefined;

async function until(what: string, cond: () => Promise<boolean>, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (!(await cond())) {
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for ${what}\n${await diagnostics()}`);
		}
		await Bun.sleep(50);
	}
}

const scrollback = async (id: string) => (await terminalService.getScrollback(id))?.data ?? "";

const tail = (text: string, chars = 4_000) => (text.length > chars ? text.slice(-chars) : text);

/** What tells a shell that never started from lost output or a stuck executor. */
async function diagnostics(): Promise<string> {
	const lines: string[] = [];
	if (terminalId) {
		const row = db.select().from(terminals).where(eq(terminals.id, terminalId)).get();
		const code = row?.exitCode;
		const hex = code == null ? "" : ` (0x${(code >>> 0).toString(16).padStart(8, "0")})`;
		lines.push(`terminal ${terminalId}: status ${row?.status}, exit code ${code}${hex}`);
		const shown = await scrollback(terminalId).catch((err) => `<unreadable: ${err}>`);
		lines.push(`scrollback: ${JSON.stringify(tail(shown))}`);
	}
	const log = await readFile(localExecutorPaths().log, "utf8").catch(
		(err) => `<unreadable: ${err}>`,
	);
	lines.push(`executor.log:\n${tail(log, 8_000)}`);
	return lines.join("\n");
}

test(
	"a local terminal runs in the executor, survives a NarraFork restart and closes",
	async () => {
		// Built on first use; terminals only wait briefly for it.
		expect((await supervisor.ensure()).status).toBe("ready");

		const terminal = await terminalService.create({ name: "e2e" });
		terminalId = terminal.id;
		const sessionId = `nf-term-${terminal.id}`;
		expect(terminal).toMatchObject({ deviceId: null, executorSessionId: sessionId });

		terminalService.write(terminal.id, "echo first-$((40+2))\n");
		await until("the first command", async () =>
			(await scrollback(terminal.id)).includes("first-42"),
		);
		const pid = await terminalService.getShellPid(terminal.id);
		expect(pid).toBeGreaterThan(0);
		expect(() => process.kill(pid as number, 0)).not.toThrow();

		// NarraFork restarts: the shell stays in the executor, the terminal is resumed.
		await terminalService.shutdownAll();
		expect(terminalService.isAttached(terminal.id)).toBe(false);
		await terminalService.recoverOnStartup();
		expect(terminalService.isAttached(terminal.id)).toBe(true);
		terminalService.write(terminal.id, "echo second-$((50+5))\n");
		await until("the second command", async () =>
			(await scrollback(terminal.id)).includes("second-55"),
		);
		expect(await scrollback(terminal.id)).toContain("first-42");
		await until(
			"the shell pid after the restart",
			async () => (await terminalService.getShellPid(terminal.id)) === pid,
		);

		// Git Bash's ps cannot list the columns, so there is no process list there.
		if (!IS_WINDOWS) {
			const jobs = async () =>
				(await terminalService.getProcesses(terminal.id)).filter((process) => process.job);
			await until("the idle shell to have no jobs", async () => (await jobs()).length === 0);
			terminalService.write(terminal.id, "sleep 1000\n");
			await until("the running command", async () => (await jobs()).length === 1);
		}

		await terminalService.kill(terminal.id);
		expect(db.select().from(terminals).where(eq(terminals.id, terminal.id)).get()?.status).toBe(
			"exited",
		);
		// The shell is stopped and the session released once the executor confirms.
		await until("the session to be released", async () =>
			sendRpc(LOCAL_EXECUTOR_ENDPOINT_ID, "session.info", { sessionId }).then(
				() => false,
				() => true,
			),
		);
		await until("the shell to end", async () => {
			try {
				process.kill(pid as number, 0);
				return false;
			} catch {
				return true;
			}
		});
	},
	{ timeout: 180_000 },
);
