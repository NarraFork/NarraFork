/** Standalone ZIP writer. Only this process loads the native compressor for a data export. */
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { chmod, link, lstat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_IMPORT_BYTES, MAX_SNAPSHOT_UNCOMPRESSED_BYTES } from "@shared/storage-transfer";
import { readZipArchive } from "../lib/zip-archive";
import {
	EXPORT_DIR_PREFIX,
	EXPORT_ZIP_JOB,
	EXPORT_ZIP_NAME,
	type ExportZipJob,
	MAX_SMALL_ENTRY_BYTES,
	SEALED_KEYS_ENTRY,
} from "./data-export-zip-protocol";

if (!process.send || process.env.GOMAXPROCS !== "4") process.exit(1);
let ownedDirectory: string | undefined;
// The parent normally reaps us before removing anything. If it dies mid-write there is
// nobody left to remove Bun's randomly named partial ZIP in the private directory.
process.once("disconnect", () => {
	try {
		if (ownedDirectory) rmSync(ownedDirectory, { recursive: true, force: true });
	} finally {
		process.exit(1);
	}
});

function fail(error: unknown): never {
	process.send?.(String(error).slice(0, 1024));
	process.exit(1);
}

async function writeZip() {
	const raw = process.env[EXPORT_ZIP_JOB];
	if (!raw || raw.length > 256) throw new Error("Invalid export ZIP request");
	const { directory, snapshot, sealed }: ExportZipJob = JSON.parse(raw);
	if (
		typeof directory !== "string" ||
		!directory.startsWith(EXPORT_DIR_PREFIX) ||
		!/^[a-zA-Z0-9]{6}$/.test(directory.slice(EXPORT_DIR_PREFIX.length)) ||
		typeof snapshot !== "boolean" ||
		typeof sealed !== "boolean"
	)
		throw new Error("Invalid export ZIP request");
	const dir = join(tmpdir(), directory);
	const input = join(dir, "input");
	for (const path of [dir, input]) {
		// Validate synchronously in this subprocess so a queued disconnect cannot beat ownership.
		const info = lstatSync(path);
		if (
			!info.isDirectory() ||
			(process.getuid && (info.uid !== process.getuid() || info.mode & 0o077))
		)
			throw new Error("Unsafe export ZIP directory");
	}
	ownedDirectory = dir;
	const entries: Record<string, Bun.ArchiveEntryInit> = {};
	const sizes = new Map<string, number>();
	const names = ["providers.json", "manifest.json"];
	if (snapshot) names.unshift("snapshot.db");
	if (sealed) names.push(SEALED_KEYS_ENTRY);
	for (const name of names) {
		const path = join(input, name);
		const info = await lstat(path);
		if (!info.isFile() || info.nlink !== 1) throw new Error(`Unsafe export ZIP input: ${name}`);
		const limit = name === "snapshot.db" ? MAX_SNAPSHOT_UNCOMPRESSED_BYTES : MAX_SMALL_ENTRY_BYTES;
		if (!info.size || info.size > limit) throw new Error(`Invalid export ZIP input size: ${name}`);
		sizes.set(name, info.size);
		entries[name] = { data: Bun.file(path), mode: 0o600 };
	}
	const target = join(dir, EXPORT_ZIP_NAME);
	if (lstatSync(target, { throwIfNoEntry: false }))
		throw new Error("Export ZIP target already exists");
	// Bun 1.5 copies the completed archive into an existing path, consuming twice the space.
	// Use a fresh name and publish exclusively only after verification. Keep the native
	// sibling temp file private too; umask is local to this dedicated process.
	if (process.platform !== "win32") process.umask(0o077);
	const pending = join(dir, `${crypto.randomUUID()}.zip`);
	// Include Bun's temporary file while a poorly compressible snapshot is still being written.
	const guard = setInterval(() => {
		try {
			for (const name of readdirSync(dir)) {
				const file = lstatSync(join(dir, name), { throwIfNoEntry: false });
				if (file && file.size > MAX_IMPORT_BYTES) fail("Export ZIP exceeds the import size limit");
			}
		} catch (error) {
			fail(error);
		}
	}, 250);
	try {
		await Bun.Archive.write(pending, entries, { format: "zip", level: 1 });
	} finally {
		clearInterval(guard);
	}
	const output = await lstat(pending);
	if (!output.isFile() || output.nlink !== 1) throw new Error("Unsafe export ZIP output");
	if (output.size > MAX_IMPORT_BYTES) throw new Error("Export ZIP exceeds the import size limit");
	await chmod(pending, 0o600);
	const archive = await readZipArchive(pending, {
		maxEntries: names.length,
		maxCentralDirectoryBytes: 4096,
		maxFileBytes: MAX_SNAPSHOT_UNCOMPRESSED_BYTES,
		maxTotalBytes: MAX_SNAPSHOT_UNCOMPRESSED_BYTES + 3 * MAX_SMALL_ENTRY_BYTES,
	});
	for (const entry of archive.entries) {
		if (
			sizes.get(entry.name) !== entry.uncompressedSize ||
			(entry.name !== "snapshot.db" && entry.compressedSize > MAX_SMALL_ENTRY_BYTES)
		)
			throw new Error("Invalid export ZIP entry");
		sizes.delete(entry.name);
	}
	if (sizes.size) throw new Error("Incomplete export ZIP");
	// link, unlike rename, cannot clobber a file or dangling symlink that appeared mid-write.
	// The two directory entries briefly share one inode; the archive is never copied.
	await link(pending, target);
	await unlink(pending);
}

await writeZip().catch(fail);
process.send("ok");
process.exit(0);
