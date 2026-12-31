import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
	type Dir,
	type Dirent,
	existsSync,
	mkdirSync,
	opendirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { copyFile, lstat, open, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseStoredFileOpenConfig } from "@shared/file-open";
import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import { db } from "../db";
import { userPreferences } from "../db/schema";
import { readQuery } from "../db/worker-read";
import { LOCAL_DEVICE_ID } from "../lib/agent/execution/backend";
import { localBackend } from "../lib/agent/execution/local-backend";
import {
	applyLineEnding,
	decodeFileBytesAs,
	detectFileEncoding,
	detectLineEnding,
	encodeFileBytesAs,
	looksBinary,
	normalizeLineEndings,
} from "../lib/agent/tools/encoding";
import { requestFileLineStats } from "../lib/agent/tools/file-diff-stats-worker";
import { getClientIp, isLocalMachineAddress } from "../lib/client-ip";
import { buildAttachmentDisposition } from "../lib/content-disposition";
import { requestDocumentAsset, requestDocumentPreview } from "../lib/document-preview/client";
import { MAX_DOCUMENT_BYTES, OMITTED_DOCUMENT_IMAGE_MIMES } from "../lib/document-preview/limits";
import { AppError, ValidationError } from "../lib/errors";
import { claimDownloadTicket, issueDownloadTicket } from "../lib/fs-download-ticket";
import {
	isSecretPlatformPath,
	isSecretUserPath,
	SECRET_PATH_REFUSAL,
} from "../lib/fs-secret-paths";
import { checkWriteBoundary, describeWriteRefusal } from "../lib/fs-write-boundary";
import { PROJECT_PROMPT_FILENAMES } from "../lib/global-prompt-paths";
import { generateId } from "../lib/id";
import { clearInstructionFileCache } from "../lib/instruction-file-cache";
import { logger } from "../lib/logger";
import { requireNarratorAccess } from "../lib/narrator-access";
import {
	defaultOpenExternalDeps,
	isRegularFileSync,
	openFileWithExternalOpener,
	realpathOrNull,
} from "../lib/open-external";
import { getHome, IS_LINUX, IS_MACOS, IS_WINDOWS } from "../lib/platform";
import { decodeUtf8Prefix, MAX_PROJECT_INSTRUCTIONS_BYTES } from "../lib/read-file-capped";
import { buildRevealUri, issueRevealToken } from "../lib/reveal-protocol";
import { ensureRevealProtocolRegistered } from "../lib/reveal-protocol-registration";
import { getLocalServerOrigin } from "../lib/server-restart";
import { settings } from "../lib/settings";
import { sanitizeSvg } from "../lib/svg-sanitize";
import {
	fsDeleteSchema,
	fsRenameSchema,
	fsTransferSchema,
	fsWriteSchema,
	projectPromptReadSchema,
	projectPromptWriteSchema,
} from "../lib/validators/fs";
import { readLegacyFilePanel } from "../services/editor-document-panel";
import type { EditorActor } from "../services/editor-document-service";
import { recordAttribution } from "../services/file-attribution-service";
import { LocalFileValidationError } from "../services/file-change-local-io";
import {
	EditorFileChangeUncertainError,
	executeEditorFileChange,
	type FileChangeCompletion,
} from "../services/file-change-runtime";
import { copyFileToSystemClipboard } from "../services/file-clipboard";
import { resolveNarratorProjectId } from "../services/narrator-project";
import { findProjectDirCandidates, getProjectDirStatus } from "../services/project-dir";
import { closeClaim, openClaim, sealClaim } from "../services/worktree-write-claims";

export const fsRoutes = new Hono();

/**
 * GET /api/fs/browse?path=...&showHidden=1&includeFiles=1
 *
 * List directories under the given path. If no path is provided, returns
 * the user's home directory contents. On Windows with no path, also
 * returns available drive letters as top-level entries.
 *
 * Pass showHidden=1 to include hidden directories (dotfiles on Unix).
 *
 * Pass includeFiles=1 to also list regular files (and symlinks resolving to
 * files), each marked `isDirectory: false`. Opt-in rather than the default
 * because this route's original and still-dominant caller is the directory
 * PICKER, whose every entry must be selectable as a directory — returning files
 * there would offer choices that fail on click. The file tree is the caller that
 * needs both kinds, so it asks for both.
 *
 * The response carries `truncated: true` when some child of the directory is not
 * in `entries` (see the caps in {@link listDirs}); `entries.length` is then a
 * floor, not the directory's size. Both clients already slice long listings for
 * display, so they must not read the returned count as complete.
 */
fsRoutes.get("/browse", (c) => {
	const rawPath = c.req.query("path");
	const showHidden = c.req.query("showHidden") === "1";
	const includeFiles = c.req.query("includeFiles") === "1";
	const isWin = process.platform === "win32";
	const drives = isWin ? getWindowsDrives() : [];

	// No path: on Windows show drives only; on Unix show home contents
	if (!rawPath) {
		if (isWin) {
			return c.json({ path: null, entries: [], drives, truncated: false, sep });
		}
		const home = homedir();
		const listing = listDirs(home, showHidden, includeFiles);
		const parent = getParent(home, isWin);
		return c.json({ ...listing, path: home, drives, parent, sep });
	}

	const absPath = resolve(rawPath);
	if (!existsSync(absPath)) {
		// Distinct code: the directory browser steps up to an existing parent on it.
		throw new ValidationError(`Path does not exist: ${absPath}`, "PATH_NOT_FOUND");
	}

	try {
		const s = statSync(absPath);
		if (!s.isDirectory()) {
			throw new ValidationError(`Not a directory: ${absPath}`);
		}
	} catch (err) {
		if (err instanceof ValidationError) throw err;
		throw new ValidationError(`Cannot access: ${absPath}`);
	}

	const listing = listDirs(absPath, showHidden, includeFiles);
	// Compute parent (null if at root)
	const parent = getParent(absPath, isWin);

	return c.json({ ...listing, path: absPath, drives, parent, sep });
});

/**
 * GET /api/fs/project-dir
 *
 * Whether the instance's default project directory is set and exists. Clients use it
 * to ask the user for a working directory instead of creating sessions in a folder
 * that is unset or gone. One `stat`; safe to poll.
 */
fsRoutes.get("/project-dir", (c) => {
	return c.json(getProjectDirStatus(settings.paths.defaultProjectDir, getHome()));
});

/**
 * GET /api/fs/project-dir/candidates
 *
 * Existing folders under home that look like where the user keeps code (conventional
 * names in any case, or folders already holding several git repositories), to offer
 * when choosing the default project directory. Bounded async scan; see project-dir.ts.
 */
fsRoutes.get("/project-dir/candidates", async (c) => {
	return c.json({ candidates: await findProjectDirCandidates(getHome()) });
});

/**
 * GET /api/fs/shortcuts
 *
 * Return well-known quick-access directories (home, desktop, documents, downloads, root).
 * Uses platform-specific APIs to resolve actual paths:
 * - Linux: XDG user-dirs ($XDG_DESKTOP_DIR etc., falls back to ~/Desktop)
 * - macOS: ~/Desktop, ~/Documents, ~/Downloads (standard on macOS)
 * - Windows: PowerShell [Environment]::GetFolderPath (no USERPROFILE concatenation fallback)
 *
 * Only includes paths that actually exist on the system.
 */
fsRoutes.get("/shortcuts", (c) => {
	const home = homedir();
	const isWin = process.platform === "win32";

	const desktop = resolveUserDir("desktop", home);
	const documents = resolveUserDir("documents", home);
	const downloads = resolveUserDir("downloads", home);

	const candidates: { key: string; path: string }[] = [{ key: "home", path: home }];

	if (desktop) candidates.push({ key: "desktop", path: desktop });
	if (documents) candidates.push({ key: "documents", path: documents });
	if (downloads) candidates.push({ key: "downloads", path: downloads });

	if (!isWin) {
		candidates.push({ key: "root", path: "/" });
	}

	const shortcuts = candidates.filter((c) => {
		try {
			return existsSync(c.path) && statSync(c.path).isDirectory();
		} catch {
			return false;
		}
	});

	const drives = isWin ? getWindowsDrives() : [];

	return c.json({ shortcuts, drives, sep });
});

/**
 * POST /api/fs/mkdir
 *
 * Create a new directory. Body: { parent: string, name: string }
 */
