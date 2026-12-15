/**
 * Canonical identity of a path on this machine's filesystem.
 *
 * Split out of `local-backend.ts` so worker entries (the git current-baseline worker) can resolve
 * identities with the backend's exact semantics without loading the backend's graph, which
 * reaches the settings singleton. Only node built-ins and pure path helpers belong here.
 */
import { lstat, readlink, realpath } from "node:fs/promises";
import { posix as posixPath } from "node:path";
import { IS_WINDOWS } from "../../platform";
import { normalizeRealpathResult } from "../../platform-path";
import type { PathIdentity } from "./backend";
import { localPathSemantics } from "./path-semantics";

const MAX_POSIX_SYMLINKS = 40;

/**
 * Bun's POSIX realpath compatibility layer currently mishandles `\\` in pathnames.
 * Resolve paths component-by-component only for that edge case so a literal
 * backslash filename still gets a canonical identity.
 */
async function resolvePosixCanonicalPath(inputPath: string): Promise<string> {
	let pending = posixPath.isAbsolute(inputPath)
		? posixPath.normalize(inputPath)
		: posixPath.resolve(inputPath);
	let symlinkCount = 0;

	while (true) {
		const parts = posixPath.normalize(pending).split("/");
		let resolved = "/";
		let restarted = false;

		for (let index = 0; index < parts.length; index++) {
			const part = parts[index];
			if (!part || part === ".") continue;
			if (part === "..") {
				resolved = posixPath.dirname(resolved);
				continue;
			}

			const candidate = posixPath.join(resolved, part);
			const entry = await lstat(candidate);
			if (entry.isSymbolicLink()) {
				if (++symlinkCount > MAX_POSIX_SYMLINKS) {
					throw new Error(`Too many symbolic links while resolving ${inputPath}`);
				}
				const target = await readlink(candidate);
				const remainder = parts.slice(index + 1).join("/");
				pending = posixPath.isAbsolute(target)
					? posixPath.join(target, remainder)
					: posixPath.join(posixPath.dirname(candidate), target, remainder);
				restarted = true;
				break;
			}
			resolved = candidate;
		}

		if (!restarted) return resolved;
	}
}

export async function resolveCanonicalPath(inputPath: string): Promise<string> {
	if (IS_WINDOWS || !inputPath.includes("\\"))
		return normalizeRealpathResult(await realpath(inputPath));
	try {
		return await realpath(inputPath);
	} catch {
		return resolvePosixCanonicalPath(inputPath);
	}
}

function isMissingPathError(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

export async function resolveLocalPathIdentity(inputPath: string): Promise<PathIdentity> {
	const lexicalPath = localPathSemantics.resolve(process.cwd(), inputPath);
	try {
		return {
			lexicalPath,
			canonicalPath: await resolveCanonicalPath(lexicalPath),
			exists: true,
			runtimeGeneration: 0,
		};
	} catch (error) {
		if (!isMissingPathError(error)) throw error;
	}

	let ancestor = lexicalPath;
	const missingSegments: string[] = [];
	while (true) {
		try {
			const canonicalAncestor = await resolveCanonicalPath(ancestor);
			let canonicalPath = canonicalAncestor;
			for (let index = missingSegments.length - 1; index >= 0; index--) {
				canonicalPath = localPathSemantics.resolve(canonicalPath, missingSegments[index]);
			}
			return { lexicalPath, canonicalPath, exists: false, runtimeGeneration: 0 };
		} catch (error) {
			if (!isMissingPathError(error)) throw error;
		}

		const parent = localPathSemantics.dirname(ancestor);
		if (parent === ancestor) {
			throw new Error(`Path has no existing ancestor: ${lexicalPath}`);
		}
		const segment = ancestor.slice(parent.length).replace(/^[/\\]+/, "");
		missingSegments.push(segment);
		ancestor = parent;
	}
}
