/**
 * Multi-account index and keyring switcher for `agy`.
 *
 * Only non-secret metadata (id, email, note, disabled, updatedAt, activeId) is stored in
 * `~/.narrafork/antigravity/accounts-index.json`. Actual OAuth tokens live strictly in the
 * OS keyring (`agy-keyring.ts`).
 */

import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getNarraforkHome } from "../../narrafork-home";
import { AgyTransportError } from "./acp-transport";
import {
	type AgyKeyringCredential,
	deleteAgyAccountCredential,
	isAgyKeyringSupported,
	readAgyCredential,
	writeAgyCredential,
} from "./agy-keyring";

export interface AgyAccount {
	id: string;
	email?: string;
	/** User-defined note for display only. */
	note?: string;
	/** Disabled accounts are skipped during auto-failover, but can still be selected manually. */
	disabled?: boolean;
	updatedAt: string;
}

export interface AgyAccountIndex {
	accounts: AgyAccount[];
	activeId?: string;
	switchIncomplete?: string;
}

export interface AgyAccountStorage {
	isSupported?: () => Promise<boolean>;
	load(): Promise<AgyAccountIndex>;
	save(state: AgyAccountIndex): Promise<void>;
	readCredential(accountId?: string): Promise<AgyKeyringCredential | null>;
	writeCredential(credential: AgyKeyringCredential, accountId?: string): Promise<void>;
	deleteCredential(accountId?: string): Promise<void>;
}

function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

/**
 * Extract identity fields from `agy`'s credential JSON.
 *
 * Observed shape: `{ token: { access_token, token_type, refresh_token, expiry, expires_in },
 * auth_method, id_token_email }` (and optionally `id_token` JWT).
 */
function fields(value: string): { email?: string; refresh?: string; subject?: string } {
	try {
		const data = JSON.parse(value) as Record<string, unknown> | null;
		if (!data || typeof data !== "object" || Array.isArray(data)) return {};
		const text = (...candidates: unknown[]) =>
			candidates.find((entry): entry is string => typeof entry === "string" && Boolean(entry));
		const token =
			data.token && typeof data.token === "object" && !Array.isArray(data.token)
				? (data.token as Record<string, unknown>)
				: {};
		const email =
			text(data.email, data.user_email, data.userEmail, data.account, data.id_token_email) ??
			undefined;
		const refresh = text(token.refresh_token, data.refresh_token, data.refreshToken) ?? undefined;
		const rawIdToken = text(token.id_token, data.id_token, data.idToken);
		const payload = rawIdToken?.split(".")[1];
		if (payload && payload.length <= 8192) {
			try {
				const claim = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as {
					sub?: unknown;
					email?: unknown;
				} | null;
				if (typeof claim?.sub === "string" && claim.sub) {
					return {
						subject: claim.sub,
						refresh,
						email: email ?? (typeof claim.email === "string" ? claim.email : undefined),
					};
				}
			} catch {
				// Unparseable JWT payload; fall back to email / refresh token.
			}
		}
		return { email, refresh };
	} catch {
		return {};
	}
}

export function identifyCredential(value: string): { id: string; email?: string } | null {
	const { email, refresh, subject } = fields(value);
	const key = subject
		? `sub:${subject}`
		: email
			? `email:${email.toLowerCase()}`
			: refresh
				? `refresh:${refresh}`
				: null;
	return key ? { id: digest(key), email: email?.slice(0, 320) } : null;
}

function backupIdentity(value: string): Pick<AgyAccount, "id" | "email"> {
	return identifyCredential(value) ?? { id: `unknown-${digest(value)}` };
}

function matchesCredential(
	current: AgyKeyringCredential | null,
	expected: AgyKeyringCredential,
): boolean {
	if (!current?.value) return false;
	const refresh = fields(expected.value).refresh;
	return refresh ? fields(current.value).refresh === refresh : current.value === expected.value;
}

function indexDirectory(): string {
	return join(getNarraforkHome(), "antigravity");
}

const MAX_ACCOUNTS = 64;
let cachedDiskIndex: { dir: string; index: AgyAccountIndex } | null = null;

function parseAccountIndex(raw: unknown): AgyAccountIndex {
	const value = raw as AgyAccountIndex | null;
	if (!value || !Array.isArray(value.accounts) || value.accounts.length > MAX_ACCOUNTS) {
		throw new Error("Antigravity 账号索引无效");
	}
	return {
		accounts: value.accounts.map(({ id, email, note, disabled, updatedAt }) => ({
			id,
			email,
			...(typeof note === "string" && note ? { note } : {}),
			...(disabled === true ? { disabled: true } : {}),
			updatedAt,
		})),
		activeId: value.activeId,
		switchIncomplete: value.switchIncomplete,
	};
}