fsRoutes.post("/mkdir", async (c) => {
	const body = await c.req.json<{ parent?: string; name?: string }>();
	const { parent, name } = body;

	if (!parent || !name) {
		throw new ValidationError("parent and name are required");
	}

	// Validate folder name: no path separators or special chars
	const invalidChars = /[/\\<>:"|?*]/;
	const hasControlChars = [...name].some((ch) => ch.charCodeAt(0) < 32);
	if (invalidChars.test(name) || hasControlChars) {
		throw new ValidationError("Invalid folder name");
	}

	const absParent = resolve(parent);
	if (!existsSync(absParent) || !statSync(absParent).isDirectory()) {
		throw new ValidationError(`Parent directory does not exist: ${absParent}`);
	}

	const newPath = join(absParent, name);
	if (existsSync(newPath)) {
		throw new ValidationError(`Already exists: ${basename(newPath)}`);
	}

	mkdirSync(newPath);
	return c.json({ path: newPath });
});

// ── Human file operations on one entry ───────────────────────────────────────
//
// Renaming, deleting, copying and moving are the entry-level actions the file tree's
// context menu offers. They go through the same WRITE allow-list as `/fs/write`
// (`checkWriteBoundary`), not through the read deny-list: deleting a `.bashrc` or
// overwriting a git hook is the same escalation writing one is, and the read path's
// deny-list was never a sandbox. Every operation therefore requires the narrator whose
// workspace bounds it, and both ends of it (source and destination) are checked.
//
// Like `/fs/write`, each operation is bracketed by a worktree write claim and recorded
// as a `human` change. A rename, delete or paste changes file contents just as a save
// does: without the claim, a Bash call running at the same time would own the change in
// its tree delta, and reverting that call would bring back the file the person deleted.

interface WritableScope {
	cwd: string;
	roots: readonly string[];
}

/** The writable roots that bound one human file mutation, after authorizing the caller. */
async function writableScope(c: Context, narratorId: string): Promise<WritableScope> {
	const narrator = await requireNarratorAccess(c, narratorId, "write");
	const cwd = narrator.cwd?.trim();
	if (!cwd) throw new ValidationError("This narrator has no workspace to modify");
	// `?? []` for the same reason as in `/fs/write`: a settings object built without
	// `deepMerge` would otherwise spread `undefined` and throw on every request.
	return { cwd, roots: [cwd, ...(settings.paths.extraWritableDirs ?? [])] };
}

/**
 * Run one human entry operation inside a write claim on the paths it changes.
 *
 * `changed` are the entries the person acted on and get a `human` attribution; `scratch`
 * are temporary names the operation may create and remove, claimed so a concurrent Bash
 * call cannot own them either. Paths outside the workspace carry no tree claim, as in
 * `/fs/write`.
 */
async function asHumanEntryChange<T>(
	c: Context,
	narratorId: string,
	cwd: string,
	paths: { changed: readonly string[]; scratch?: readonly string[] },
	run: () => Promise<T>,
): Promise<T> {
	const canonicalCwd = (await localBackend.resolvePathIdentity(cwd)).canonicalPath;
	const inWorktree = (absPath: string): string[] => {
		const rel = relative(canonicalCwd, absPath);
		if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return [];
		return [rel.split(sep).join("/")];
	};
	const changed = paths.changed.flatMap(inWorktree);
	const claimed = [...changed, ...(paths.scratch ?? []).flatMap(inWorktree)];
	const claimId = `human-${generateId()}`;
	if (claimed.length > 0) openClaim(cwd, narratorId, claimId, claimed);
	let result: T;
	try {
		result = await run();
	} catch (error) {
		try {
			if (claimed.length > 0) sealClaim(cwd, claimId);
		} catch (sealError) {
			logger.debug("Sealing entry claim failed", { claimId, error: String(sealError) });
		}
		throw error;
	}
	if (claimed.length === 0) return result;
	try {
		closeClaim(cwd, claimId, changed);
	} catch (error) {
		logger.debug("Closing entry claim failed", { claimId, error: String(error) });
	}
	const userId = c.get("user").sub;
	await Promise.all(
		changed.map((filePath) =>
			recordAttribution({ workspacePath: cwd, filePath, userId, action: "human" }),
		),
	);
	try {
		const { invalidateWorkspaceTreeCache } = await import("../services/narrator-session-state");
		invalidateWorkspaceTreeCache(cwd);
	} catch (error) {
		logger.debug("Tree cache invalidation failed after entry change", { error: String(error) });
	}
	return result;
}

/**
 * Put `staged` at `target`, replacing a regular file already there.
 *
 * A plain `rename` replaces atomically where the platform allows it. Where it refuses an
 * existing target (Windows with some filesystems), the old file is moved aside first and
 * put back if the second rename fails, so the replaced file is never lost to a failure.
 */
async function replaceEntry(staged: string, target: string): Promise<void> {
	try {
		await rename(staged, target);
		return;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if ((code !== "EEXIST" && code !== "EPERM") || !existsSync(target)) throw error;
	}
	const aside = join(dirname(target), `.nf-replaced-${generateId()}`);
	await rename(target, aside);
	try {
		await rename(staged, target);
	} catch (error) {
		await rename(aside, target).catch(() => {});
		throw error;
	}
	await unlink(aside).catch(() => {});
}

/**
 * The two spellings of one authorized path.
 *
 * `physical` is what `/fs/write` acts on: `writeFile` follows a symlink, so the bytes land
 * wherever the link points. `lexical` is the path as asked for, and it is what a rename or
 * an `unlink` must operate on — those act on the LINK itself, and using the resolved path
 * would move or delete the file the user pointed at instead of the entry they named.
 *
 * After an `allowed` decision both are safe to use: `checkWriteBoundary` already refused a
 * link whose target escapes the allowed roots (`escapes-via-symlink`, which no confirmation
 * can override), so the parent chain the lexical path walks through is contained.
 */
interface AuthorizedPath {
	lexical: string;
	physical: string;
}

function authorizeWritablePath(rawPath: string, roots: readonly string[]): AuthorizedPath {
	const decision = checkWriteBoundary(rawPath, roots);
	if (!decision.allowed || !decision.physicalPath) {
		throw new WriteRefusedError(describeWriteRefusal(decision.reason ?? "unresolvable"));
	}
	return { lexical: resolve(rawPath), physical: decision.physicalPath };
}

/** One existing entry, or a 400 naming what was wrong instead of a bare ENOENT. */
async function existingEntry(absPath: string): Promise<Awaited<ReturnType<typeof lstat>>> {
	try {
		return await lstat(absPath);
	} catch {
		throw new ValidationError(`Path does not exist: ${absPath}`);
	}
}

/**
 * POST /api/fs/rename
 *
 * Body: { narratorId, path, name }
 *
 * Renames one entry IN PLACE: the parent directory is taken from `path`, never from the
 * client, so a rename cannot become a move. Only files and symlinks are accepted, like
 * the menu that calls it: renaming a directory can pull the working directory out from
 * under another session or worktree, which needs the retirement path, not a rename.
 *
 * A change of case only (`Foo.txt` → `foo.txt`) names the same entry on a case-insensitive
 * filesystem; it is still renamed, rather than refused as taken or skipped as a no-op.
 */
fsRoutes.post("/rename", async (c) => {
	const parsed = fsRenameSchema.safeParse(await readJsonBody(c.req));
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid request body");
	}
	const body = parsed.data;
	const { cwd, roots } = await writableScope(c, body.narratorId);

	const source = authorizeWritablePath(body.path, roots);
	const sourceInfo = await existingEntry(source.lexical);
	if (sourceInfo.isDirectory()) {
		throw new AppError("Only files can be renamed", 422, "UNSUPPORTED_ENTRY");
	}
	const target = authorizeWritablePath(join(dirname(source.lexical), body.name), roots);
	if (basename(source.lexical) === body.name) return c.json({ ok: true, path: source.lexical });
	// Everything below names ENTRIES (`lexical`), never resolved paths: a symlink at either
	// name resolves to its referent, and acting on that would rename or replace a file the
	// person never selected. The lexical target also keeps the requested spelling, which a
	// case-only rename needs on a case-insensitive filesystem.
	const targetInfo = await lstat(target.lexical).catch(() => null);
	// The only taken name that is not a conflict is the source itself under another case.
	// A hard link shares the inode too, but under a different name it is a separate entry.
	const caseOnly = basename(source.lexical).toLowerCase() === body.name.toLowerCase();
	const sameEntry =
		caseOnly &&
		(localBackend.paths.equals(source.lexical, target.lexical) ||
			(targetInfo !== null &&
				targetInfo.ino !== 0 &&
				targetInfo.ino === sourceInfo.ino &&
				targetInfo.dev === sourceInfo.dev));
	if (targetInfo && !sameEntry) {
		throw new AppError(`Already exists: ${body.name}`, 409, "ALREADY_EXISTS");
	}

	const canonicalParent = await realpath(dirname(source.lexical));
	await asHumanEntryChange(
		c,
		body.narratorId,
		cwd,
		{
			changed: [join(canonicalParent, basename(source.lexical)), join(canonicalParent, body.name)],
		},
		async () => {
			try {
				await rename(source.lexical, target.lexical);
			} catch (error) {
				// A cross-device rename cannot be done in one call; saying so beats a raw EXDEV.
				if ((error as NodeJS.ErrnoException)?.code === "EXDEV") {
					throw new AppError("Cannot rename across filesystems", 422, "CROSS_DEVICE");
				}
				throw new AppError(
					error instanceof Error ? error.message : String(error),
					422,
					"RENAME_FAILED",
				);
			}
		},
	);
	return c.json({ ok: true, path: target.lexical });
});

/**
 * POST /api/fs/transfer
 *
 * Body: { narratorId, path, targetDir, mode: "copy" | "move", overwrite?: boolean }
 *
 * The paste half of the tree's clipboard. `targetDir` is where the entry lands, and the
 * destination NAME is always the source's own: paste never renames.
 *
 * Only regular files are accepted. Copying a directory means copying a whole subtree in
 * one request, which needs progress, cancellation and a size budget of its own before it
 * can exist honestly (see the main-thread rules in CLAUDE.md); a symlink is refused for a
 * different reason — `copyFile` follows it, so the bytes written would be those of a file
 * the user pointed at rather than the entry they named.
 *
 * A taken destination answers 409 ALREADY_EXISTS and is replaced only when the caller
 * repeats the request with `overwrite`. That two-step is deliberate: replacing a file is
 * the one thing a paste can do that a user cannot undo, so the client must have shown
 * WHICH name is being taken before the bytes are gone. What may be replaced is a regular
 * file — a directory or a symlink at that name is refused even with `overwrite`, because
 * "replace this file" must not become "delete this subtree" or "unlink the link and drop
 * whatever was behind it".
 *
 * The new bytes are written under a temporary name in the target directory and renamed
 * into place, so a failed copy (a full disk, a cross-device move) leaves the file that was
 * going to be replaced exactly as it was.
 *
 * `copyFile`/`rename` are the async promises API: a synchronous copy of a large file on
 * the server's only JS thread would stall every other request for its duration.
 */
fsRoutes.post("/transfer", async (c) => {
	const parsed = fsTransferSchema.safeParse(await readJsonBody(c.req));
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid request body");
	}
	const body = parsed.data;
	const { cwd, roots } = await writableScope(c, body.narratorId);

	const source = authorizeWritablePath(body.path, roots);
	const sourceInfo = await existingEntry(source.lexical);
	if (sourceInfo.isDirectory()) {
		throw new AppError("Only files can be copied or moved", 422, "UNSUPPORTED_ENTRY");
	}
	if (sourceInfo.isSymbolicLink()) {
		throw new AppError(
			"Symbolic links cannot be copied or moved through this API",
			422,
			"UNSUPPORTED_ENTRY",
		);
	}

	const targetDir = authorizeWritablePath(body.targetDir, roots);
	const targetDirInfo = await existingEntry(targetDir.physical);
	if (!targetDirInfo.isDirectory()) {
		throw new ValidationError(`Not a directory: ${targetDir.physical}`);
	}
	const target = authorizeWritablePath(join(targetDir.physical, basename(source.physical)), roots);
	// A cut pasted into its own directory names the source itself: same folder, same name.
	// It is reported like any other taken destination so the caller's overwrite flow runs,
	// but the replacement must NEVER touch the bytes — an `unlink` here would delete the
	// file the transfer is about to read.
	// The destination is the ENTRY at that name (`lexical`): a symlink there must be
	// refused below, not followed to overwrite whatever file it points at.
	const sameEntry = localBackend.paths.equals(source.physical, target.lexical);
	const destinationInfo = await lstat(target.lexical).catch(() => null);
	const destinationExists = destinationInfo !== null;
	if (destinationExists && !body.overwrite) {
		throw new AppError(`Already exists: ${basename(target.lexical)}`, 409, "ALREADY_EXISTS");
	}
	if (sameEntry) {
		// Confirmed "replace" of a file with itself: the bytes are already what they would
		// be. Succeeding without a write is the only safe answer — and it is the truth.
		return c.json({ ok: true, path: target.lexical });
	}
	if (destinationInfo) {
		if (destinationInfo.isDirectory() || destinationInfo.isSymbolicLink()) {
			throw new AppError("Only a regular file can be replaced", 422, "UNSUPPORTED_ENTRY");
		}
	}

	// A short name of its own: deriving it from the file name would push a long but valid
	// name past the filesystem's 255-byte limit.
	const staged = join(targetDir.physical, `.nf-partial-${generateId()}`);
	const copyIntoPlace = async () => {
		await copyFile(source.physical, staged);
		await replaceEntry(staged, target.lexical);
	};
	await asHumanEntryChange(
		c,
		body.narratorId,
		cwd,
		{
			changed: body.mode === "move" ? [source.physical, target.lexical] : [target.lexical],
			scratch: [staged],
		},
		async () => {
			try {
				if (body.mode === "copy") {
					await copyIntoPlace();
				} else {
					try {
						await replaceEntry(source.physical, target.lexical);
					} catch (error) {
						// Same filesystem in practice; across devices rename is impossible, so the
						// move becomes a copy followed by a delete of the original.
						if ((error as NodeJS.ErrnoException)?.code !== "EXDEV") throw error;
						await copyIntoPlace();
						await unlink(source.physical);
					}
				}
			} catch (error) {
				await unlink(staged).catch(() => {});
				throw new AppError(
					error instanceof Error ? error.message : String(error),
					422,
					"TRANSFER_FAILED",
				);
			}
		},
	);
	return c.json({ ok: true, path: target.lexical });
});

