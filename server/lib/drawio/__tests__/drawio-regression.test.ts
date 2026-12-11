import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { narraforkDir } from "../../../lib/settings";
import { resolvePermissionDecision } from "../../../services/narrator-permission";
import {
	createSession,
	getSessionState,
	listVersions,
	replaceXml,
	resetSessionsForTests,
	restoreVersion,
	setUserState,
} from "../session";
import { applyOperationsToXml, normalizeToMxfile } from "../xml";

afterEach(() => {
	resetSessionsForTests();
});

describe("draw.io XML regression fixes", () => {
	test("escapeAttr always escapes ampersands so HTML entities never leak into XML", () => {
		const normalized = normalizeToMxfile(
			'<mxCell id="2" value="Copyright &amp;copy; 2026 &amp;nbsp; Co." vertex="1" parent="1"><mxGeometry x="0" y="0" width="120" height="40" as="geometry"/></mxCell>',
		);
		expect(normalized.ok).toBe(true);
		if (!normalized.ok) return;
		expect(normalized.xml).toContain("&amp;copy;");
		expect(normalized.xml).toContain("&amp;nbsp;");
		expect(normalized.xml).not.toMatch(/[^&]&copy;/);
		expect(normalized.xml).not.toMatch(/[^&]&nbsp;/);
	});

	test("deleting a group cascades to descendants and external edges attached to them", () => {
		const initial = normalizeToMxfile(
			[
				'<mxCell id="grp" value="Group" style="group" vertex="1" parent="1"><mxGeometry x="0" y="0" width="200" height="120" as="geometry"/></mxCell>',
				'<mxCell id="child" value="Child" vertex="1" parent="grp"><mxGeometry x="10" y="10" width="80" height="40" as="geometry"/></mxCell>',
				'<mxCell id="ext" value="Outside" vertex="1" parent="1"><mxGeometry x="300" y="10" width="80" height="40" as="geometry"/></mxCell>',
				'<mxCell id="e1" edge="1" parent="1" source="child" target="ext"><mxGeometry relative="1" as="geometry"/></mxCell>',
			].join(""),
		);
		expect(initial.ok).toBe(true);
		if (!initial.ok) return;

		const deleted = applyOperationsToXml(initial.xml, [{ op: "delete", id: "grp" }]);
		expect(deleted.ok).toBe(true);
		if (!deleted.ok) return;
		expect(deleted.xml).not.toContain('id="grp"');
		expect(deleted.xml).not.toContain('id="child"');
		expect(deleted.xml).not.toContain('id="e1"');
		expect(deleted.xml).toContain('id="ext"');

		// Subsequent edit must succeed without hitting dangling source/target validation errors
		const followUp = applyOperationsToXml(deleted.xml, [
			{ op: "update", id: "ext", patch: { value: "Still editable" } },
		]);
		expect(followUp.ok).toBe(true);
	});

	test("unwraps draw.io UserObject and object wrappers so shape links do not break autosave", () => {
		const wrapped = [
			'<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>',
			'<UserObject id="2" label="Docs" link="https://example.com">',
			'<mxCell vertex="1" parent="1"><mxGeometry x="10" y="20" width="100" height="40" as="geometry"/></mxCell>',
			"</UserObject>",
			'<object id="3" label="Meta">',
			'<mxCell vertex="1" parent="1"><mxGeometry x="140" y="20" width="100" height="40" as="geometry"/></mxCell>',
			"</object>",
			"</root></mxGraphModel>",
		].join("");
		const normalized = normalizeToMxfile(wrapped);
		expect(normalized.ok).toBe(true);
		if (!normalized.ok) return;
		expect(normalized.xml).toContain('id="2"');
		expect(normalized.xml).toContain('value="Docs"');
		expect(normalized.xml).toContain('id="3"');
		expect(normalized.xml).toContain('value="Meta"');
	});
});

describe("draw.io restore preserves unversioned manual edits", () => {
	test("restoreVersion snapshots current user hand-edited state before replacing it", async () => {
		const narratorId = "drawio-reg-narrator";
		const created = await createSession(narratorId, { title: "Arch" });
		const v1 = await replaceXml(narratorId, created.id, {
			xml: '<mxCell id="2" value="V1" vertex="1" parent="1"><mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell>',
			baseRevision: created.revision,
			label: "v1",
		});
		expect(v1.ok).toBe(true);
		if (!v1.ok) return;

		const handEdited = await setUserState(narratorId, created.id, {
			xml: '<mxCell id="2" value="HandEdited" vertex="1" parent="1"><mxGeometry x="0" y="0" width="80" height="40" as="geometry"/></mxCell>',
			baseRevision: v1.revision,
		});
		expect(handEdited.ok).toBe(true);
		if (!handEdited.ok) return;

		const versionsBefore = await listVersions(narratorId, created.id);
		const v1Entry = versionsBefore?.find((entry) => entry.revision === v1.revision);
		expect(v1Entry).toBeDefined();
		if (!v1Entry) return;

		const restored = await restoreVersion(narratorId, created.id, v1Entry.id);
		expect(restored.ok).toBe(true);
		if (!restored.ok) return;

		const versionsAfter = await listVersions(narratorId, created.id);
		const backupEntry = versionsAfter?.find((entry) => entry.revision === handEdited.revision);
		expect(backupEntry).toBeDefined();
		if (!backupEntry) return;

		// Restoring the auto-preserved backup version recovers the user's hand-edited XML
		const recovered = await restoreVersion(narratorId, created.id, backupEntry.id);
		expect(recovered.ok).toBe(true);
		const finalState = await getSessionState(narratorId, created.id);
		expect(finalState?.xml).toContain("HandEdited");
	});
});

describe("Drawio protected-path write enforcement", () => {
	test("denies Drawio export and screenshot targeting .git internals even in bypassPermissions", () => {
		const cwd = "/tmp/fake-repo";
		for (const input of [
			{ action: "export", path: ".git/config", format: "xml" },
			{ action: "screenshot", file_path: ".git/hooks/pre-commit" },
		]) {
			const meta: { blacklistReason?: string } = {};
			const decision = resolvePermissionDecision({
				toolName: "Drawio",
				input,
				permMode: "bypassPermissions",
				cwd,
				meta,
			});
			expect(decision).toBe("deny");
			expect(meta.blacklistReason).toMatch(/\.git/i);
		}
	});

	test("denies Drawio export and screenshot targeting host ~/.narrafork/settings.json", () => {
		const cwd = "/tmp/fake-repo";
		const settingsPath = join(narraforkDir, "settings.json");
		for (const input of [
			{ action: "export", path: settingsPath, format: "xml" },
			{ action: "screenshot", file_path: settingsPath },
		]) {
			const meta: { blacklistReason?: string } = {};
			const decision = resolvePermissionDecision({
				toolName: "Drawio",
				input,
				permMode: "bypassPermissions",
				cwd,
				meta,
			});
			expect(decision).toBe("deny");
		}
	});

	test("allows Drawio non-file-writing actions in bypassPermissions", () => {
		const decision = resolvePermissionDecision({
			toolName: "Drawio",
			input: { action: "read" },
			permMode: "bypassPermissions",
			cwd: "/tmp/fake-repo",
		});
		expect(decision).toBe("allow");
	});
});
