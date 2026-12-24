import { expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import { renderToStaticMarkup } from "react-dom/server";
import { InlineOverrideActions } from "./InlineOverrideActions";
import {
	usePermissionModeControl,
	type UsePermissionModeControlOptions,
	type UsePermissionModeControlResult,
} from "./use-permission-mode-control";

function setup(saveDefault: () => Promise<unknown>) {
	const saved: unknown[] = [];
	const overrides: unknown[] = [];
	const options: UsePermissionModeControlOptions = {
		narratorId: "n",
		narratorPlanReflectionAutoApproveOverride: "on",
		narratorDangerReflectionOverride: "strict",
		narratorQuestionReflectionOverride: "on",
		hasPlanTrait: false,
		planModeSupported: true,
		planReflectionSupported: true,
		dangerReflectionSupported: true,
		questionReflectionSupported: true,
		planReflectionAutoApproveGlobal: false,
		dangerReflectionGlobal: false,
		dangerReflectionGlobalLevel: "off",
		questionReflectionGlobal: false,
		settingsLoaded: true,
		enterPlanModeMutation: { mutate: () => {} },
		exitPlanModeMutation: { mutate: () => {} },
		reflectionOverridesMutation: { mutate: (input) => overrides.push(input) },
		updateSettingsMutation: {
			mutateAsync: (input) => {
				saved.push(input.agent);
				return saveDefault();
			},
		},
		confirm: async () => true,
		t: (key) => key,
	};
	let control: UsePermissionModeControlResult | undefined;
	function Probe() {
		control = usePermissionModeControl(options);
		return null;
	}
	renderToStaticMarkup(<Probe />);
	if (!control) throw new Error("The hook did not render");
	return { control, saved, overrides };
}

async function setAllAsDefault(control: UsePermissionModeControlResult) {
	control.handleSetPlanReflectionAsDefault();
	control.handleSetQuestionReflectionAsDefault();
	await control.handleSetDangerReflectionAsDefault();
	await Promise.resolve();
}

const defaults = [
	{ planReflectionAutoApprove: true },
	{ questionReflectionEnabled: true },
	{ dangerReflectionLevel: "strict", dangerReflectionEnabled: true },
];

test("the session follows the default again once the default is saved", async () => {
	const { control, saved, overrides } = setup(() => Promise.resolve({}));
	await setAllAsDefault(control);
	expect(saved).toEqual(defaults);
	expect(overrides).toEqual([
		{ id: "n", planReflectionAutoApproveOverride: "inherit" },
		{ id: "n", questionReflectionOverride: "inherit" },
		{ id: "n", dangerReflectionOverride: "inherit" },
	]);
});

test("the session keeps its own value while the default is not saved", async () => {
	const waiting = setup(() => new Promise(() => {}));
	void setAllAsDefault(waiting.control);
	await Promise.resolve();
	expect(waiting.saved).toEqual(defaults);
	expect(waiting.overrides).toEqual([]);

	const refused = setup(() => Promise.reject(new Error("not saved")));
	await setAllAsDefault(refused.control);
	expect(refused.saved).toEqual(defaults);
	expect(refused.overrides).toEqual([]);
});

test("set as default is offered only when a handler is given", () => {
	const render = (onSetAsDefault?: () => void) =>
		renderToStaticMarkup(
			<MantineProvider>
				<InlineOverrideActions
					visible
					disabled={false}
					onFollowDefault={() => {}}
					onSetAsDefault={onSetAsDefault}
					t={(key) => key}
				/>
			</MantineProvider>,
		);
	expect(render(() => {})).toContain("override_setAsDefault");
	expect(render()).toContain("override_followDefault");
	expect(render()).not.toContain("override_setAsDefault");
});