/**
 * POST /api/fs/delete
 *
 * Body: { narratorId, path }
 *
 * One FILE entry. A directory is refused rather than removed recursively: the menu this
 * serves is drawn on files only, and "delete this file" must never be able to become
 * "delete this subtree" because a path happened to name a directory.
 *
 * A symlink is refused as well, and for a subtler reason than the directory rule: the
 * authorized operand here is the RESOLVED path, so unlinking a link would delete the file
 * it points at — inside the workspace, and quite unlike what the row says. Refusing keeps
 * the operand and the visible entry the same file.
 */
fsRoutes.post("/delete", async (c) => {
	const parsed = fsDeleteSchema.safeParse(await readJsonBody(c.req));
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid request body");
	}
	const body = parsed.data;
	const { cwd, roots } = await writableScope(c, body.narratorId);

	const target = authorizeWritablePath(body.path, roots);
	const info = await existingEntry(target.lexical);
	if (info.isDirectory() || info.isSymbolicLink()) {
		throw new AppError("Only regular files can be deleted", 422, "UNSUPPORTED_ENTRY");
	}

	await asHumanEntryChange(c, body.narratorId, cwd, { changed: [target.physical] }, async () => {
		try {
			await unlink(target.physical);
		} catch (error) {
			throw new AppError(
				error instanceof Error ? error.message : String(error),
				422,
				"DELETE_FAILED",
			);
		}
	});
	return c.json({ ok: true });
});

/**
 * POST /api/fs/reveal
 *
 * Open an existing regular file or directory in the system file manager.
 * Body: { path: string }
 *
 * - macOS: `open -R <file>` or `open <directory>`
 * - Windows: `explorer /select, <file>` or `explorer <directory>`
 * - Linux desktop: `xdg-open <file's parent>` or `xdg-open <directory>` (requires xdg-utils)
 *
 * On Windows, for a browser on this machine, nothing is launched here: the response carries a
 * one-time `protocolUrl` for the browser to open, so Explorer is started by a process the user's
 * click activated and can take the foreground (see lib/reveal-protocol.ts).
 */
fsRoutes.post("/reveal", async (c) => {
	const body = await c.req.json<{ path?: string }>();
	const { path: rawPath } = body;

	if (!rawPath) {
		throw new ValidationError("path is required");
	}

	const absPath = resolve(rawPath);
	if (!existsSync(absPath)) {
		throw new ValidationError(`File or directory does not exist: ${absPath}`);
	}
	const stats = statSync(absPath);
	const selectFile = stats.isFile();
	if (!selectFile && !stats.isDirectory()) {
		throw new ValidationError(`Not a file or directory: ${absPath}`);
	}

	// A remote browser would activate the protocol on its own machine, so it keeps the direct launch.
	if (IS_WINDOWS && isLocalMachineAddress(getClientIp(c))) {
		const origin = getLocalServerOrigin();
		if (origin && ensureRevealProtocolRegistered(origin)) {
			return c.json({
				ok: true,
				protocolUrl: buildRevealUri(issueRevealToken({ path: absPath, selectFile })),
			});
		}
	}

	let cmd: string;
	let args: string[];

	if (IS_MACOS) {
		cmd = "open";
		args = selectFile ? ["-R", absPath] : [absPath];
	} else if (IS_WINDOWS) {
		cmd = "explorer";
		args = selectFile ? ["/select,", absPath] : [absPath];
	} else if (IS_LINUX) {
		cmd = "xdg-open";
		args = [selectFile ? dirname(absPath) : absPath];
	} else {
		throw new ValidationError("Opening file manager is not supported on this platform");
	}

	// Wait only for launch, not for the desktop window to close. Handle ENOENT
	// (e.g. missing xdg-utils) as an API error rather than an unhandled child error.
	//
	// 这里不能加 windowsHide：explorer / open / xdg-open 都是"拉起文件管理器窗口"，
	// 隐藏窗口会让它表现为点了没反应（GUI 程序没有控制台可隐藏）。
	await new Promise<void>((resolve, reject) => {
		const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
		child.once("error", (error) => {
			reject(new AppError(`Could not launch file manager (${cmd}): ${error.message}`, 500));
		});
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});

	return c.json({ ok: true });
});

/**
 * POST /api/fs/copy-file-to-clipboard
 *
 * Put a file on THIS machine's OS clipboard, so the user can paste it into a file manager and
 * get the file itself. Body: { path: string }
 *
 * The browser cannot do this — `navigator.clipboard.write` only accepts text/HTML/PNG — while the
 * process that already holds the file can do it with one helper call. The clipboard involved is
 * the server machine's, so this is only meaningful for a browser running on that machine: a
 * remote caller would copy the file onto someone else's clipboard and see nothing happen. Hence
 * the `isLocalMachineAddress` refusal. The menu may also show the action when the user has opted
 * into "treat as local access"; that preference is not a credential, so a remote browser still
 * gets 403 here.
 *
 * The response is deliberately only `{ ok: true }`: the copy is not observable from here, and
 * reporting success is honest because the helper exits 0 only after taking the clipboard.
 */
/**
 * POST /api/fs/open-external
 *
 * Open an existing regular file in an external application on THIS server host's desktop,
 * using either the OS default association (`openerId: "system"`) or one of the calling
 * user's saved custom openers. Commands come ONLY from the user's stored preferences,
 * never from the request body, and are spawned as argv arrays without a shell.
 */
fsRoutes.post("/open-external", async (c) => {
	const body = (await c.req.json().catch(() => null)) as {
		path?: unknown;
		openerId?: unknown;
	} | null;
	const rawPath = typeof body?.path === "string" ? body.path : "";
	const openerId = typeof body?.openerId === "string" ? body.openerId : "";
	if (!rawPath || rawPath.includes("\0")) {
		throw new ValidationError("path is required and must be a valid path");
	}
	if (!openerId || openerId.length > 64) {
		throw new ValidationError("openerId is required");
	}

	// External GUI apps open on the server desktop; only a browser on this machine may ask.
	if (!isLocalMachineAddress(getClientIp(c))) {
		throw new AppError(
			"Opening in an external app only works for a browser on the machine running NarraFork",
			403,
		);
	}

	const absPath = resolve(rawPath);
	assertReadableThroughFileApi(absPath);
	const canonical = realpathOrNull(absPath);
	if (!canonical || !isRegularFileSync(canonical)) {
		throw new ValidationError(`File does not exist or is not a regular file: ${absPath}`);
	}
	assertReadableThroughFileApi(canonical);

	const userId = c.get("user").sub;
	const [pref] = await readQuery(
		db
			.select({ fileOpenConfig: userPreferences.fileOpenConfig })
			.from(userPreferences)
			.where(eq(userPreferences.userId, userId))
			.limit(1),
		{ maxRows: 1, signal: c.req.raw.signal },
	);
	const config = parseStoredFileOpenConfig(pref?.fileOpenConfig);

	await openFileWithExternalOpener(
		{ absPath: canonical, openerId, config },
		defaultOpenExternalDeps({ isMacos: IS_MACOS, isWindows: IS_WINDOWS, isLinux: IS_LINUX }),
	);
	return c.json({ ok: true });
});

fsRoutes.post("/copy-file-to-clipboard", async (c) => {
	const body = await readJsonBody(c.req);
	const rawPath =
		typeof (body as { path?: unknown } | null)?.path === "string"
			? (body as { path: string }).path
			: "";
	if (!rawPath) {
		throw new ValidationError("path is required");
	}

	// Refuse before probing existence: an answer about a secret's presence is itself a leak.
	const absPath = resolve(rawPath);
	assertReadableThroughFileApi(absPath);

	if (!existsSync(absPath)) {
		throw new ValidationError(`File does not exist: ${absPath}`);
	}
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(absPath);
	} catch {
		throw new ValidationError(`Cannot access: ${absPath}`);
	}
	if (!stat.isFile()) {
		throw new ValidationError(`Not a file: ${absPath}`);
	}

	if (!isLocalMachineAddress(getClientIp(c))) {
		throw new AppError(
			"Copying a file to the clipboard only works for a browser on the machine running NarraFork",
			403,
		);
	}

	try {
		await copyFileToSystemClipboard(absPath);
	} catch (error) {
		// Missing wl-copy/xclip, a helper that refuses the path, a desktop that never answers:
		// all of it is the caller's environment, not a server fault, and the message says which.
		throw new AppError(
			error instanceof Error ? error.message : String(error),
			422,
			"CLIPBOARD_UNAVAILABLE",
		);
	}

	return c.json({ ok: true });
});

// ── MIME type mapping for file preview ───────────────────────────────────────

const PREVIEW_MIME: Record<string, string> = {
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".avif": "image/avif",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".pdf": "application/pdf",
};

const MAX_PREVIEW_BYTES = 20 * 1024 * 1024; // 20 MB (images / PDFs)
const MAX_TEXT_PREVIEW_BYTES = 1024 * 1024; // 1 MB (text files — larger payloads choke syntax highlighting)

/**
 * Refuse the files whose bytes ARE credentials.
 *
 * These routes are deliberately not sandboxed — the file browser has always listed
 * the whole filesystem, and the viewer legitimately opens platform files outside any
 * project (request dumps, truncated tool output, subagent conclusions). What must not
 * follow from that is an escalation: `settings.json` carries `auth.jwtSecret` (forge
 * MFA challenges and internal signatures), `narrafork.db` carries every password hash
 * and session hash, and `~/.ssh`
 * carries the user's keys. See `fs-secret-paths.ts` for why this is a deny-list.
 *
 * A 403 rather than a 404: pretending the file is absent would be a lie the caller
 * can disprove with `/browse`, and the refusal is the honest answer.
 */
function assertReadableThroughFileApi(absPath: string): void {
	if (isSecretPlatformPath(absPath) || isSecretUserPath(absPath, homedir())) {
		throw new ForbiddenPathError();
	}
}

/** 403 for a path the file API refuses to serve. */
class ForbiddenPathError extends AppError {
	constructor() {
		super(SECRET_PATH_REFUSAL, 403, "FORBIDDEN_PATH");
	}
}

/** Broad local preview authorization, deliberately distinct from the editor's symlink denial. */
const previewPanelActor: EditorActor = {
	userId: "",
	narratorId: "",
	async authorize(input, _need, signal, timeoutMs) {
		const lexicalPath = resolve(input.path);
		assertReadableThroughFileApi(lexicalPath);
		const identity = await localBackend.resolvePathIdentity(lexicalPath, { signal, timeoutMs });
		// Aliases to credentials remain forbidden, even though ordinary symlinks are readable.
		assertReadableThroughFileApi(identity.canonicalPath);
		return {
			cwd: resolve("."),
			projectId: null,
			lexicalPath,
			canonicalPath: identity.canonicalPath,
			outsideRoots: false,
		};
	},
};
for (const endpoint of ["panel-info", "panel-page"] as const) {
	fsRoutes.get(`/${endpoint}`, async (c) => {
		const deviceId = c.req.query("deviceId");
		if (deviceId !== undefined && deviceId !== LOCAL_DEVICE_ID)
			throw new AppError("Preview panels are local only", 422, "EDITOR_REMOTE_UNSUPPORTED");
		let offset: number | undefined;
		if (endpoint === "panel-page") {
			const rawOffset = c.req.query("offset");
			if (!rawOffset || !/^\d+$/.test(rawOffset))
				throw new ValidationError("Byte offset is required");
			offset = Number(rawOffset);
		}
		c.header("Cache-Control", "no-store");
		return c.json(
			await readLegacyFilePanel(
				previewPanelActor,
				c.req.query("path"),
				offset,
				c.req.raw.signal,
				localBackend,
			),
		);
	});
}

