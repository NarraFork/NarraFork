import { getClientIp } from "@server/lib/client-ip";
import { AppError, RateLimitError } from "@server/lib/errors";
import { narratorPrincipalOf } from "@server/lib/narrator-access";
import {
	addFileArtifact,
	createArtifactHandoff,
	listArtifacts,
	updateArtifact,
} from "@server/services/artifacts";
import {
	type ArtifactReader,
	artifactShareRateLimiter,
	createArtifactShare,
	listArtifactShares,
	openArtifactStream,
	readArtifact,
	readArtifactStream,
	readArtifactThumbnail,
	revokeArtifactShare,
} from "@server/services/artifacts-sharing";
import { resolveArtifactCanvas } from "@server/services/artifacts-store";
import { ARTIFACT_FORMATS, ARTIFACT_USAGES, isInlineArtifactMime } from "@shared/artifacts";
import { type Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";

const id = z
	.string()
	.min(1)
	.max(200)
	.regex(/^[\w-]+$/);
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const filters = z.strictObject({
	q: z.string().trim().max(150).optional(),
	format: z.enum(ARTIFACT_FORMATS).optional(),
	usage: z.enum(ARTIFACT_USAGES).optional(),
	projectId: id.optional(),
	narratorId: id.optional(),
	creatorId: id.optional(),
	updatedAfter: date.optional(),
	updatedBefore: date.optional(),
	sharing: z.enum(["sent", "received"]).optional(),
	limit: z.coerce.number().int().min(1).max(100).optional(),
	cursor: z.string().max(64).optional(),
});
const metadata = z.strictObject({
	title: z.string().trim().min(1).max(160).optional(),
	description: z.string().trim().max(500).optional(),
	usage: z.enum(ARTIFACT_USAGES).optional(),
});
const file = metadata.extend({ narratorId: id, path: z.string().min(1).max(4096) });
const patch = metadata.refine((fields) => Object.keys(fields).length > 0);
const grant = z.strictObject({ recipientId: id.optional(), version: z.enum(["fixed", "latest"]) });
const target = z.strictObject({ narratorId: id });
const thumbnailQuery = z.strictObject({ revision: z.tuple([id]) });
// Retain only the verified session id across potentially long snapshot I/O, never its token.
function requestActor(c: Context) {
	return { ...narratorPrincipalOf(c), sid: c.get("user")?.sid };
}
function headers(c: Context) {
	c.header("Cache-Control", "no-store");
	c.header("Referrer-Policy", "no-referrer");
	c.header("X-Robots-Tag", "noindex, nofollow, noarchive");
	c.header("X-Content-Type-Options", "nosniff");
}
async function content(c: Context, reader: ArtifactReader, download: boolean) {
	if (Object.keys(c.req.query()).length)
		throw new AppError("Unexpected artifact query", 400, "ARTIFACT_QUERY");
	const result = await readArtifact(reader, download, c.req.raw.signal, true);
	if ("json" in result) {
		c.header("Content-Type", "application/json; charset=UTF-8");
		return c.body(result.json);
	}
	if (!download || result.content.kind !== "file") return c.json(result.content);
	c.header("Content-Disposition", attachment(result.content.name));
	if (result.path) {
		c.header("Content-Security-Policy", "default-src 'none'; sandbox");
		c.header("Content-Type", result.content.mime);
		c.header("Content-Length", String(result.content.bytes));
		return c.body(Bun.file(result.path).stream());
	}
	return binary(c, result.content.mime, result.bytes!);
}
function attachment(name: string) {
	return `attachment; filename*=UTF-8''${encodeURIComponent(name).replaceAll("'", "%27")}`;
}
function binary(c: Context, mime: string, bytes: Buffer) {
	c.header("Content-Security-Policy", "default-src 'none'; sandbox");
	c.header("Content-Type", mime);
	c.header("Content-Length", String(bytes.length));
	return c.body(new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.length));
}

