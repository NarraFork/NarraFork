/**
 * Cross-platform OS keyring access for `agy` credentials (`go-keyring` compatible).
 *
 * `agy` uses `github.com/zalando/go-keyring` with hardcoded `service = "gemini"` and
 * `user = "antigravity"`:
 * - Windows Credential Manager: target name `gemini:antigravity`
 * - macOS Keychain: generic password with `-s gemini -a antigravity`, whose value go-keyring
 *   wraps as `go-keyring-base64:<base64>` (older releases: `go-keyring-encoded:<hex>`)
 * - Linux Secret Service: attributes `service=gemini`, `username=antigravity`
 *
 * NarraFork stores per-account backups in the same OS keyring under its own namespace
 * (`NarraFork:antigravity:<accountId>` on Windows; `service="NarraFork:antigravity"`,
 * `account/username=<accountId>` on macOS/Linux). On platforms where no OS keyring tool
 * is available (e.g. headless Linux without `secret-tool`/DBus), callers check
 * `isAgyKeyringSupported()` and gracefully degrade to single-account mode.
 */

import { existsSync } from "node:fs";

export const AGY_KEYRING_SERVICE = "gemini";
export const AGY_KEYRING_USER = "antigravity";
export const AGY_KEYRING_TARGET = `${AGY_KEYRING_SERVICE}:${AGY_KEYRING_USER}`;

const BACKUP_SERVICE = "NarraFork:antigravity";

export interface AgyKeyringCredential {
	/** Raw UTF-8 JSON credential payload stored by `agy`. */
	value: string;
	/** Entry username (`antigravity` on Windows). */
	userName: string;
}

/** Windows `CRED_MAX_CREDENTIAL_BLOB_SIZE` limit (2560 bytes). */
const WIN32_MAX_BLOB_BYTES = 2560;
const KEYRING_TIMEOUT_MS = 5_000;

/** go-keyring's markers for an encoded macOS value; without the current one `agy` reads raw text. */
const MAC_BASE64_PREFIX = "go-keyring-base64:";
const MAC_HEX_PREFIX = "go-keyring-encoded:";
/** `security -i` cuts longer command lines, which would store a broken credential. */
const MAC_MAX_COMMAND_BYTES = 4095;

/** Unwrap a macOS Keychain value the way go-keyring reads it. */
export function decodeMacKeyringValue(stored: string): string {
	if (stored.startsWith(MAC_BASE64_PREFIX)) {
		return Buffer.from(stored.slice(MAC_BASE64_PREFIX.length), "base64").toString("utf8");
	}
	if (stored.startsWith(MAC_HEX_PREFIX)) {
		return Buffer.from(stored.slice(MAC_HEX_PREFIX.length), "hex").toString("utf8");
	}
	return stored;
}

/**
 * The `security -i` line that stores a value the way go-keyring writes it. It goes through
 * stdin, because `-w <password>` as an argument would show the credential in process lists.
 */
export function macKeyringWriteCommand(service: string, user: string, value: string): string {
	const encoded = `${MAC_BASE64_PREFIX}${Buffer.from(value, "utf8").toString("base64")}`;
	const command = `add-generic-password -U -s "${service}" -a "${user}" -w "${encoded}"\n`;
	if (Buffer.byteLength(command) > MAC_MAX_COMMAND_BYTES) {
		throw new Error("Antigravity 凭据长度超出 macOS 钥匙串限制");
	}
	return command;
}