/**
 * GET /api/fs/preview?path=...
 *
 * Serve a file for inline preview. Supports images, PDFs, and text files.
 * Returns the file with appropriate Content-Type for browser rendering.
 */
fsRoutes.get("/preview", async (c) => {
	const rawPath = c.req.query("path");
	if (!rawPath) {
		throw new ValidationError("path is required");
	}

	const absPath = resolve(rawPath);
	// Before the existence probe, for the same reason as `/download`: the refusal is
	// about the path, so it must not depend on whether the file is there.
	assertReadableThroughFileApi(absPath);

	if (!existsSync(absPath)) {
		throw new ValidationError(`File does not exist: ${absPath}`);
	}

	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(absPath);
	} catch {
		throw new ValidationError(`Cannot access: ${absPath}`);
	}

	if (!stat.isFile()) {
		throw new ValidationError(`Not a file: ${absPath}`);
	}

	const ext = extname(absPath).toLowerCase();
	const mime = PREVIEW_MIME[ext];
	// SVG is text that executes: it is served through the sanitizer below rather than
	// streamed, and it gets the smaller TEXT cap (not the 20 MB binary cap) because the
	// whole document is read and parsed on the server's single JS thread.
	const isSvg = ext === ".svg";

	if (stat.size > (mime && !isSvg ? MAX_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES)) {
		return c.json({ error: "File too large to preview" }, 413);
	}

	if (isSvg) {
		// An SVG runs as a document on this origin (directly or via the frontend's
		// same-origin blob URL), so its bytes are sanitized before they leave the server;
		// see lib/svg-sanitize.ts. `nosniff` keeps the declared type honest, and the CSP
		// is a second line of defense for a DIRECT navigation to this endpoint — it cannot
		// reach the blob case, which is exactly why the bytes themselves are cleaned.
		const clean = sanitizeSvg(await Bun.file(absPath).text());
		return new Response(clean, {
			headers: {
				"Content-Type": "image/svg+xml; charset=utf-8",
				"Content-Disposition": "inline",
				"Cache-Control": "private, max-age=60",
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
			},
		});
	}

	if (mime) {
		// Binary preview (image / PDF)
		const file = Bun.file(absPath);
		return new Response(file, {
			headers: {
				"Content-Type": mime,
				"Content-Disposition": "inline",
				"Content-Length": String(stat.size),
				"Cache-Control": "private, max-age=60",
				// The MIME type comes from the extension, so it is a claim about the bytes rather
				// than a fact. `nosniff` makes the browser trust it: without it, a `.pdf` whose
				// contents are HTML could be sniffed as HTML and rendered — which matters because
				// the PDF preview frame is intentionally unsandboxed (Chrome's PDF viewer refuses
				// to run in a sandboxed frame; see FileViewerContent's PDF branch).
				"X-Content-Type-Options": "nosniff",
			},
		});
	}

	// Text file fallback
	const file = Bun.file(absPath);
	const text = await file.text();
	return new Response(text, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Content-Disposition": "inline",
			"Cache-Control": "private, max-age=60",
		},
	});
});

/**
 * `GET /api/fs/document-preview?path=...` — read-only preview of a document file.
 *
 * Answers with Markdown plus the list of embedded pictures, so the client renders it with the
 * SAME renderer as a `.md` preview. The format is decided by CONTENT inside the worker, not by
 * the extension: a legacy binary `.doc` is refused with a reason (`ok: false`) instead of being
 * read as text, which is what produced garbage previews before.
 *
 * Parsing runs in a worker (see `lib/document-preview/client.ts`); the main thread only does
 * the cheap stat/authorization here.
 */
fsRoutes.get("/document-preview", async (c) => {
	const rawPath = c.req.query("path");
	if (!rawPath) throw new ValidationError("path is required");

	const absPath = resolve(rawPath);
	assertReadableThroughFileApi(absPath);

	let info: ReturnType<typeof statSync>;
	try {
		info = statSync(absPath);
	} catch {
		throw new ValidationError(`File does not exist: ${absPath}`);
	}
	if (!info.isFile()) throw new ValidationError(`Not a file: ${absPath}`);
	if (info.size > MAX_DOCUMENT_BYTES) {
		return c.json({ error: "File too large to preview" }, 413);
	}

	const outcome = await requestDocumentPreview(absPath);
	return c.json(outcome);
});

/** Asset ids are minted by the parser (`a1`, `a2`, …); anything else is refused unread. */
const DOCUMENT_ASSET_ID_PATTERN = /^a[0-9]{1,6}$/;

/**
 * `GET /api/fs/document-asset?path=...&id=...` — one embedded picture of a document.
 *
 * The id is resolved by re-walking the document, so a caller can only address pictures the
 * parser found; it can never name a ZIP entry and read an arbitrary part of a container.
 */
fsRoutes.get("/document-asset", async (c) => {
	const rawPath = c.req.query("path");
	const assetId = c.req.query("id");
	if (!rawPath) throw new ValidationError("path is required");
	if (!assetId) throw new ValidationError("id is required");
	if (!DOCUMENT_ASSET_ID_PATTERN.test(assetId)) {
		throw new ValidationError(`Unknown document asset: ${assetId}`);
	}

	const absPath = resolve(rawPath);
	assertReadableThroughFileApi(absPath);

	let info: ReturnType<typeof statSync>;
	try {
		info = statSync(absPath);
	} catch {
		throw new ValidationError(`File does not exist: ${absPath}`);
	}
	if (!info.isFile()) throw new ValidationError(`Not a file: ${absPath}`);
	if (info.size > MAX_DOCUMENT_BYTES) {
		return c.json({ error: "File too large to preview" }, 413);
	}

	const asset = await requestDocumentAsset(absPath, assetId);
	if (!asset) throw new ValidationError(`Unknown document asset: ${assetId}`);
	// The worker already omits these. Refuse again at the HTTP boundary: the client puts the
	// body in a same-origin blob, so a response of this type would be an executable document.
	// This is a type check, not a parse — `sanitizeSvg` stays off the main thread.
	if (OMITTED_DOCUMENT_IMAGE_MIMES.has(asset.mime)) {
		throw new ValidationError(`Unknown document asset: ${assetId}`);
	}

	return new Response(Buffer.from(asset.bytes), {
		headers: {
			// `nosniff` keeps the declared type honest: these bytes come from a document, not
			// from a file this API validated as an image.
			"Content-Type": asset.mime,
			"Content-Length": String(asset.bytes.length),
			"Content-Disposition": "inline",
			"X-Content-Type-Options": "nosniff",
			"Cache-Control": "private, max-age=60",
		},
	});
});

/**
 * Cap on the body of one human save.
 *
 * Matches `/preview`'s text cap: the editor can only open what preview serves, so a
 * larger body could not have come from a file this API showed. Also bounds the
 * whole-file diff computed for line stats, which runs on the server's only JS thread.
 */
const MAX_WRITE_BYTES = 1024 * 1024;
/**
 * `GET /api/fs/edit-source?path=...` — load a file FOR EDITING.
 *
 * ## Why the editor cannot just use `/preview`
 *
 * `/preview` decodes with `Bun.file().text()`, which is UTF-8 and only UTF-8. That is
 * correct for a viewer: a GBK file renders with replacement characters, the reader
 * sees it is garbled, and nothing is lost. It is destructive for an editor, because
 * the next save writes those U+FFFD characters back — every un-decodable byte in the
 * file is permanently replaced, including in the regions the user never touched.
 * This repository already knows legacy encodings exist (`encoding.ts`,
 * `originalEncoding` on file snapshots); the human save path has to know too.
 *
 * So this route sniffs the encoding, decodes with it, and reports the name for the
 * client to echo back on save. It also answers the question `/preview` has no reason
 * to ask: whether the file is editable AT ALL.
 *
 * ## What it refuses, and why refusing beats degrading
 *
 * Binary files are refused rather than opened read-only, because "text in, text out"
 * cannot round-trip them — `looksBinary` is the same NUL-byte heuristic git uses, and
 * the tool path consults it before persisting any content as text. Files above the
 * text cap are refused for the reason the cap exists: a partially-loaded buffer that
 * can be saved would truncate the file to whatever was shown.
 *
 * Both refusals are 4xx with a machine-readable `code`, so the UI can disable its
 * edit affordance instead of presenting a save button that destroys data.
 */
fsRoutes.get("/edit-source", async (c) => {
	const rawPath = c.req.query("path");
	if (!rawPath) throw new ValidationError("path is required");

	const absPath = resolve(rawPath);
	// Before the existence probe, exactly as `/preview` and `/download` do it: the
	// refusal is about the path, so it must not double as an existence oracle.
	assertReadableThroughFileApi(absPath);

	if (!existsSync(absPath)) throw new ValidationError(`File does not exist: ${absPath}`);
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(absPath);
	} catch {
		throw new ValidationError(`Cannot access: ${absPath}`);
	}
	if (!stat.isFile()) throw new ValidationError(`Not a file: ${absPath}`);

	if (stat.size > MAX_WRITE_BYTES) {
		return c.json(
			{ error: "File too large to edit", code: "TOO_LARGE_TO_EDIT", size: stat.size },
			413,
		);
	}

	const bytes = new Uint8Array(await Bun.file(absPath).arrayBuffer());
	if (looksBinary(bytes)) {
		return c.json({ error: "File is binary and cannot be edited as text", code: "BINARY" }, 415);
	}

	const encoding = detectFileEncoding(bytes);
	const content = decodeFileBytesAs(bytes, encoding);
	return c.json({
		// LF, because CodeMirror hands its document back LF-only: serving the raw CRLF
		// text made the editor compare an LF buffer against a CRLF baseline, so a
		// Windows file showed as modified the instant it was opened and the save button
		// was live before anything had been typed.
		content: normalizeLineEndings(content),
		encoding,
		// The lock token, computed here so the client cannot disagree with the server
		// about which bytes it loaded — and so a browser without WebCrypto (plain HTTP
		// on a non-localhost origin) can still edit, where a client-side hash is
		// unavailable and an absent hash would read as "create this file".
		hash: sha256Hex(content),
		size: stat.size,
	});
});

