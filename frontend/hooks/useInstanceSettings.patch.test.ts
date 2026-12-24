import { describe, expect, test } from "bun:test";
import { DEFAULT_BRAND_ICON_COLOR } from "@shared/branding";
import {
	instanceSettingsPatch,
	type InstanceSettingsState,
	readInstanceSettings,
	rebaseInstanceSettings,
} from "./useInstanceSettings";

const stored = {
	server: {
		port: 443,
		host: "localhost",
		tls: {
			enabled: true,
			certFile: "/c.pem",
			keyFile: "/k.pem",
			caFile: "/ca.pem",
			passphrase: "********",
		},
	},
	paths: { defaultProjectDir: "/work" },
	branding: { name: "Team A", iconColor: "#ff0000" },
	agent: {
		defaultModel: "p:one",
		defaultReasoningEffort: "high",
		maxTurns: 100,
		computerUse: { enabled: false, binaryPath: "/bin/ocu" },
		contextThresholds: { standard: { compactStart: 95 }, large: { compactStart: 75 } },
		customRetryRules: [{ id: "r1", keyword: "one" }],
	},
};
const base = readInstanceSettings(stored);
const edit = (fields: Partial<InstanceSettingsState>) => ({ ...base, ...fields });

describe("instanceSettingsPatch", () => {
	test("没改就没有内容", () => {
		expect(instanceSettingsPatch(base, base)).toEqual({});
	});

	test("只含改过的分区和字段", () => {
		expect(instanceSettingsPatch(edit({ maxTurns: 50, port: 8443 }), base)).toEqual({
			server: { port: 8443 },
			agent: { maxTurns: 50 },
		});
	});

	test("服务端整个替换的嵌套值整个发送", () => {
		expect(instanceSettingsPatch(edit({ tlsAutoReissue: false }), base)).toEqual({
			server: {
				tls: {
					enabled: true,
					autoReissue: false,
					certFile: "/c.pem",
					keyFile: "/k.pem",
					caFile: "/ca.pem",
				},
			},
		});
		const contextThresholds = { standard: { compactStart: 80 }, large: { compactStart: 75 } };
		expect(instanceSettingsPatch(edit({ contextThresholds }), base)).toEqual({
			agent: { contextThresholds },
		});
	});

	test("清空 CA 文件会发送不带它的 TLS；填了新口令才带口令", () => {
		expect(instanceSettingsPatch(edit({ tlsCaFile: "" }), base)?.server?.tls).not.toHaveProperty(
			"caFile",
		);
		expect(instanceSettingsPatch(edit({ tlsPassphrase: "new" }), base)?.server?.tls).toMatchObject({
			passphrase: "new",
		});
	});

	test("桌面控制的开关和路径分开发送", () => {
		expect(instanceSettingsPatch(edit({ computerUseEnabled: true }), base)).toEqual({
			agent: { computerUse: { enabled: true } },
		});
		expect(instanceSettingsPatch(edit({ computerUseBinaryPath: " /opt/ocu " }), base)).toEqual({
			agent: { computerUse: { binaryPath: "/opt/ocu" } },
		});
	});

	test("清空用空字符串表示", () => {
		expect(
			instanceSettingsPatch(
				edit({
					projectDir: "",
					brandName: "",
					brandIconColor: DEFAULT_BRAND_ICON_COLOR,
					agentDefaultReasoningEffort: "",
				}),
				base,
			),
		).toEqual({
			paths: { defaultProjectDir: "" },
			branding: { name: "", iconColor: "" },
			agent: { defaultReasoningEffort: "" },
		});
	});

	test("反思档位连同旧的开关一起改", () => {
		expect(instanceSettingsPatch(edit({ dangerReflectionLevel: "off" }), base)).toEqual({
			agent: { dangerReflectionLevel: "off", dangerReflectionEnabled: false },
		});
	});

	test("新选了不可用的模型时不能保存", () => {
		expect(instanceSettingsPatch(edit({ defaultModel: "__agg__:old" }), base)).toBeNull();
	});
});

describe("rebaseInstanceSettings", () => {
	const latest = readInstanceSettings({
		...stored,
		paths: { defaultProjectDir: "/chosen-elsewhere" },
		agent: {
			...stored.agent,
			maxTurns: 200,
			defaultReasoningEffort: "low",
			customRetryRules: [
				{ id: "r1", keyword: "one" },
				{ id: "r2", keyword: "two" },
			],
		},
	});

	test("没动过的字段采用新值，动过的保留草稿", () => {
		const next = rebaseInstanceSettings(edit({ maxTurns: 50 }), base, latest);
		expect(next.maxTurns).toBe(50);
		expect(next.projectDir).toBe("/chosen-elsewhere");
		expect(next.agentDefaultReasoningEffort).toBe("low");
		// 之后的保存只发自己改的那一项。
		expect(instanceSettingsPatch(next, latest)).toEqual({ agent: { maxTurns: 50 } });
	});

	test("没有草稿时与新值完全一致", () => {
		expect(rebaseInstanceSettings(base, base, latest)).toEqual(latest);
	});

	test("规则列表把本地的改动叠加到新列表上", () => {
		const mine = { id: "r3", keyword: "three" };
		const next = rebaseInstanceSettings(
			edit({ customRetryRules: [...base.customRetryRules, mine] }),
			base,
			latest,
		);
		expect(next.customRetryRules.map((rule) => rule.id)).toEqual(["r1", "r2", "r3"]);
	});

	test("保存后以提交内容为基线，口令框清空，保存期间的新改动保留", () => {
		const submitted = edit({ tlsPassphrase: "secret", brandName: " Team B " });
		const response = readInstanceSettings({
			...stored,
			branding: { ...stored.branding, name: "Team B" },
		});
		const next = rebaseInstanceSettings({ ...submitted, maxTurns: 7 }, submitted, response);
		expect(next.tlsPassphrase).toBe("");
		expect(next.brandName).toBe("Team B");
		expect(next.maxTurns).toBe(7);
	});
});