/** Session credentials are checked at the mount. No public action can enter these handlers. */
export const artifactRoutes = new Hono();
artifactRoutes.use("*", async (c, next) => {
	headers(c);
	if (!narratorPrincipalOf(c).userId)
		throw new AppError("Sign in to open artifacts", 401, "ARTIFACT_AUTH");
	await next();
});
artifactRoutes.use("*", bodyLimit({ maxSize: 16 * 1024 }));
artifactRoutes.onError((error, c) => {
	if (error instanceof z.ZodError || error instanceof SyntaxError)
		return c.json({ error: "Invalid artifact request", code: "ARTIFACT_INPUT" }, 400);
	if (error instanceof RateLimitError) c.header("Retry-After", String(error.retryAfterSeconds));
	if (error instanceof AppError)
		return c.json({ error: error.message, code: error.code }, error.statusCode as 400);
	return c.json({ error: "Could not process this artifact", code: "ARTIFACT_FAILED" }, 500);
});
artifactRoutes.get("/", async (c) =>
	c.json(await listArtifacts(requestActor(c), filters.parse(c.req.query()), c.req.raw.signal)),
);
artifactRoutes.post("/", async (c) => {
	const input = file.parse(await c.req.json());
	return c.json(
		await addFileArtifact({
			...input,
			userId: narratorPrincipalOf(c).userId,
			signal: c.req.raw.signal,
		}),
		201,
	);
});
artifactRoutes.patch("/:id", async (c) =>
	c.json(
		updateArtifact(
			narratorPrincipalOf(c),
			id.parse(c.req.param("id")),
			patch.parse(await c.req.json()),
		),
	),
);
artifactRoutes.get("/:id/thumbnail", async (c) => {
	const {
		revision: [revision],
	} = thumbnailQuery.parse(c.req.queries());
	const { mime, bytes } = await readArtifactThumbnail(
		{ actor: requestActor(c), artifactId: id.parse(c.req.param("id")) },
		revision,
		c.req.raw.signal,
	);
	return binary(c, mime, bytes);
});
artifactRoutes.get("/:id/canvas", (c) =>
	c.json({ canvas: resolveArtifactCanvas(narratorPrincipalOf(c), id.parse(c.req.param("id"))) }),
);
artifactRoutes.get("/:id/shares", (c) =>
	c.json(listArtifactShares(narratorPrincipalOf(c), id.parse(c.req.param("id")))),
);
artifactRoutes.post("/:id/shares", async (c) =>
	c.json(
		await createArtifactShare(
			requestActor(c),
			id.parse(c.req.param("id")),
			grant.parse(await c.req.json()),
			c.req.raw.signal,
		),
		201,
	),
);
artifactRoutes.delete("/:id/shares/:shareId", (c) => {
	revokeArtifactShare(
		narratorPrincipalOf(c),
		id.parse(c.req.param("id")),
		id.parse(c.req.param("shareId")),
	);
	return c.json({ ok: true });
});
artifactRoutes.post("/:id/stream", async (c) =>
	c.json(
		await openArtifactStream(
			{ actor: requestActor(c), artifactId: id.parse(c.req.param("id")) },
			c.req.raw.signal,
		),
	),
);
artifactRoutes.post("/:id/continue", async (c) => {
	const { narratorId } = target.parse(await c.req.json());
	return c.json(
		createArtifactHandoff(narratorPrincipalOf(c), id.parse(c.req.param("id")), narratorId),
	);
});

/** Closed, read-only prefix, with neither a session fallback nor a path-based reader. */
export const publicArtifactRoutes = new Hono();
const missing = (c: Context) =>
	c.json({ error: "Share link unavailable", code: "ARTIFACT_UNAVAILABLE" }, 404);
publicArtifactRoutes.use("*", async (c, next) => {
	headers(c);
	artifactShareRateLimiter.consume("ip", getClientIp(c));
	await next();
});
publicArtifactRoutes.onError((error, c) => {
	if (error instanceof RateLimitError) c.header("Retry-After", String(error.retryAfterSeconds));
	if (error instanceof AppError && error.statusCode === 429)
		return c.json({ error: "Too many sharing requests", code: error.code }, 429);
	return missing(c);
});
for (const action of ["content", "download"] as const) {
	artifactRoutes.get(`/:id/${action}`, (c) =>
		content(
			c,
			{ actor: requestActor(c), artifactId: id.parse(c.req.param("id")) },
			action === "download",
		),
	);
	publicArtifactRoutes.get(`/:shareId/${action}`, (c) => {
		const shareId = id.parse(c.req.param("shareId"));
		return content(
			c,
			{ shareId, authorization: c.req.header("Authorization") },
			action === "download",
		);
	});
}
publicArtifactRoutes.post("/:shareId/stream", async (c) =>
	c.json(
		await openArtifactStream(
			{ shareId: id.parse(c.req.param("shareId")), authorization: c.req.header("Authorization") },
			c.req.raw.signal,
		),
	),
);
publicArtifactRoutes.all("*", missing);

/**
 * The ticket is the credential, so this needs no session and no share header. Returns the plain
 * `Bun.file` response, never one rebuilt by Hono: that is what serves Range and 206 natively.
 */
export const artifactStreamRoutes = new Hono();
artifactStreamRoutes.get("/:ticket", async (c) => {
	const secure = {
		"Cache-Control": "no-store",
		"Referrer-Policy": "no-referrer",
		"X-Robots-Tag": "noindex, nofollow, noarchive",
		"X-Content-Type-Options": "nosniff",
	};
	let file: Awaited<ReturnType<typeof readArtifactStream>>;
	try {
		file = await readArtifactStream(c.req.param("ticket"), c.req.raw.signal);
	} catch {
		// Only failures count: playing a video asks for many ranges.
		try {
			artifactShareRateLimiter.consume("ip", getClientIp(c));
		} catch {
			return Response.json(
				{ error: "Too many requests", code: "PUBLIC_SHARE_RATE_LIMITED" },
				{ status: 429, headers: secure },
			);
		}
		return Response.json(
			{ error: "File link unavailable", code: "ARTIFACT_UNAVAILABLE" },
			{ status: 404, headers: secure },
		);
	}
	const download = c.req.query("download") === "1" || !isInlineArtifactMime(file.mime);
	return new Response(Bun.file(file.path), {
		headers: {
			...secure,
			"Content-Type": file.mime,
			"Content-Disposition": download ? attachment(file.name) : "inline",
			"Accept-Ranges": "bytes",
			// Chrome's PDF viewer refuses to run under a sandbox; it is isolated by itself.
			"Content-Security-Policy":
				file.mime === "application/pdf"
					? "default-src 'none'; base-uri 'none'; form-action 'none'"
					: "default-src 'none'; sandbox",
		},
	});
});
