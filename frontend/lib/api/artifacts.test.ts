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