const diskStore: AgyAccountStorage = {
	isSupported: isAgyKeyringSupported,
	async load() {
		const dir = indexDirectory();
		try {
			const parsed = parseAccountIndex(
				JSON.parse(await readFile(join(dir, "accounts-index.json"), "utf8")),
			);
			cachedDiskIndex = { dir, index: parsed };
			return parsed;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				const empty: AgyAccountIndex = { accounts: [] };
				cachedDiskIndex = { dir, index: empty };
				return empty;
			}
			throw error;
		}
	},
	async save(state) {
		const root = indexDirectory();
		await mkdir(root, { recursive: true });
		const file = join(root, "accounts-index.json");
		const temporary = `${file}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(state), { flag: "wx", mode: 0o600 });
			await rename(temporary, file);
			cachedDiskIndex = { dir: root, index: parseAccountIndex(state) };
		} finally {
			await rm(temporary, { force: true });
		}
	},
	readCredential: readAgyCredential,
	writeCredential: writeAgyCredential,
	deleteCredential: deleteAgyAccountCredential,
};

/**
 * Synchronous best-effort lookup of a human-readable display name (`note` or `email`)
 * for an Antigravity account id, used by Usage History and diagnostic dump projections.
 */
export function peekAgyAccountDisplayName(accountId: string): string | undefined {
	if (!accountId) return undefined;
	const dir = indexDirectory();
	let index = cachedDiskIndex?.dir === dir ? cachedDiskIndex.index : undefined;
	if (!index) {
		try {
			index = parseAccountIndex(JSON.parse(readFileSync(join(dir, "accounts-index.json"), "utf8")));
			cachedDiskIndex = { dir, index };
		} catch {
			return undefined;
		}
	}
	const account = index.accounts.find((entry) => entry.id === accountId);
	if (!account) return undefined;
	return account.note?.trim() || account.email?.trim() || undefined;
}

export class AgyAccounts {
	constructor(private readonly store: AgyAccountStorage = diskStore) {}

	async isKeyringAvailable(): Promise<boolean> {
		if (!this.store.isSupported) return true;
		return this.store.isSupported();
	}

	state(): Promise<AgyAccountIndex> {
		return this.store.load();
	}

	async currentFingerprint(): Promise<string | undefined> {
		if (!(await this.isKeyringAvailable())) return undefined;
		const value = (await this.store.readCredential())?.value;
		return value ? digest(value) : undefined;
	}

	async captureCurrent(): Promise<AgyAccount | null> {
		if (!(await this.isKeyringAvailable())) return null;
		const current = await this.store.readCredential();
		if (!current?.value) return null;
		return this.capture(await this.store.load(), current);
	}

	/**
	 * Sync the live CLI keyring entry into NarraFork's account index.
	 *
	 * Users may log in directly via `agy` outside NF; syncing automatically makes that account
	 * immediately visible and sets `activeId`. On platforms without keyring support, safely
	 * returns the existing index without throwing.
	 */
	async syncCurrent(): Promise<AgyAccountIndex> {
		const index = await this.store.load();
		if (!(await this.isKeyringAvailable())) return index;
		const current = await this.store.readCredential();
		if (!current?.value) return index;
		const identity = identifyCredential(current.value);
		if (!identity) return index;
		const existing = index.accounts.find((account) => account.id === identity.id);
		if (!existing) {
			await this.capture(index, current);
			return this.store.load();
		}
		// Keep backup credential fresh (e.g. rotated refresh/access token) and align activeId.
		await this.store.writeCredential(current, existing.id).catch(() => undefined);
		if (index.activeId !== identity.id || (!existing.email && identity.email)) {
			if (!existing.email && identity.email) existing.email = identity.email;
			index.activeId = identity.id;
			await this.store.save(index);
		}
		return index;
	}

	private async capture(
		index: AgyAccountIndex,
		credential: AgyKeyringCredential,
	): Promise<AgyAccount> {
		const identity = backupIdentity(credential.value);
		const existing = index.accounts.find((account) => account.id === identity.id);
		if (!existing && index.accounts.length >= MAX_ACCOUNTS) {
			throw new Error("Antigravity 已保存账号数量超限");
		}
		const account: AgyAccount = {
			...identity,
			email: identity.email ?? existing?.email,
			...(existing?.note ? { note: existing.note } : {}),
			...(existing?.disabled ? { disabled: true } : {}),
			updatedAt: new Date().toISOString(),
		};
		await this.store.writeCredential(credential, account.id);
		index.accounts = [...index.accounts.filter((entry) => entry.id !== account.id), account];
		index.activeId = account.id;
		await this.store.save(index);
		return account;
	}

	async switchTo(id: string): Promise<void> {
		if (!(await this.isKeyringAvailable())) {
			throw new Error("当前环境不支持系统钥匙串，无法切换 Antigravity 账号");
		}
		const index = await this.store.load();
		if (!index.accounts.some((account) => account.id === id)) {
			throw new Error("未找到此 Antigravity 账号");
		}
		const current = await this.store.readCredential();
		if (current?.value) await this.capture(index, current);
		const target = await this.store.readCredential(id);
		if (!target?.value || backupIdentity(target.value).id !== id) {
			throw new Error("目标账号没有可核验的凭据副本");
		}
		if (!matchesCredential(current, target)) {
			index.switchIncomplete = id;
			await this.store.save(index);
			const latest = await this.store.readCredential();
			if (latest?.value !== current?.value) {
				if (latest?.value) await this.capture(index, latest);
				throw new Error("Antigravity 当前凭据正在变化，未覆盖钥匙串");
			}
			await this.store.writeCredential(target);
			let verified = false;
			for (let i = 0; i < 2 && !verified; i++) {
				verified = matchesCredential(await this.store.readCredential(), target);
			}
			if (!verified) {
				throw new Error("换号后未能核验 Antigravity 账号，未重复覆盖钥匙串");
			}
		}
		index.activeId = id;
		delete index.switchIncomplete;
		await this.store.save(index);
	}

	/** Pick the next enabled account not in `excludeIds` for quota failover. */
	async nextFailoverAccount(excludeIds: ReadonlySet<string>): Promise<AgyAccount | null> {
		if (!(await this.isKeyringAvailable())) return null;
		const index = await this.store.load();
		if (index.switchIncomplete) return null;
		const enabled = index.accounts.filter((a) => !a.disabled && !excludeIds.has(a.id));
		if (enabled.length === 0) return null;
		// Rotate starting after activeId so accounts cycle fairly.
		if (index.activeId) {
			const all = index.accounts;
			const startIdx = all.findIndex((a) => a.id === index.activeId);
			if (startIdx >= 0) {
				for (let offset = 1; offset <= all.length; offset++) {
					const candidate = all[(startIdx + offset) % all.length];
					if (candidate && !candidate.disabled && !excludeIds.has(candidate.id)) {
						return candidate;
					}
				}
			}
		}
		return enabled[0] ?? null;
	}

	async setNote(id: string, note: string): Promise<AgyAccountIndex> {
		const index = await this.store.load();
		const account = index.accounts.find((entry) => entry.id === id);
		if (!account) throw new Error("未找到此 Antigravity 账号");
		const trimmed = note.trim().slice(0, 120);
		if (trimmed) account.note = trimmed;
		else delete account.note;
		await this.store.save(index);
		return index;
	}

	async setEnabled(id: string, enabled: boolean): Promise<AgyAccountIndex> {
		const index = await this.store.load();
		const account = index.accounts.find((entry) => entry.id === id);
		if (!account) throw new Error("未找到此 Antigravity 账号");
		if (enabled) delete account.disabled;
		else account.disabled = true;
		await this.store.save(index);
		return index;
	}

	async remove(id: string): Promise<void> {
		const index = await this.store.load();
		if (!index.accounts.some((account) => account.id === id)) return;
		if (await this.isKeyringAvailable()) {
			await this.store.deleteCredential(id);
			if (index.activeId === id) await this.store.deleteCredential();
		}
		index.accounts = index.accounts.filter((account) => account.id !== id);
		if (index.activeId === id) delete index.activeId;
		if (index.switchIncomplete === id) delete index.switchIncomplete;
		await this.store.save(index);
	}
}

export const agyAccounts = new AgyAccounts();

export function isQuotaExhaustedError(error: unknown): boolean {
	const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
	const data =
		error instanceof AgyTransportError
			? (error.data as { reason?: unknown } | undefined)
			: undefined;
	return (
		data?.reason === "QUOTA_EXCEEDED" ||
		data?.reason === "QUOTA_EXHAUSTED" ||
		data?.reason === "RESOURCE_EXHAUSTED" ||
		/\bquota\b.{0,120}\b(?:exhausted|exceeded|depleted|reached)\b|\b(?:exhausted|exceeded|used up|reached)\b.{0,120}\bquota\b|RESOURCE_EXHAUSTED|配额(?:已)?(?:耗尽|用完|超出)/i.test(
			message,
		)
	);
}

export function isAgyAuthError(error: unknown): boolean {
	const message = typeof error === "string" ? error : error instanceof Error ? error.message : "";
	const code = error instanceof AgyTransportError ? error.code : undefined;
	if (code === -32000 && /auth|login|unauthenticated|credential/i.test(message)) return true;
	return /\b(?:login required|not logged in|unauthenticated|authentication required|invalid_grant|re-?authenticate)\b|需要登录|未登录/i.test(
		message,
	);
}
