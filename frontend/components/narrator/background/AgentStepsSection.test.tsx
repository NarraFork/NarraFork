import { afterEach, expect, test } from "bun:test";
import { MantineProvider } from "@mantine/core";
import type { AgentStep } from "@shared/agent-steps";
import { createInstance } from "i18next";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import enNarrator from "../../../locales/en/narrator.json";
import { AgentStepsSection } from "./AgentStepsSection";
import type { AgentWithHelpers } from "./useAgentSteps";

let root: Root | undefined;
let container: HTMLDivElement;

const agent = (
	steps: AgentStep[],
	helpers: AgentWithHelpers["helpers"] = [],
): AgentWithHelpers => ({
	narratorId: "child",
	parentId: "boss",
	title: "Child",
	status: "working",
	steps,
	helpers,
});

async function mount(value: AgentWithHelpers, onOpen: (id: string) => void = () => {}) {
	const { window } = parseHTML("<!doctype html><html><body></body></html>");
	Object.assign(globalThis, {
		window,
		document: window.document,
		navigator: window.navigator,
		Event: window.Event,
		HTMLElement: window.HTMLElement,
		Element: window.Element,
		Node: window.Node,
		matchMedia: () => ({
			matches: false,
			addEventListener() {},
			removeEventListener() {},
			addListener() {},
			removeListener() {},
		}),
		IS_REACT_ACT_ENVIRONMENT: true,
	});
	const i18n = createInstance();
	await i18n.init({
		lng: "en",
		ns: ["narrator"],
		defaultNS: "narrator",
		resources: { en: { narrator: enNarrator } },
		interpolation: { escapeValue: false },
	});
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
	await act(async () =>
		root?.render(
			<I18nextProvider i18n={i18n}>
				<MantineProvider>
					<AgentStepsSection agent={value} onOpen={onOpen} />
				</MantineProvider>
			</I18nextProvider>,
		),
	);
}
const click = (selector: string) =>
	act(async () => {
		container.querySelector(selector)?.dispatchEvent(new Event("click", { bubbles: true }));
	});

afterEach(async () => {
	await act(async () => root?.unmount());
	root = undefined;
});

test("a row says how far the agent is, and unfolds to its steps", async () => {
	await mount(
		agent([
			{ text: "Read the code", status: "done" },
			{ text: "Write the fix", status: "doing" },
			{ text: "Test it", status: "todo" },
		]),
	);
	const toggle = container.querySelector("[aria-expanded]");
	expect(toggle?.textContent).toBe("1/3 · Write the fix");
	expect(container.querySelectorAll("[data-agent-step]")).toHaveLength(0);
	await click("[aria-expanded]");
	const states = [...container.querySelectorAll("[data-agent-step]")].map((row) =>
		row.getAttribute("data-agent-step"),
	);
	expect(states).toEqual(["done", "doing", "todo"]);
});

test("agents it handed work to are listed under it and open on a click", async () => {
	const opened: string[] = [];
	const helper = {
		narratorId: "helper",
		parentId: "child",
		title: "Dig",
		status: "idle",
		steps: [{ text: "Find it", status: "done" as const }],
	};
	await mount(agent([], [helper]), (id) => opened.push(id));
	expect(container.querySelector("[aria-expanded]")?.textContent).toBe("1 helper");
	await click("[aria-expanded]");
	expect(container.querySelector('[data-agent-helper="helper"]')?.textContent).toBe(
		"Digstopped1/1",
	);
	await click('[data-agent-helper="helper"] button');
	expect(opened).toEqual(["helper"]);
});

test("an agent without steps or helpers adds nothing to its row", async () => {
	await mount(agent([]));
	expect(container.querySelector("[data-agent-steps]")).toBeNull();
});
