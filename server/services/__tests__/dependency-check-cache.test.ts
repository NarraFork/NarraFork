import { expect, test } from "bun:test";
import { createCachedDependencyCheck, type DependencyCheckResult } from "../dependency-service";

/** `null` means "no package manager found"; a default parameter would turn `undefined` into "apt". */
function result(installed: boolean, packageManager: string | null = "apt") {
	return {
		platform: "linux",
		packageManager: packageManager ?? undefined,
		runtimeEnvironment: { android: false, proot: false, termux: false, containerSupport: true },
		allRequiredMet: installed,
		dependencies: [
			{
				name: "git",
				required: true,
				installed,
				platformSupported: true,
				installCommands: {},
			},
		],
	} as DependencyCheckResult;
}

test("a fully satisfied answer is reused for the TTL, then probed again", () => {
	let now = 1_000;
	let probes = 0;
	const check = createCachedDependencyCheck(
		() => {
			probes++;
			return result(true);
		},
		() => now,
		60_000,
	);
	const first = check.check();
	expect(check.check()).toBe(first);
	expect(probes).toBe(1);
	now += 60_001;
	check.check();
	expect(probes).toBe(2);
});

test("an answer with anything missing is never cached, so a re-check after an install is fresh", () => {
	let probes = 0;
	const answers = [result(false), result(true, null), result(true)];
	const check = createCachedDependencyCheck(
		() => answers[Math.min(probes++, 2)],
		() => 0,
	);
	expect(check.check().allRequiredMet).toBe(false);
	expect(check.check().packageManager).toBeUndefined();
	expect(check.check().packageManager).toBe("apt");
	expect(probes).toBe(3);
});

test("invalidate drops a cached answer", () => {
	let probes = 0;
	const check = createCachedDependencyCheck(
		() => {
			probes++;
			return result(true);
		},
		() => 0,
	);
	check.check();
	check.invalidate();
	check.check();
	expect(probes).toBe(2);
});
