import { expect, mock, spyOn, test } from "bun:test";
import { artifactsApi } from "@frontend/lib/api/artifacts";
import { confirmAuthUser, setToken } from "@frontend/lib/api/client";
import { watchArtifactThumbnail } from "./artifact-thumbnails";

const image = new Blob(["image"], { type: "image/png" });

test("visible tiles share a request, and only the last departure cancels it", async () => {
	const first = Promise.withResolvers<Blob>();
	const fetch = spyOn(artifactsApi, "getArtifactThumbnail")
		.mockReturnValueOnce(first.promise)
		.mockResolvedValue(image);
	try {
		const previous = mock();
		const current = mock();
		const remove = watchArtifactThumbnail("shared", "v1", previous);
		watchArtifactThumbnail("shared", "v1", current);
		remove?.();
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0][2].aborted).toBe(false);
		first.resolve(image);
		await first.promise;
		expect(previous).not.toHaveBeenCalled();
		expect(current).toHaveBeenCalledWith(image);
		watchArtifactThumbnail("shared", "v1", current);
		expect(current).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenCalledTimes(1);
		const leave = watchArtifactThumbnail("shared", "v2", previous);
		expect(fetch).toHaveBeenCalledTimes(2);
		leave?.();
		expect(fetch.mock.calls[1][2].aborted).toBe(true);
		await Promise.resolve();
		expect(previous).not.toHaveBeenCalled();
	} finally {
		fetch.mockRestore();
	}
});

test("account changes cancel active and queued thumbnails and discard all cached results", async () => {
	const storage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
	const data = new Map<string, string>();
	Object.defineProperty(globalThis, "localStorage", {
		configurable: true,
		value: {
			getItem: (key: string) => data.get(key) ?? null,
			setItem: (key: string, value: string) => data.set(key, value),
			removeItem: (key: string) => data.delete(key),
		},
	});
	const gate = Promise.withResolvers<Blob>();
	const fetch = spyOn(artifactsApi, "getArtifactThumbnail")
		.mockResolvedValueOnce(image)
		.mockReturnValue(gate.promise);
	try {
		const generation = setToken("first");
		confirmAuthUser(generation, "alice");
		const stale = mock();
		watchArtifactThumbnail("cached", "v1", stale);
		await Promise.resolve();
		for (const id of ["a", "b", "c", "queued"]) watchArtifactThumbnail(id, "v1", stale);
		expect(fetch).toHaveBeenCalledTimes(4);
		confirmAuthUser(generation, "bob");
		expect(fetch.mock.calls.slice(1).every(([, , signal]) => signal.aborted)).toBe(true);
		gate.resolve(image);
		await gate.promise;
		expect(stale).toHaveBeenCalledTimes(1);
		expect(fetch).toHaveBeenCalledTimes(4);
		confirmAuthUser(generation, "alice");
		watchArtifactThumbnail("cached", "v1", stale);
		expect(fetch).toHaveBeenCalledTimes(5);
		confirmAuthUser(setToken("renewed"), "alice");
		watchArtifactThumbnail("cached", "v1", stale);
		await gate.promise;
		expect(fetch).toHaveBeenCalledTimes(6);
		expect(stale).toHaveBeenCalledTimes(2);
	} finally {
		fetch.mockRestore();
		if (storage) Object.defineProperty(globalThis, "localStorage", storage);
		else Reflect.deleteProperty(globalThis, "localStorage");
	}
});

test("thumbnail concurrency and cache stay bounded and queued offscreen work never starts", async () => {
	const gate = Promise.withResolvers<Blob>();
	const fetch = spyOn(artifactsApi, "getArtifactThumbnail").mockReturnValue(gate.promise);
	try {
		const seen: number[] = [];
		const done = Promise.withResolvers<void>();
		const remove = Array.from({ length: 36 }, (_, index) =>
			watchArtifactThumbnail(`image-${index}`, "v1", () => {
				seen.push(index);
				if (seen.length === 35) done.resolve();
			}),
		);
		expect(fetch).toHaveBeenCalledTimes(3);
		remove[3]?.();
		gate.resolve(image);
		await done.promise;
		expect(fetch).toHaveBeenCalledTimes(35);
		expect(seen).not.toContain(3);
		watchArtifactThumbnail("image-35", "v1", () => {});
		expect(fetch).toHaveBeenCalledTimes(35);
		watchArtifactThumbnail("image-0", "v1", () => {});
		expect(fetch).toHaveBeenCalledTimes(36);
		await Promise.resolve();
	} finally {
		fetch.mockRestore();
	}
});