/**
 * `POST /api/fs/write` — save an edit a PERSON made in the browser.
 *
 * ## Why this is not simply the mirror of `/preview`
 *
 * Reading is guarded by a deny-list that is explicitly not a sandbox
 * (`fs-secret-paths.ts`). That is defensible for reads and unacceptable for writes: a
 * deny-list stops `settings.json` but not `~/.bashrc`, a git hook, or a systemd unit,
 * any of which converts "save a text file" into "run code as the server's user". So
 * this route is gated by an ALLOW-list (`checkWriteBoundary`) rooted at the narrator's
 * own worktree.
 *
 * ## Three things this must do besides writing bytes
 *
 * 1. **Optimistic lock.** An agent and a person editing the same file is this
 *    product's normal state, not an edge case. The client sends the hash it loaded;
 *    a mismatch is refused with 409 rather than overwriting, because the alternative
 *    silently destroys whatever the agent just wrote.
 *
 * 2. **A write claim.** `worktree-write-claims.ts` resolves "who owns this change" by
 *    subtracting *declared* writes from a tree delta, and its module header states
 *    that only shell commands produce undeclared writes. An unbracketed human save
 *    therefore lands inside any concurrent Bash call's owned set — so reverting that
 *    Bash call would also revert the person's save, looking entirely correct while
 *    doing it. Declaring the path is what prevents that.
 *
 * 3. **A `human` attribution.** Otherwise the watcher classifies the save as
 *    `external` on its next tick, and the user's own edit appears in the
 *    modification view as an anonymous foreign change.
 */
fsRoutes.post("/write", async (c) => {
	// Parsed through Zod rather than a hand-written `if` chain: a malformed body must
	// name the offending field, and `c.req.json()` on invalid JSON throws a raw
	// SyntaxError that bypasses the AppError serializer entirely.
	const raw = await readJsonBody(c.req);
	const parsed = fsWriteSchema.safeParse(raw);
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid request body");
	}
	const body = Object.freeze(parsed.data);
	const userId = c.get("user").sub;

	const rawPath = body.path;
	const narratorId = body.narratorId;
	const encoding = body.encoding ?? "utf-8";

	// The byte length is what the cap is about, and it is not the string's length: the
	// same 1 MB of code units is up to 3 MB of UTF-8, and re-encoding to a legacy
	// charset changes it again. A cheap pre-check before any file access; the bytes
	// actually written are recomputed below, once the target's line endings are known,
	// and re-checked against the same cap.
	if (encodeFileBytesAs(body.content, encoding).byteLength > MAX_WRITE_BYTES) {
		throw new ValidationError("Content exceeds the maximum writable size");
	}

	// Access first: this both authorizes the caller and yields the row carrying `cwd`.
	const narrator = await requireNarratorAccess(c, narratorId, "write");
	const cwd = narrator.cwd?.trim();
	if (!cwd) throw new ValidationError("This narrator has no workspace to write into");
	const projectId = await resolveNarratorProjectId(narrator);

	// `?? []` rather than relying on the defaults merge: a settings object built by any
	// path that skips `deepMerge` would otherwise spread `undefined` and throw here,
	// turning a missing optional key into a 500 on every save.
	const roots = [cwd, ...(settings.paths.extraWritableDirs ?? [])];
	const decision = checkWriteBoundary(rawPath, roots);

	if (!decision.allowed) {
		// Only `outside-allowed-roots` may be overridden by user confirmation.
		// Secret-path, git-internal and symlink-escape are hard refusals:
		// `confirmable` is never set on them because `checkWriteBoundary` runs
		// those checks first.
		if (decision.confirmable && !body.confirmOutsideRoots) {
			// 409 rather than 403: the write IS possible, it just needs the user to
			// see the real physical path and consciously agree. The physical path is
			// included so the confirmation dialog can show WHERE the bytes will land.
			return c.json(
				{
					error: describeWriteRefusal(decision.reason ?? "outside-allowed-roots"),
					code: "NEEDS_CONFIRMATION",
					physicalPath: decision.physicalPath,
					reason: "outside-allowed-roots",
				},
				409,
			);
		}
		if (decision.confirmable && body.confirmOutsideRoots) {
			// User confirmed — fall through to the normal write path.
		} else {
			throw new WriteRefusedError(describeWriteRefusal(decision.reason ?? "unresolvable"));
		}
	}
	// physicalPath is guaranteed here: either `allowed` is true (which always has it),
	// or we fell through the confirmable+confirmOutsideRoots branch (which also has it).
	if (!decision.physicalPath)
		throw new WriteRefusedError("Cannot resolve the authorized file path");
	const target = decision.physicalPath;

	const canonicalCwd = (await localBackend.resolvePathIdentity(cwd)).canonicalPath;
	const relPath = relative(canonicalCwd, target);
	const insideWorktree = !!relPath && relPath !== ".." && !relPath.startsWith(`..${sep}`);
	// Legacy tree claims apply only inside cwd. V2 evidence also covers extra/confirmed
	// outside paths using their own scope, not an invented cwd-relative file identity.
	const claimPath = insideWorktree ? relPath.split(sep).join("/") : null;
	const requestId = generateId();
	const claimId = `human-${requestId}`;
	let diskMayHaveChanged = false;
	let completed: FileChangeCompletion<{ hash: string; bytesWritten: number }>;
	try {
		if (claimPath) openClaim(cwd, narratorId, claimId, [claimPath]);
		completed = await executeEditorFileChange({
			requestId,
			userId,
			narratorId,
			projectId,
			cwd,
			lexicalPath: resolve(rawPath),
			canonicalPath: target,
			signal: c.req.raw.signal,
			input: body,
			authorize: async () => {
				// A lease wait/blob publication is not an authorization lease. Re-read both
				// project/owner ACL and live extra roots immediately before capture/dispatch.
				const current = await requireNarratorAccess(c, narratorId, "write");
				if (current.cwd?.trim() !== cwd || (await resolveNarratorProjectId(current)) !== projectId)
					throw new WriteRefusedError("Narrator workspace changed during save");
				const allowed = checkWriteBoundary(rawPath, [
					cwd,
					...(settings.paths.extraWritableDirs ?? []),
				]);
				if (!allowed.allowed && !(allowed.confirmable && body.confirmOutsideRoots))
					throw new WriteRefusedError(describeWriteRefusal(allowed.reason ?? "unresolvable"));
				if (!allowed.physicalPath || !localBackend.paths.equals(allowed.physicalPath, target))
					throw new WriteRefusedError("Authorized file path changed during save");
			},
			construct: async (before) => {
				// The one real before drives optimistic locking, EOL/encoding and evidence.
				// ENOENT alone means absent; permission/IO failures never reach construction.
				let previousContent: string | null = null;
				if (before.bytes !== null) {
					if (before.bytes.byteLength > MAX_WRITE_BYTES)
						throw new LocalFileValidationError("Target file is too large to edit through this API");
					if (looksBinary(before.bytes))
						throw new LocalFileValidationError("This file is binary and cannot be edited as text");
					previousContent = decodeFileBytesAs(before.bytes, encoding);
					const currentHash = sha256Hex(previousContent);
					if (!body.baseHash || body.baseHash !== currentHash)
						throw new EditorWriteConflict({
							error: body.baseHash
								? "The file changed since it was opened"
								: "The file already exists",
							code: "STALE_WRITE",
							currentHash,
							...(body.baseHash ? { expectedHash: body.baseHash } : {}),
							currentContent: normalizeLineEndings(previousContent),
						});
				} else if (body.baseHash) {
					throw new EditorWriteConflict({
						error: "The file was deleted since it was opened",
						code: "STALE_WRITE",
						expectedHash: body.baseHash,
						currentHash: null,
						currentContent: "",
					});
				}
				const lineEnding = detectLineEnding(previousContent ?? body.content);
				const normalizedContent = normalizeLineEndings(body.content);
				const nextBytes = encodeFileBytesAs(
					applyLineEnding(normalizedContent, lineEnding),
					encoding,
				);
				if (nextBytes.byteLength > MAX_WRITE_BYTES)
					throw new LocalFileValidationError("Content exceeds the maximum writable size");
				const persistedContent = decodeFileBytesAs(nextBytes, encoding);
				return {
					nextBytes,
					result: { hash: sha256Hex(persistedContent), bytesWritten: nextBytes.byteLength },
					lineStats: await requestFileLineStats(
						previousContent,
						persistedContent,
						c.req.raw.signal,
					),
				};
			},
		});
		diskMayHaveChanged = true;
		// Claims and snapshots are compatibility observations, never the receipt.
		try {
			if (claimPath) closeClaim(cwd, claimId, [claimPath]);
		} catch (error) {
			logger.debug("Closing editor claim failed", { requestId, error: String(error) });
		}
	} catch (err) {
		try {
			if (claimPath) sealClaim(cwd, claimId);
		} catch (error) {
			logger.debug("Sealing editor claim failed", { requestId, error: String(error) });
		}
		if (err instanceof EditorFileChangeUncertainError) {
			diskMayHaveChanged = true;
			return c.json(
				{
					error: err.message,
					code: "WRITE_RECONCILE_REQUIRED",
					operationId: err.operationId,
					diskOutcome: err.diskOutcome,
					historyStatus: err.historyStatus,
				},
				500,
			);
		}
		if (err instanceof EditorWriteConflict) return c.json(err.body, 409);
		if (err instanceof AppError) throw err;
		if (err instanceof LocalFileValidationError) throw new ValidationError(err.message);
		throw new AppError(
			`Failed to write file: ${err instanceof Error ? err.message : String(err)}`,
			500,
			"WRITE_FAILED",
		);
	} finally {
		if (diskMayHaveChanged && claimPath) {
			// Invalidate the session tree cache immediately: a same-size dirty-file edit
			// would otherwise keep serving the stale listing. No postprocessing failure may
			// change the disk outcome.
			try {
				const { invalidateWorkspaceTreeCache } = await import("../services/narrator-session-state");
				invalidateWorkspaceTreeCache(cwd);
			} catch (err) {
				logger.debug("Tree cache invalidation failed after human save", {
					narratorId,
					path: claimPath,
					error: String(err),
				});
			}
		}
	}

	// ── Notify narrator (best-effort) ────────────────────────────────────
	// Bytes are already on disk, so a notification failure must never surface as
	// a save failure. Logged at debug so it does not alarm operators.
	let notified: string | undefined;
	if (body.notifyAgent) {
		try {
			const { interjectFileEditAsUserMessage } = await import("../services/file-edit-interject");
			const lineStats =
				completed.linesAdded !== null && completed.linesRemoved !== null
					? { added: completed.linesAdded, removed: completed.linesRemoved }
					: null;
			const result = await interjectFileEditAsUserMessage(narratorId, {
				filePath: rawPath,
				worktreePath: cwd,
				lineStats,
				locale: (c.req.header("accept-language")?.startsWith("zh") ? "zh-CN" : "en") as
					"en" | "zh-CN",
				userId: c.get("user").sub,
			});
			notified = result.delivered;
		} catch (err) {
			logger.debug("File-edit notification failed after successful save", {
				narratorId,
				path: rawPath,
				error: String(err),
			});
		}
	}

	return c.json({
		ok: true,
		path: target,
		...completed.result,
		diskOutcome: completed.diskOutcome,
		historyStatus: completed.historyStatus,
		fileChangeEvidence: completed.fileChangeEvidence,
		// Echoed so a client can keep its round trip honest without having to remember
		// what it sent — and so a save that fell back to UTF-8 for an unknown name says so.
		encoding,
		...(notified ? { notified } : {}),
	});
});

/** A bounded editor conflict body, caught only before target dispatch. */
class EditorWriteConflict extends LocalFileValidationError {
	constructor(
		readonly body: {
			error: string;
			code: "STALE_WRITE";
			currentHash: string | null;
			currentContent: string;
			expectedHash?: string;
		},
	) {
		super(body.error);
	}
}