const PS_TYPE_NAME = "NarraForkAgyCredential";
const PS_TYPE_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
using System.Text;
public class NarraForkAgyCredential {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes;
    public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true, ExactSpelling=true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr cred);

  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) return "E" + Marshal.GetLastWin32Error();
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return "O" + c.UserName + "\u0001" + Convert.ToBase64String(b);
    } finally { CredFree(p); }
  }

  public static string Write(string target, string userName, string value) {
    byte[] blob = Encoding.UTF8.GetBytes(value);
    IntPtr buffer = Marshal.AllocHGlobal(blob.Length);
    try {
      Marshal.Copy(blob, 0, buffer, blob.Length);
      CREDENTIAL c = new CREDENTIAL();
      c.Type = 1; c.TargetName = target; c.UserName = userName;
      c.CredentialBlob = buffer; c.CredentialBlobSize = blob.Length;
      c.Persist = 2; // CRED_PERSIST_LOCAL_MACHINE
      if (!CredWriteW(ref c, 0)) return "E" + Marshal.GetLastWin32Error();
      return "O";
    } finally { Marshal.FreeHGlobal(buffer); }
  }

  public static string Delete(string target) {
    if (CredDeleteW(target, 1, 0)) return "O";
    int code = Marshal.GetLastWin32Error();
    if (code == 1168) return "O"; // ERROR_NOT_FOUND
    return "E" + code;
  }
}
`;

function validateAccountId(accountId: string): string {
	if (!/^[a-z0-9-]{1,80}$/.test(accountId)) {
		throw new Error("无效的 Antigravity 账号标识");
	}
	return accountId;
}

function win32Target(accountId?: string): string {
	if (accountId === undefined) return AGY_KEYRING_TARGET;
	return `${BACKUP_SERVICE}:${validateAccountId(accountId)}`;
}

function serviceAndUser(accountId?: string): { service: string; user: string } {
	if (accountId === undefined) {
		return { service: AGY_KEYRING_SERVICE, user: AGY_KEYRING_USER };
	}
	return { service: BACKUP_SERVICE, user: validateAccountId(accountId) };
}

async function runProcess(
	cmd: string[],
	stdinText?: string,
	maxOutputBytes = 16_384,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn(cmd, {
		stdin: stdinText !== undefined ? new Blob([stdinText]) : "ignore",
		stdout: "pipe",
		stderr: "pipe",
		windowsHide: true,
	});
	const timeout = setTimeout(() => {
		try {
			proc.kill();
		} catch {
			// Already exited.
		}
	}, KEYRING_TIMEOUT_MS);

	const readBounded = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let out = "";
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				out += decoder.decode(value, { stream: true });
				if (out.length > maxOutputBytes) {
					throw new Error("Antigravity 钥匙串响应超限");
				}
			}
			out += decoder.decode();
			return out;
		} finally {
			reader.releaseLock();
		}
	};

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			readBounded(proc.stdout),
			readBounded(proc.stderr),
			proc.exited,
		]);
		return { exitCode, stdout, stderr };
	} finally {
		clearTimeout(timeout);
		if (proc.exitCode === null) {
			try {
				proc.kill();
			} catch {
				// Already exited.
			}
		}
	}
}

let cachedSupport: boolean | undefined;

/**
 * Whether OS keyring access is available on this host for multi-account switching.
 * When `false`, Antigravity still works in single-account mode using `agy`'s own auth.
 */
export async function isAgyKeyringSupported(): Promise<boolean> {
	if (cachedSupport !== undefined) return cachedSupport;
	if (process.platform === "win32") {
		cachedSupport = true;
		return true;
	}
	if (process.platform === "darwin") {
		cachedSupport = existsSync("/usr/bin/security");
		return cachedSupport;
	}
	if (process.platform === "linux") {
		if (!process.env.DBUS_SESSION_BUS_ADDRESS) {
			cachedSupport = false;
			return false;
		}
		try {
			const result = await runProcess(["which", "secret-tool"]);
			cachedSupport = result.exitCode === 0 && Boolean(result.stdout.trim());
		} catch {
			cachedSupport = false;
		}
		return cachedSupport;
	}
	cachedSupport = false;
	return false;
}

/** Reset cached keyring support detection (tests only). */
export function resetAgyKeyringSupportCache(): void {
	cachedSupport = undefined;
}

async function runWin32Keyring(
	action: "Read" | "Write" | "Delete",
	lines: string[],
): Promise<string> {
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"Add-Type -TypeDefinition @'",
		PS_TYPE_SOURCE,
		"'@ -Language CSharp",
		"$target = [Console]::ReadLine()",
		action === "Write"
			? `[${PS_TYPE_NAME}]::Write($target, 'antigravity', [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())))`
			: `[${PS_TYPE_NAME}]::${action}($target)`,
	].join("\n");
	const { exitCode, stdout } = await runProcess(
		["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
		`${lines.join("\n")}\n`,
	);
	if (exitCode !== 0) throw new Error("调用 Windows 钥匙串失败");
	return stdout.trim();
}

export async function readAgyCredential(accountId?: string): Promise<AgyKeyringCredential | null> {
	if (process.platform === "win32") {
		const result = await runWin32Keyring("Read", [win32Target(accountId)]);
		if (result === "E1168") return null;
		const [userName, value, extra] = result.slice(1).split("\u0001");
		if (
			!result.startsWith("O") ||
			extra !== undefined ||
			!value ||
			!/^[A-Za-z0-9+/=]+$/.test(value)
		) {
			throw new Error("无法读取 Antigravity 钥匙串条目");
		}
		return {
			userName: userName || AGY_KEYRING_USER,
			value: Buffer.from(value, "base64").toString("utf8"),
		};
	}

	if (process.platform === "darwin") {
		const { service, user } = serviceAndUser(accountId);
		const { exitCode, stdout, stderr } = await runProcess([
			"/usr/bin/security",
			"find-generic-password",
			"-s",
			service,
			"-a",
			user,
			"-w",
		]);
		if (exitCode === 44 || /could not be found/i.test(stderr)) return null;
		if (exitCode !== 0) throw new Error("无法读取 macOS 钥匙串中的 Antigravity 凭据");
		const value = decodeMacKeyringValue(stdout.trim());
		return value ? { userName: user, value } : null;
	}

	if (process.platform === "linux") {
		if (!(await isAgyKeyringSupported())) {
			throw new Error("当前 Linux 环境缺少 secret-tool 或 D-Bus 会话，不支持多账号钥匙串");
		}
		const { service, user } = serviceAndUser(accountId);
		const { exitCode, stdout } = await runProcess([
			"secret-tool",
			"lookup",
			"service",
			service,
			"username",
			user,
		]);
		if (exitCode !== 0 || !stdout) return null;
		return { userName: user, value: stdout.replace(/\r?\n$/, "") };
	}

	throw new Error("当前操作系统不支持 Antigravity 钥匙串管理");
}

export async function writeAgyCredential(
	credential: AgyKeyringCredential,
	accountId?: string,
): Promise<void> {
	const bytes = Buffer.from(credential.value, "utf8");
	if (!bytes.length) throw new Error("Antigravity 凭据内容为空");

	if (process.platform === "win32") {
		if (bytes.length > WIN32_MAX_BLOB_BYTES) {
			throw new Error("Antigravity 凭据长度超出 Windows 钥匙串限制");
		}
		const res = await runWin32Keyring("Write", [win32Target(accountId), bytes.toString("base64")]);
		if (res !== "O") throw new Error("无法更新 Antigravity 钥匙串条目");
		return;
	}

	if (process.platform === "darwin") {
		const { service, user } = serviceAndUser(accountId);
		const { exitCode } = await runProcess(
			["/usr/bin/security", "-i"],
			macKeyringWriteCommand(service, user, credential.value),
		);
		if (exitCode !== 0) throw new Error("无法写入 macOS 钥匙串中的 Antigravity 凭据");
		return;
	}

	if (process.platform === "linux") {
		if (!(await isAgyKeyringSupported())) {
			throw new Error("当前 Linux 环境缺少 secret-tool 或 D-Bus 会话，不支持多账号钥匙串");
		}
		const { service, user } = serviceAndUser(accountId);
		const label = accountId ? `NarraFork Antigravity (${accountId})` : "Antigravity CLI";
		const { exitCode } = await runProcess(
			["secret-tool", "store", `--label=${label}`, "service", service, "username", user],
			credential.value,
		);
		if (exitCode !== 0) throw new Error("无法写入 Linux 钥匙串中的 Antigravity 凭据");
		return;
	}

	throw new Error("当前操作系统不支持 Antigravity 钥匙串管理");
}

export async function deleteAgyAccountCredential(accountId?: string): Promise<void> {
	if (process.platform === "win32") {
		const res = await runWin32Keyring("Delete", [win32Target(accountId)]);
		if (res !== "O") throw new Error("无法删除 Antigravity 钥匙串条目");
		return;
	}

	if (process.platform === "darwin") {
		const { service, user } = serviceAndUser(accountId);
		const { exitCode, stderr } = await runProcess([
			"/usr/bin/security",
			"delete-generic-password",
			"-s",
			service,
			"-a",
			user,
		]);
		if (exitCode !== 0 && exitCode !== 44 && !/could not be found/i.test(stderr)) {
			throw new Error("无法删除 macOS 钥匙串中的 Antigravity 凭据");
		}
		return;
	}

	if (process.platform === "linux") {
		if (!(await isAgyKeyringSupported())) {
			throw new Error("当前 Linux 环境缺少 secret-tool 或 D-Bus 会话，不支持多账号钥匙串");
		}
		const { service, user } = serviceAndUser(accountId);
		const { exitCode } = await runProcess([
			"secret-tool",
			"clear",
			"service",
			service,
			"username",
			user,
		]);
		if (exitCode !== 0) throw new Error("无法删除 Linux 钥匙串中的 Antigravity 凭据");
		return;
	}

	throw new Error("当前操作系统不支持 Antigravity 钥匙串管理");
}
