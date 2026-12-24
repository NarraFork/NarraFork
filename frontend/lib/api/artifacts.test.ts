import { expect, spyOn, test } from "bun:test";
import { businessTransport } from "../business-transport";
import { artifactsApi } from "./artifacts";

test("artifact filters and cursor stay together, omitted fields are not serialized", async () => {
	const read = spyOn(businessTransport, "request").mockImplementation(async () =>
		Response.json({ items: [], nextCursor: null }),
	);
	try {
		const filters = {
			q: "登录 / a&b",
			usage: "long_term",
			format: "canvas",
			projectId: "project",
			narratorId: "session",
			creatorId: "user",
			sharing: "sent",
			updatedAfter: new Date().toISOString(),
			cursor: "cursor:+/=",
		} as const;
		const controller = new AbortController();
		await artifactsApi.listArtifacts({ ...filters, updatedBefore: undefined }, controller.signal);
		const [path, options] = read.mock.calls[0];
		const url = new URL(path, "https://fixture.test");
		expect(url.pathname).toBe("/api/artifacts");
		expect(Object.fromEntries(url.searchParams)).toEqual(filters);
		controller.abort();
		expect(options?.signal?.aborted).toBe(true);
	} finally {
		read.mockRestore();
	}
});

test("thumbnails use a private, revision-bound, bounded image endpoint", async () => {
	const bytes = 512 * 1024;
	const image = { "Content-Type": "image/png" };
	const read = spyOn(businessTransport, "request")
		.mockResolvedValueOnce(new Response(new Uint8Array(bytes), { headers: image }))
		.mockResolvedValueOnce(new Response(null, { status: 413 }))
		.mockResolvedValueOnce(new Response(null, { status: 404 }))
		.mockResolvedValueOnce(new Response("<svg/>", { headers: { "Content-Type": "image/svg+xml" } }))
		.mockResolvedValueOnce(new Response("<html>"))
		.mockResolvedValueOnce(new Response(null, { headers: image }))
		.mockResolvedValueOnce(
			new Response("1", { headers: { ...image, "Content-Length": String(bytes + 1) } }),
		)
		.mockResolvedValueOnce(new Response(new Uint8Array(bytes + 1), { headers: image }));
	try {
		const { signal } = new AbortController();
		const thumbnail = () => artifactsApi.getArtifactThumbnail("a/b", "v1 &?", signal);
		const blob = await thumbnail();
		expect(blob?.size).toBe(bytes);
		expect(blob?.type).toBe("image/png");
		expect(read.mock.calls[0][1]).toMatchObject({ signal, redirect: "error", cache: "no-store" });
		expect(await thumbnail()).toBeNull();
		expect(await thumbnail()).toBeNull();
		await expect(thumbnail()).rejects.toThrow("INVALID_THUMBNAIL_TYPE");
		await expect(thumbnail()).rejects.toThrow("INVALID_THUMBNAIL_TYPE");
		await expect(thumbnail()).rejects.toThrow("EMPTY_THUMBNAIL");
		await expect(thumbnail()).rejects.toThrow("RESOURCE_TOO_LARGE");
		await expect(thumbnail()).rejects.toThrow("RESOURCE_TOO_LARGE");
		expect(new Set(read.mock.calls.map(([path]) => path))).toEqual(
			new Set(["/api/artifacts/a%2Fb/thumbnail?revision=v1+%26%3F"]),
		);
	} finally {
		read.mockRestore();
	}
});

test("a failed or oversized download is never handed to the preview as file bytes", async () => {
	const read = spyOn(businessTransport, "request")
		.mockResolvedValueOnce(Response.json({ error: "Revoked" }, { status: 403 }))
		.mockResolvedValueOnce(new Response("1234"));
	try {
		const { signal } = new AbortController();
		await expect(artifactsApi.downloadArtifact("file", signal)).rejects.toMatchObject({
			status: 403,
		});
		await expect(artifactsApi.downloadArtifact("file", signal, 3)).rejects.toThrow(
			"RESOURCE_TOO_LARGE",
		);
		expect(read).toHaveBeenCalledTimes(2);
	} finally {
		read.mockRestore();
	}
});