/** 403 for a path the write allow-list refuses. */
class WriteRefusedError extends AppError {
	constructor(message: string) {
		super(message, 403, "WRITE_REFUSED");
	}
}

/**
 * Parse a JSON body, reporting malformed input as a 400.
 *
 * `c.req.json()` throws a raw `SyntaxError` on invalid JSON, which is not an
 * `AppError` and so reaches the global handler as an unhandled 500 — a client bug
 * reported as a server fault, with the parse error in the response.
 */
async function readJsonBody(req: { json: () => Promise<unknown> }): Promise<unknown> {
	try {
		return await req.json();
	} catch {
		throw new ValidationError("Request body must be valid JSON");
	}
}

/** Lowercase hex sha256 of a UTF-8 string, the editor's optimistic-lock token. */
function sha256Hex(text: string): string {
	return createHash("sha256").update(text, "utf-8").digest("hex");
}

/**
 * Cap for `GET /api/fs/download`.
 *
 * Deliberately far above the preview caps: preview limits exist because the
 * payload is parsed, highlighted and held in the browser's memory, while a
 * download is streamed straight to disk. The ceiling is only here so a stray
 * request for a 100 GB file cannot pin the process streaming it.
 */
const MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB

/**
 * Resolve a caller-supplied path to a downloadable regular file.
 *
 * Shared by the credential-carrying routes and the ticket-claiming one so the two can
 * never disagree about what counts as downloadable. The order is the security-relevant
 * part: the secret-path refusal comes FIRST, before existence is probed, because
 * answering "does not exist" for a secret that is absent on this machine would turn the
 * route into an existence oracle for exactly the files it is protecting.
 *
 * Returns the size too, so the caller decides how to report an over-limit file: a
 * session route can answer with JSON, while a browser navigation gets a plain 413.
 */
function resolveDownloadableFile(rawPath: string): { absPath: string; size: number } {
	const absPath = resolve(rawPath);
	assertReadableThroughFileApi(absPath);

	if (!existsSync(absPath)) {
		throw new ValidationError(`File does not exist: ${absPath}`);
	}

	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(absPath);
	} catch {
		throw new ValidationError(`Cannot access: ${absPath}`);
	}

	if (!stat.isFile()) {
		throw new ValidationError(`Not a file: ${absPath}`);
	}

	return { absPath, size: stat.size };
}

/**
 * Stream a file as an attachment.
 *
 * The single place that decides a download's response shape, used by both the session
 * route and the ticket route — a second copy is how the two would drift into serving
 * different headers for the same file.
 *
 * BunFile goes in as the body directly: Bun sets Content-Length from it, so the browser
 * can show real download progress (a ReadableStream would force chunked encoding and drop
 * the length).
 */
function buildFileDownloadResponse(absPath: string, size: number): Response {
	const file = Bun.file(absPath);
	return new Response(file, {
		headers: {
			// Always octet-stream: the point is to save the bytes, and an honest
			// `text/html` here would be a stored-XSS vector on a same-origin URL.
			"Content-Type": "application/octet-stream",
			"Content-Disposition": buildAttachmentDisposition(basename(absPath)),
			"Content-Length": String(size),
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
		},
	});
}

/** The over-limit answer for a session client, which reads JSON. */
function tooLargeToDownload(c: Context): Response {
	return c.json({ error: "File too large to download" }, 413);
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/**
 * What a human sees when the ticket navigation itself fails.
 *
 * The browser opened this URL in a tab. JSON would be readable but looks like a broken download;
 * an HTML page with no path in it is the sentence, and CSP keeps it from becoming a script.
 */
function downloadFailureDocument(message: string, code: string, status: 403 | 413): Response {
	const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Download failed</title>
<p>${escapeHtml(message)}</p>
<p><code>${escapeHtml(code)}</code></p>
`;
	return new Response(html, {
		status,
		headers: {
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"X-Content-Type-Options": "nosniff",
			"Content-Security-Policy": "default-src 'none'",
		},
	});
}

/**
 * GET /api/fs/download?path=...
 *
 * Serve a file as an attachment. Separate from `/preview` rather than a flag on
 * it: preview is capped for rendering (1 MB text / 20 MB binary) and marked
 * cacheable, whereas a download must reach files above those caps, must never be
 * cached under a session credential, and must not sniff as HTML.
 */
fsRoutes.get("/download", async (c) => {
	const rawPath = c.req.query("path");
	if (!rawPath) {
		throw new ValidationError("path is required");
	}

	const { absPath, size } = resolveDownloadableFile(rawPath);
	if (size > MAX_DOWNLOAD_BYTES) {
		return tooLargeToDownload(c);
	}

	return buildFileDownloadResponse(absPath, size);
});

/**
 * POST /api/fs/download-ticket — mint a short-lived URL credential for one file.
 *
 * Exists so the browser can perform the download itself. The client cannot simply be
 * pointed at `/download?path=…`: that route authenticates with an `Authorization`
 * header, and a navigation carries none. Fetching the bytes into a Blob instead costs a
 * full copy in page memory and cannot report progress. The click handler opens the tab
 * before this request is awaited, then navigates that tab here; the gesture is the
 * `window.open`, not this response.
 *
 * The path is validated HERE, while a session is present and the answer can be a specific
 * JSON error. The ticket then carries only a random nonce — never the path — so the URL
 * that ends up in browser history and proxy logs discloses nothing about the workspace.
 */
fsRoutes.post("/download-ticket", async (c) => {
	const raw = await readJsonBody(c.req);
	const rawPath =
		typeof (raw as { path?: unknown } | null)?.path === "string"
			? (raw as { path: string }).path
			: "";
	if (!rawPath) {
		throw new ValidationError("path is required");
	}

	const { absPath, size } = resolveDownloadableFile(rawPath);
	// Refuse before minting: a ticket for a file that can never be served only produces a
	// browser error page, which is strictly worse than an error the client can explain.
	if (size > MAX_DOWNLOAD_BYTES) {
		return tooLargeToDownload(c);
	}

	const { ticket, expiresInMs } = issueDownloadTicket(absPath);
	return c.json({ ticket, expiresInMs });
});

/**
 * GET /api/fs/download?ticket=… — the browser's own download, authorized by the ticket.
 *
 * Mounted BEFORE the global session gate (`app.ts`), because the whole point is that no
 * `Authorization` header is sent: the browser navigates here directly and streams the
 * response to disk. The ticket is the credential, and it authorizes exactly one path that
 * a session already validated (see `lib/fs-download-ticket.ts`).
 *
 * ⚠️ This router deliberately contains that one path and nothing else. Mounting the whole
 * of `fsRoutes` early would publish every file endpoint — `/write`, `/edit-source`,
 * `/browse` — to unauthenticated callers, which is why the public surface is a separate
 * router rather than a flag on the session one.
 *
 * When no ticket is present the request falls through with `next()`, so the historical
 * `?path=` form still reaches the session-authenticated route below it. That fall-through
 * is what makes adding this router invisible to existing callers.
 */
export const fsPublicDownloadRoutes = new Hono();

fsPublicDownloadRoutes.get("/download", async (c, next) => {
	const ticket = c.req.query("ticket");
	if (!ticket) return next();

	const claim = claimDownloadTicket(ticket);
	if (!claim.ok) {
		// Distinct messages so a human reading the browser tab can tell "click again" from
		// "this link never existed". Both are 403: the caller presented no valid capability.
		logger.debug("Download ticket rejected", { reason: claim.reason });
		const message =
			claim.reason === "already_used"
				? "This download link was already used. Try downloading the file again."
				: claim.reason === "expired"
					? "This download link has expired. Try downloading the file again."
					: "Invalid download link.";
		return downloadFailureDocument(message, `DOWNLOAD_TICKET_${claim.reason.toUpperCase()}`, 403);
	}

	// Re-validate: up to a minute passed since the ticket was minted, and the bytes on disk
	// are not frozen in the meantime. The secret-path guard runs again too — a path that
	// becomes credential-bearing after issuance must not ride an already-issued ticket.
	let resolved: { absPath: string; size: number };
	try {
		resolved = resolveDownloadableFile(claim.path);
	} catch (error) {
		// A file deleted between click and navigation is the ordinary case here, and it must
		// be a readable sentence rather than the route's usual JSON validation body.
		logger.debug("Download ticket path no longer downloadable", {
			error: error instanceof Error ? error.message : String(error),
		});
		return downloadFailureDocument(
			"This file is no longer available for download.",
			"DOWNLOAD_UNAVAILABLE",
			403,
		);
	}

	if (resolved.size > MAX_DOWNLOAD_BYTES) {
		return downloadFailureDocument("File too large to download", "DOWNLOAD_TOO_LARGE", 413);
	}

	return buildFileDownloadResponse(resolved.absPath, resolved.size);
});

/**
 * Ceiling on the extra `statSync` calls one listing may spend resolving symlinks.
 *
 * This route is synchronous on the server's only JS thread, so the per-entry work
 * has to be bounded (see the main-thread rules in CLAUDE.md). Only symlinks are
 * probed, so an ordinary directory costs nothing; the cap exists for the
 * pathological case of a directory holding tens of thousands of links, possibly on
 * a network filesystem where each stat is a round trip.
 *
 * Same order as MAX_DIRECTORY_ENTRIES on the client: past that point the listing is
 * already unusable as a picker.
 */
const MAX_SYMLINK_PROBES = 1000;

/**
 * Ceiling on entries ONE listing may return.
 *
 * `MAX_SYMLINK_PROBES` bounds the cost of an entry whose kind is unknown, but until
 * this cap existed nothing bounded the count itself: `includeFiles=1` over a
 * `node_modules` or a build output directory returned every child, and the work grew
 * with the directory. Measured on 50 000 plain files (warm cache, local disk): 23 ms
 * to read the directory, 107 ms to stat them, 5.5 MB of JSON. All of it on the single
 * JS thread that carries the agent loop, and every figure worse on a network mount.
 *
 * Set ABOVE both clients' own display caps (1 000 in `DirectoryPicker` and in
 * `FileTreeContent`) on purpose. Those two already slice and render a "N more" row
 * from `entries.length`; a server cap at or below theirs would drive that count to
 * zero and turn a visible truncation into a silent one. `truncated` is what tells a
 * caller the count it can compute is itself a floor.
 */
const MAX_BROWSE_ENTRIES = 5_000;

/**
 * Ceiling on raw directory entries EXAMINED, accepted or not.
 *
 * Separate from `MAX_BROWSE_ENTRIES` because filtering happens before accepting:
 * without this, a directory of 200 000 dotfiles read with `showHidden=0` would be
 * walked in full to produce an empty listing — the accepted-entry cap never trips,
 * so it never stops anything.
 */
const MAX_BROWSE_SCAN = 50_000;

/**
 * Ceiling on `statSync` calls spent decorating files with a byte size.
 *
 * A size is the one field here that is pure decoration: `size` is already optional,
 * and a listing without it is complete and usable. So it gets a budget well below
 * `MAX_BROWSE_ENTRIES`, and past it entries are still listed, just without a size —
 * on a network mount, thousands of round trips for a number is the wrong trade.
 *
 * Which files lose their size follows directory order, not the sorted order the
 * client sees, so it is not "the last N alphabetically".
 */
const MAX_FILE_SIZE_PROBES = 1_000;

/** A directory entry returned by `/browse`. */
interface BrowseEntry {
	name: string;
	path: string;
	/** The entry is a symbolic link (to a directory, or to a file when files are listed). */
	isSymlink: boolean;
	/**
	 * Whether this entry is a directory.
	 *
	 * Always present, and always `true` unless `includeFiles` was requested. Sent
	 * even in directory-only mode so a client never has to infer the kind from the
	 * flag's absence: a tree that guesses "no field means file" would render every
	 * directory as a leaf the moment it talked to an older server.
	 */
	isDirectory: boolean;
	/** Size in bytes. Only set for files (`isDirectory: false`). */
	size?: number;
}

/** One directory level: the entries listed, and whether anything was left out. */
interface BrowseListing {
	entries: BrowseEntry[];
	/**
	 * Some child of this directory is NOT in `entries`.
	 *
	 * Set by any of the three caps below. A caller must then read
	 * `entries.length` as a floor rather than as the directory's size — the
	 * distinction the clients' own "N more entries" rows depend on.
	 */
	truncated: boolean;
}

/**
 * List immediate children of a path — directories always, files when asked.
 *
 * Symlinks need a second `stat` because `withFileTypes` reports `Dirent` flags from
 * **lstat**: a link pointing at a directory answers `isDirectory() === false` and
 * only `isSymbolicLink() === true`. Filtering on `isDirectory()` alone therefore
 * made every symlinked directory invisible in the picker — including the common
 * case of a project directory reached through a link.
 *
 * Links we deliberately do NOT list, in either mode:
 *  - dangling (`ENOENT`) and self-referential/cyclic (`ELOOP`) links, plus anything
 *    else `stat` refuses: every action offered on an entry (enter it, select it,
 *    open it in a viewer) needs the target to exist, so listing one just defers the
 *    error to the user's next click;
 *  - links to something that is neither a file nor a directory (sockets, devices):
 *    nothing in the UI can act on them.
 *
 * `includeFiles` widens what counts as listable, NOT the per-entry cost for
 * directories: a plain file is accepted from its `Dirent` alone, and only the
 * *size* needs a stat. That size is best-effort — a file whose stat fails is still
 * listed (it is really there and can still be opened), just without a size, since
 * dropping a readable file over a missing byte count would be the worse trade.
 *
 * ## Bounded on three axes, all of them because this runs on the shared JS thread
 *
 * `MAX_BROWSE_SCAN` (children examined), `MAX_BROWSE_ENTRIES` (children returned)
 * and `MAX_FILE_SIZE_PROBES` (sizes resolved) each bound a different cost, and each
 * is reachable without the others tripping. Hitting either of the first two stops
 * the walk and reports `truncated`; exhausting the size budget only drops the
 * decoration, so the listing stays complete and `truncated` stays false.
 *
 * The directory is STREAMED (`opendirSync` + `readSync`) rather than read into an
 * array first: `readdirSync` materializes every child before the caps can reject
 * any, which is exactly the allocation a cap on a huge directory exists to avoid.
 */
function listDirs(dir: string, showHidden = false, includeFiles = false): BrowseListing {
	let handle: Dir;
	try {
		handle = opendirSync(dir);
	} catch {
		return { entries: [], truncated: false };
	}

	const entries: BrowseEntry[] = [];
	let symlinkProbesLeft = MAX_SYMLINK_PROBES;
	let sizeProbesLeft = MAX_FILE_SIZE_PROBES;
	let scanned = 0;
	let truncated = false;

	try {
		while (true) {
			let d: Dirent | null;
			try {
				d = handle.readSync();
			} catch {
				// A directory that becomes unreadable mid-walk (removed, permissions
				// changed): keep what was already collected instead of discarding it, and
				// say so — the remaining children are unknown, not absent.
				truncated = true;
				break;
			}
			if (d === null) break;

			if (scanned >= MAX_BROWSE_SCAN) {
				truncated = true;
				break;
			}
			scanned++;

			// Skip hidden dirs on Unix unless showHidden is true
			if (!showHidden && d.name.startsWith(".")) continue;
			// Always skip system dirs on Windows
			if (d.name === "$RECYCLE.BIN" || d.name === "System Volume Information") continue;

			// Checked before accepting, so the cap is the number RETURNED. Placed after
			// the filters for the same reason `MAX_BROWSE_SCAN` exists separately: a
			// rejected child costs a name comparison, not an entry.
			if (entries.length >= MAX_BROWSE_ENTRIES) {
				truncated = true;
				break;
			}

			const path = join(dir, d.name);
			if (d.isDirectory()) {
				entries.push({ name: d.name, path, isSymlink: false, isDirectory: true });
				continue;
			}
			if (d.isSymbolicLink()) {
				if (symlinkProbesLeft <= 0) {
					// The kind of this link is unknowable within budget, so it is omitted
					// rather than guessed — and that omission is a truncation.
					truncated = true;
					continue;
				}
				symlinkProbesLeft--;
				try {
					// statSync follows the link; a broken or cyclic link throws here and the
					// entry is dropped rather than failing the whole listing.
					const target = statSync(path);
					if (target.isDirectory()) {
						entries.push({ name: d.name, path, isSymlink: true, isDirectory: true });
					} else if (includeFiles && target.isFile()) {
						// The size came free with the stat the link's kind already required.
						entries.push({
							name: d.name,
							path,
							isSymlink: true,
							isDirectory: false,
							size: target.size,
						});
					}
				} catch {
					// ENOENT (dangling) / ELOOP (cycle) / EACCES — not a usable entry.
				}
				continue;
			}
			if (!includeFiles || !d.isFile()) continue;
			let size: number | undefined;
			if (sizeProbesLeft > 0) {
				sizeProbesLeft--;
				size = statSizeOrUndefined(path);
			}
			entries.push({
				name: d.name,
				path,
				isSymlink: false,
				isDirectory: false,
				...(size === undefined ? {} : { size }),
			});
		}
	} finally {
		// The handle holds an OS file descriptor; leaking one per listing would
		// exhaust the process's table under a client that browses freely.
		try {
			handle.closeSync();
		} catch {
			// Already closed or gone — nothing left to release.
		}
	}

	return { entries: entries.sort(compareEntries), truncated };
}

/**
 * `statSync().size`, or undefined if the file cannot be stat'ed.
 *
 * Separate from `MAX_SYMLINK_PROBES`: that budget bounds links whose *kind* is
 * unknown until probed (omitting one changes the listing), whereas this only
 * decorates an entry already known to be a file. It has its own, smaller budget
 * (`MAX_FILE_SIZE_PROBES`) rather than none at all — see that constant.
 */
function statSizeOrUndefined(path: string): number | undefined {
	try {
		return statSync(path).size;
	} catch {
		return undefined;
	}
}

/**
 * Directories first, then files, each group alphabetical.
 *
 * Grouping matters more than it looks: the tree lazily loads a directory's
 * children, so with a flat alphabetical sort the expandable rows would be
 * scattered through a long list of leaves.
 */
function compareEntries(a: BrowseEntry, b: BrowseEntry): number {
	if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
	return a.name.localeCompare(b.name);
}

/** Get parent directory, or null if at filesystem root. */
function getParent(absPath: string, isWin: boolean): string | null {
	const parent = resolve(absPath, "..");
	if (parent === absPath) return null; // at root
	// On Windows, if parent is a drive root like "C:\", still return it
	if (isWin && /^[A-Z]:\\$/i.test(parent)) return parent;
	return parent;
}

/** Enumerate available Windows drive letters. */
function getWindowsDrives(): { name: string; path: string }[] {
	const drives: { name: string; path: string }[] = [];
	for (let code = 65; code <= 90; code++) {
		const letter = String.fromCharCode(code);
		const drivePath = `${letter}:\\`;
		try {
			if (existsSync(drivePath)) {
				drives.push({ name: `${letter}:`, path: drivePath });
			}
		} catch {
			// skip inaccessible drives
		}
	}
	return drives;
}

// ── XDG / system directory resolution ────────────────────────────────────────

/** Cache for resolved XDG user dirs (parsed once from user-dirs.dirs). */
let _xdgCache: Record<string, string> | null = null;

/**
 * Parse ~/.config/user-dirs.dirs (XDG user directories config on Linux).
 * Format: XDG_DESKTOP_DIR="$HOME/Desktop"
 */
function parseXdgUserDirs(home: string): Record<string, string> {
	if (_xdgCache) return _xdgCache;
	_xdgCache = {};

	const configHome = process.env.XDG_CONFIG_HOME || join(home, ".config");
	const filePath = join(configHome, "user-dirs.dirs");

	try {
		if (!existsSync(filePath)) return _xdgCache;
		const content = readFileSync(filePath, "utf-8");
		for (const line of content.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.startsWith("#") || !trimmed.includes("=")) continue;
			const eqIdx = trimmed.indexOf("=");
			const key = trimmed.slice(0, eqIdx).trim();
			let val = trimmed.slice(eqIdx + 1).trim();
			// Remove surrounding quotes
			if (
				(val.startsWith('"') && val.endsWith('"')) ||
				(val.startsWith("'") && val.endsWith("'"))
			) {
				val = val.slice(1, -1);
			}
			// Expand $HOME
			val = val.replace(/\$HOME/g, home);
			_xdgCache[key] = val;
		}
	} catch {
		// ignore parse errors
	}
	return _xdgCache;
}

/**
 * Mapping from our key names to Windows SpecialFolder enum names.
 * Note: "Documents" is "MyDocuments" in the enum; "Downloads" has no enum entry.
 */
const WINDOWS_SPECIAL_FOLDER: Record<string, string | null> = {
	desktop: "Desktop",
	documents: "MyDocuments",
	downloads: null, // No SpecialFolder enum for Downloads
};

/** Known Folder GUIDs — used as fallback for folders not in SpecialFolder enum. */
const WINDOWS_KNOWN_FOLDER_GUID: Record<string, string> = {
	downloads: "{374DE290-123F-4565-9164-39C4925E467B}",
};

/** Cache for Windows known folder paths. */
const _winFolderCache: Record<string, string | null> = {};

/**
 * Resolve a Windows Known Folder path via PowerShell.
 *
 * Strategy:
 * 1. Try Environment.GetFolderPath with the correct SpecialFolder enum name
 * 2. For Downloads (no enum), use Shell.Application COM object with GUID
 * 3. Return null if all methods fail (no USERPROFILE concatenation fallback)
 */
function resolveWindowsKnownFolder(key: string, _home: string): string | null {
	if (key in _winFolderCache) return _winFolderCache[key];

	const specialFolder = WINDOWS_SPECIAL_FOLDER[key];

	// Method 1: SpecialFolder enum (Desktop, MyDocuments)
	if (specialFolder) {
		try {
			const result = execSync(
				`powershell -NoProfile -Command "[Environment]::GetFolderPath('${specialFolder}')"`,
				{ encoding: "utf-8", timeout: 3000, windowsHide: true },
			).trim();
			if (result && existsSync(result)) {
				_winFolderCache[key] = result;
				return result;
			}
		} catch {
			// PowerShell failed
		}
	}

	// Method 2: Known Folder GUID via Shell.Application (for Downloads etc.)
	const guid = WINDOWS_KNOWN_FOLDER_GUID[key];
	if (guid) {
		try {
			const result = execSync(
				`powershell -NoProfile -Command "(New-Object -ComObject Shell.Application).NameSpace('shell:${key}').Self.Path"`,
				// 隐藏控制台：PowerShell 会创建窗口，这里只是解析已知文件夹路径。
				{ encoding: "utf-8", timeout: 3000, windowsHide: true },
			).trim();
			if (result && existsSync(result)) {
				_winFolderCache[key] = result;
				return result;
			}
		} catch {
			// Shell.Application failed
		}
	}

	// Method 3: No fallback - return null if PowerShell methods fail
	// Desktop should always use [Environment]::GetFolderPath, not USERPROFILE concatenation
	_winFolderCache[key] = null;
	return null;
}

/**
 * Resolve a well-known user directory (desktop, documents, downloads)
 * using platform-appropriate APIs.
 *
 * - Linux: XDG user-dirs.dirs → env vars → fallback ~/Desktop etc.
 * - macOS: ~/Desktop, ~/Documents, ~/Downloads (always English on macOS)
 * - Windows: Environment.GetFolderPath via PowerShell only (no fallback)
 */
function resolveUserDir(key: "desktop" | "documents" | "downloads", home: string): string | null {
	const xdgMap: Record<string, string> = {
		desktop: "XDG_DESKTOP_DIR",
		documents: "XDG_DOCUMENTS_DIR",
		downloads: "XDG_DOWNLOAD_DIR",
	};

	const englishName: Record<string, string> = {
		desktop: "Desktop",
		documents: "Documents",
		downloads: "Downloads",
	};

	if (IS_WINDOWS) {
		return resolveWindowsKnownFolder(key, home);
	}

	if (IS_LINUX) {
		// 1. Check XDG env var directly (rare but possible)
		const envKey = xdgMap[key];
		const envVal = process.env[envKey];
		if (envVal && existsSync(envVal)) return envVal;

		// 2. Parse user-dirs.dirs
		const xdgDirs = parseXdgUserDirs(home);
		const xdgVal = xdgDirs[envKey];
		if (xdgVal && existsSync(xdgVal)) return xdgVal;
	}

	// macOS always uses English names; Linux fallback
	const fallback = join(home, englishName[key]);
	return existsSync(fallback) ? fallback : null;
}

// ── Project instruction file (AGENTS.md & friends) ─────────────────────────────

/**
 * Read at most {@link MAX_PROJECT_INSTRUCTIONS_BYTES} of a file, as BYTES.
 *
 * The project-prompt editor needs the raw bytes, not just decoded text: the
 * optimistic lock compares a sha256, and decoding first would make the hash depend
 * on the decoder's replacement of invalid sequences.
 *
 * A file that fills the cap exactly is complete. Truncation means bytes were left
 * unread: the file was already over the cap, or it grew between the size check and
 * the read. Comparing `bytesRead >= maxBytes` is the wrong signal — that is also
 * true of a file whose size is exactly the cap, and it misses growth that stays
 * under the cap.
 */
async function readBoundedBytes(
	path: string,
	maxBytes: number,
): Promise<{ bytes: Uint8Array; truncated: boolean; totalBytes: number } | null> {
	let fileSize: number;
	try {
		const info = await stat(path);
		if (!info.isFile()) return null;
		fileSize = info.size;
	} catch {
		return null;
	}
	const want = Math.min(Math.max(fileSize, 0), maxBytes);
	const handle = await open(path, "r");
	try {
		const buffer = new Uint8Array(want);
		const { bytesRead } = want > 0 ? await handle.read(buffer, 0, want, 0) : { bytesRead: 0 };
		let sizeAfter = fileSize;
		try {
			sizeAfter = (await stat(path)).size;
		} catch {
			// The size observed before the read is the best remaining answer.
		}
		return {
			bytes: buffer.subarray(0, bytesRead),
			truncated: sizeAfter > maxBytes || bytesRead < sizeAfter,
			totalBytes: sizeAfter,
		};
	} finally {
		await handle.close();
	}
}

/**
 * The first project instruction file that exists in `cwd`, or the one a save would
 * create.
 *
 * Order and create-target both come from `PROJECT_PROMPT_FILENAMES`, the same list
 * `narrator-prompt` reads when it injects the file, so the dialog can only ever show
 * and rewrite the file that actually reaches the system prompt. `AGENTS.md` is the
 * create target: it is the cross-tool standard, whereas `AGENTS.override.md` is a
 * local-only override and `CLAUDE.md` is one tool's legacy name.
 */
async function resolveProjectPromptFile(cwd: string): Promise<{
	filename: string;
	path: string;
	exists: boolean;
}> {
	for (const filename of PROJECT_PROMPT_FILENAMES) {
		const candidate = join(cwd, filename);
		try {
			const info = await stat(candidate);
			// A directory at a candidate name is not a readable prompt file; keep looking
			// rather than reporting a broken editor for a perfectly normal checkout.
			if (info.isFile()) return { filename, path: candidate, exists: true };
		} catch {
			// Absent — the next candidate may be the real one.
		}
	}
	const filename = PROJECT_PROMPT_FILENAMES[1] ?? PROJECT_PROMPT_FILENAMES[0];
	return { filename, path: join(cwd, filename), exists: false };
}

/** Refuse a `cwd` that is not an existing directory, before it is used as a root. */
async function requireExistingDirectory(cwd: string): Promise<string> {
	const absolute = resolve(cwd);
	let info: Awaited<ReturnType<typeof stat>>;
	try {
		info = await stat(absolute);
	} catch {
		throw new ValidationError("The working directory does not exist");
	}
	if (!info.isDirectory()) throw new ValidationError("The working directory is not a directory");
	return absolute;
}

/**
 * GET /api/fs/project-prompt?cwd=...
 *
 * The content of the project instruction file for one directory, as the "new
 * narrator" dialog needs it: `{ filename, path, exists, content, truncated, hash }`.
 *
 * `filename` is always the file to edit — an existing candidate, or the one a save
 * would create when none exists (`exists: false`, `content: ""`). `hash` is the
 * optimistic lock to echo back on PUT.
 *
 * Read gate: this reads one of four well-known filenames from a directory the caller
 * names, so there is no traversal to defend against — the only exposure is a read of
 * a file the user could already read. Credential paths stay refused
 * (`fs-secret-paths`), because `AGENTS.md` next to someone's secrets is still a file
 * whose contents a caller should not harvest by directory name alone.
 */
fsRoutes.get("/project-prompt", async (c) => {
	const parsed = projectPromptReadSchema.safeParse({
		cwd: c.req.query("cwd") ?? "",
	});
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues[0]?.message ?? "cwd is required");
	}
	const cwd = await requireExistingDirectory(parsed.data.cwd);
	const file = await resolveProjectPromptFile(cwd);

	if (isSecretPlatformPath(file.path) || isSecretUserPath(file.path, homedir())) {
		throw new WriteRefusedError(SECRET_PATH_REFUSAL);
	}

	const bytes = file.exists
		? await readBoundedBytes(file.path, MAX_PROJECT_INSTRUCTIONS_BYTES)
		: null;
	return c.json({
		cwd,
		filename: file.filename,
		path: file.path,
		exists: file.exists && bytes !== null,
		content: bytes ? decodeUtf8Prefix(bytes.bytes) : "",
		truncated: bytes?.truncated ?? false,
		totalBytes: bytes?.totalBytes ?? null,
		hash: bytes ? createHash("sha256").update(bytes.bytes).digest("hex") : null,
		candidates: [...PROJECT_PROMPT_FILENAMES],
	});
});

/**
 * PUT /api/fs/project-prompt
 *
 * Save the project instruction file for one directory.
 *
 * Deliberately NOT `/api/fs/write`: that route is bounded by a NARRATOR's worktree
 * and requires a narrator id, and this dialog runs before any narrator exists. The
 * bound here is the same one, derived from the directory itself — `cwd` plus the
 * operator's extra writable roots, through the same `checkWriteBoundary`, so secret
 * paths, git internals and symlink escapes are refused identically.
 *
 * Two properties this must not lose:
 *
 * 1. **Optimistic lock.** An agent can rewrite `AGENTS.md` while the dialog is open.
 *    The client sends the hash it loaded; a mismatch is a 409 carrying the current
 *    text, never a silent overwrite of someone else's edit.
 *
 * 2. **Bounded bytes.** Both directions are capped at the same size the injector
 *    reads, so this cannot author a file that then blows up every system prompt in
 *    the directory.
 */
fsRoutes.put("/project-prompt", async (c) => {
	const parsed = projectPromptWriteSchema.safeParse(await readJsonBody(c.req));
	if (!parsed.success) {
		throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid request body");
	}
	const { filename, content, baseHash } = parsed.data;
	const cwd = await requireExistingDirectory(parsed.data.cwd);
	const target = join(cwd, filename);

	// The filename is a schema enum, so `target` is always directly inside `cwd`; the
	// boundary check is about what `cwd` RESOLVES to (secrets, `.git`, a symlinked
	// workspace), not about the name.
	const decision = checkWriteBoundary(target, [cwd, ...(settings.paths.extraWritableDirs ?? [])]);
	if (!decision.allowed || !decision.physicalPath) {
		throw new WriteRefusedError(describeWriteRefusal(decision.reason ?? "unresolvable"));
	}
	const physicalPath = decision.physicalPath;

	const payload = encodeFileBytesAs(content, "utf-8");
	if (payload.byteLength > MAX_PROJECT_INSTRUCTIONS_BYTES) {
		throw new ValidationError("Content exceeds the maximum prompt file size");
	}

	const existing = await readBoundedBytes(physicalPath, MAX_PROJECT_INSTRUCTIONS_BYTES);
	if (existing?.truncated) {
		throw new ValidationError("The prompt file is too large to edit through this dialog");
	}

	if (existing) {
		const currentHash = createHash("sha256").update(existing.bytes).digest("hex");
		if (!baseHash) {
			return c.json(
				{
					error: "The prompt file already exists",
					code: "STALE_WRITE",
					currentHash,
					currentContent: decodeUtf8Prefix(existing.bytes),
				},
				409,
			);
		}
		if (baseHash !== currentHash) {
			return c.json(
				{
					error: "The prompt file changed since it was opened",
					code: "STALE_WRITE",
					expectedHash: baseHash,
					currentHash,
					currentContent: decodeUtf8Prefix(existing.bytes),
				},
				409,
			);
		}
	} else if (baseHash) {
		return c.json(
			{
				error: "The prompt file was deleted since it was opened",
				code: "STALE_WRITE",
				expectedHash: baseHash,
				currentHash: null,
				currentContent: "",
			},
			409,
		);
	}

	// Keep the file's own line endings: a CRLF checkout whose prompt is rewritten with
	// LF would show every line as changed in the user's diff for a one-word edit.
	const lineEnding = detectLineEnding(existing ? decodeUtf8Prefix(existing.bytes) : content);
	const body = applyLineEnding(normalizeLineEndings(content), lineEnding);
	await writeFile(physicalPath, encodeFileBytesAs(body, "utf-8"));

	// The system prompt is rebuilt from the instruction cache on every loop iteration;
	// a same-size rewrite can keep the old stat signature, so drop the entry rather than
	// let the next turn inject the previous text.
	clearInstructionFileCache();

	const written = encodeFileBytesAs(body, "utf-8");
	return c.json({
		ok: true,
		path: physicalPath,
		filename,
		hash: createHash("sha256").update(written).digest("hex"),
	});
});
