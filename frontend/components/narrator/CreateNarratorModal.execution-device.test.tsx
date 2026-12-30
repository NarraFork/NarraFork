/**
 * Creating a session on an execution device.
 *
 * The dialog picks the executor first, because the directory field means something
 * different per device: a local path list (picker + favorites) on this server, a plain
 * absolute path on another machine. These tests pin the parts the server depends on:
 *  - "local" stays the default and submits no `deviceId`;
 *  - an offline device cannot be selected;
 *  - picking a remote device replaces the local picker and submits device + directory;
 *  - a remote entry point keeps its device + directory, and switching devices restores
 *    what was filled for each of them;
 *  - favorites stay clickable on a remote device;
 *  - a remote device with no directory blocks submit (the server refuses it too).
 */

import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

const box = ({ children }: { children?: ReactNode }) => <div>{children}</div>;

interface SelectOption {
	value?: string;
	label?: string;
	disabled?: boolean;
}

const create = mock((_data: Record<string, unknown>, _options?: unknown) => {});
const invalidateQueries = mock(() => Promise.resolve());
const setNarratorGitIdentity = mock(() => Promise.resolve({ ok: true }));

const devices = [
	{
		id: "win-box",
		name: "windows box",
		online: true,
		platform: { os: "windows" },
		defaultCwd: "C:\\work",
		scope: "project" as const,
	},
	{
		id: "asleep-box",
		name: "asleep box",
		online: false,
		defaultCwd: "/srv/app",
		scope: "project" as const,
	},
	{
		id: "global-box",
		name: "global box",
		online: true,
		defaultCwd: "/srv/global",
		scope: "global" as const,
	},
];

/** Text the mocked directory field will report on its next "type" click. */
let typedDirectory = "";
/** Favorites list returned by the mocked hook. */
let favoriteDirectories: { id: string; path: string; label?: string | null }[] = [];
/** Project ID the dialog asked workspace devices for. */
let workspaceDevicesProjectId: string | null | undefined;
let deviceData: { devices: typeof devices } | undefined;
let deviceError: Error | null;
let invokeCreate: (() => void) | undefined;

mock.module("@mantine/core", () => ({
	Alert: box,
	Badge: box,
	Box: box,
	Divider: box,
	Loader: box,
	SegmentedControl: box,
	Group: box,
	Stack: box,
	Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
	TextInput: ({
		label,
		value,
		onChange,
		error,
	}: {
		label?: string;
		value?: string;
		onChange?: (event: { currentTarget: { value: string } }) => void;
		error?: string;
	}) => (
		<div data-label={label} data-value={value ?? ""} data-error={error ?? ""}>
			<button
				type="button"
				data-type-directory="true"
				onClick={() => onChange?.({ currentTarget: { value: typedDirectory } })}
			/>
		</div>
	),
	Textarea: box,
	Menu: Object.assign(box, {
		Target: box,
		Dropdown: box,
		Label: box,
		Item: box,
		Divider: box,
	}),
	NumberInput: box,
	Tooltip: box,
	ActionIcon: box,
	Checkbox: box,
	ScrollArea: box,
	Select: ({
		label,
		data,
		value,
		onChange,
		error,
	}: {
		label?: string;
		data?: SelectOption[];
		value?: string;
		onChange?: (value: string | null) => void;
		error?: string;
	}) => (
		<div data-select={label} data-value={value ?? ""} data-error={error ?? ""}>
			{(data ?? []).map((item) =>
				item.value ? (
					<button
						key={item.value}
						type="button"
						data-device-option={item.value}
						disabled={item.disabled}
						onClick={() => onChange?.(item.value ?? null)}
					>
						{item.label}
					</button>
				) : null,
			)}
		</div>
	),
	Modal: ({ opened, children }: { opened: boolean; children?: ReactNode }) =>
		opened ? <div>{children}</div> : null,
	Button: ({
		children,
		disabled,
		onClick,
	}: {
		children?: ReactNode;
		disabled?: boolean;
		onClick?: () => void;
	}) => {
		if (children === "createNarrator") invokeCreate = onClick;
		return (
			<button type="button" disabled={disabled} onClick={onClick}>
				{children}
			</button>
		);
	},
}));
mock.module("@mantine/hooks", () => ({ useMediaQuery: () => false }));
mock.module("@mantine/notifications", () => ({ notifications: { show: mock(() => {}) } }));
mock.module("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const { QueryClient, useQuery: realUseQuery } = await import("@tanstack/react-query");
let deviceClient: InstanceType<typeof QueryClient> | undefined;
mock.module("@tanstack/react-query", () => ({
	useQuery: (options: import("@tanstack/react-query").UseQueryOptions) => {
		if (options.queryKey[0] !== "workspaceDevices") {
			return { data: { paths: { defaultProjectDir: "/instance" }, agent: {} } };
		}
		workspaceDevicesProjectId = options.queryKey[1] as string | null;
		if (deviceClient) return realUseQuery(options, deviceClient);
		return { data: deviceData, isLoading: !deviceData && !deviceError, error: deviceError };
	},
	useQueryClient: () => deviceClient ?? { invalidateQueries },
	useMutation: () => ({ mutate: mock(() => {}), reset: mock(() => {}), isPending: false }),
}));
mock.module("./model/ModelPickerMenu", () => ({ ModelPickerMenu: () => null }));
mock.module("../../hooks/useProjectDirStatus", () => ({
	useProjectDirStatus: () => ({ usablePath: "/instance", needsChoice: false, isLoading: false }),
}));
mock.module("../../hooks/useNarrator", () => ({
	useCreateNarrator: () => ({ mutate: create, isPending: false }),
}));
mock.module("../../hooks/usePromptLibrary", () => ({
	usePromptLibrary: () => ({ data: [], isLoading: false }),
	useCreatePrompt: () => ({ mutate: mock(() => {}), isPending: false }),
	useUpdatePrompt: () => ({ mutate: mock(() => {}), isPending: false }),
	useDeletePrompt: () => ({ mutate: mock(() => {}), isPending: false }),
}));
const mutation = { mutate: mock(() => {}), reset: mock(() => {}), isPending: false };
mock.module("../../hooks/useFavoriteDirectories", () => ({
	useFavoriteDirectories: () => ({ data: favoriteDirectories }),
	useCreateFavoriteDirectory: () => mutation,
	useDeleteFavoriteDirectory: () => mutation,
	useReorderFavoriteDirectories: () => mutation,
}));
mock.module("../../hooks/useGitIdentityVisibility", () => ({
	useGitIdentityVisibility: () => ({
		contextMenu: false,
		createModal: false,
		setContextMenu: () => {},
		setCreateModal: () => {},
	}),
}));
mock.module("../../hooks/useGitIdentities", () => ({
	useGitIdentities: () => ({
		data: [],
		isLoading: false,
		isError: false,
	}),
	useFolderGitIdentity: () => ({ data: undefined }),
	narratorGitIdentityQueryKey: (id: string) => ["narrator", id, "gitIdentity"],
}));
const getWorkspaceDevices = mock(async (_projectId: string) => deviceData);
mock.module("../../lib/narrator-ws-manager", () => ({ narratorWSManager: {} }));
mock.module("../../lib/api", () => ({
	api: {
		getWorkspaceDevices,
		getSettings: mock(() => {}),
		setNarratorGitIdentity,
		browseWorkspaceDirectory: mock(async () => ({
			path: "",
			entries: [],
			parent: null,
			sep: "\\",
			truncated: false,
		})),
	},
	getToken: () => null,
}));
// The local picker is a marker: these tests assert WHICH editor is shown, so a real
// picker (with its own queries) would only add moving parts.
mock.module("../common/DirectoryPicker", () => ({
	DirectoryPicker: ({ value, onChange }: { value?: string; onChange: (value: string) => void }) => (
		<button
			type="button"
			data-local-directory-picker="true"
			data-value={value ?? ""}
			onClick={() => onChange("")}
		/>
	),
}));
// Favorites render through @dnd-kit; the static list is all these tests need.
mock.module("@dnd-kit/core", () => ({
	closestCenter: () => null,
	DndContext: box,
	DragOverlay: box,
	KeyboardSensor: class {},
	PointerSensor: class {},
	useSensor: () => ({}),
	useSensors: () => [],
}));
mock.module("@dnd-kit/sortable", () => ({
	SortableContext: box,
	sortableKeyboardCoordinates: () => ({ x: 0, y: 0 }),
	useSortable: () => ({
		attributes: {},
		listeners: {},
		setNodeRef: () => {},
		transform: null,
		transition: undefined,
		isDragging: false,
	}),
	verticalListSortingStrategy: {},
}));
mock.module("@dnd-kit/utilities", () => ({ CSS: { Transform: { toString: () => undefined } } }));

const { CreateNarratorModalBody } = await import("./CreateNarratorModal");

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	const { document } = parseHTML("<html><body></body></html>");
	(globalThis as unknown as { window: unknown }).window = document;
	(globalThis as unknown as { document: unknown }).document = document;
	(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	container = document.createElement("div") as unknown as HTMLDivElement;
	document.body.appendChild(container as unknown as Node);
	root = createRoot(container);
	create.mockClear();
	favoriteDirectories = [];
	workspaceDevicesProjectId = undefined;
	deviceData = { devices };
	deviceError = null;
	invokeCreate = undefined;
});

afterEach(() => {
	act(() => root.unmount());
	deviceClient?.clear();
	deviceClient = undefined;
	getWorkspaceDevices.mockClear();
});

function render() {
	act(() => {
		root.render(<CreateNarratorModalBody opened onClose={() => {}} />);
	});
}

function submit() {
	const button = [...container.querySelectorAll("button")].find(
		(element) => element.textContent === "createNarrator",
	);
	if (!button) throw new Error("Create button not found");
	act(() => button.click());
}

function pickDevice(deviceId: string) {
	const option = container.querySelector(`[data-device-option="${deviceId}"]`);
	if (!option) throw new Error(`Device option ${deviceId} not rendered`);
	act(() => (option as unknown as HTMLButtonElement).click());
}

function directoryField(): HTMLElement | null {
	return container.querySelector('[data-label="workingDirectory"]');
}

function typeDirectory(value: string) {
	const field = directoryField();
	if (!field) throw new Error("Directory field not rendered");
	const button = field.querySelector("[data-type-directory]");
	if (!button) throw new Error("Directory field is not editable");
	typedDirectory = value;
	act(() => (button as unknown as HTMLButtonElement).click());
}

test("local stays the default and submits no device", () => {
	render();
	expect(container.querySelector("[data-local-directory-picker]")).not.toBeNull();
	expect(container.querySelector("[data-select]")?.getAttribute("data-value")).toBe("local");
	submit();
	expect(create).toHaveBeenCalledTimes(1);
	const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
	expect(payload.deviceId).toBeUndefined();
});

test("an offline device cannot be selected", () => {
	render();
	const offline = container.querySelector(
		'[data-device-option="asleep-box"]',
	) as unknown as HTMLButtonElement;
	expect(offline.disabled).toBe(true);
	const online = container.querySelector(
		'[data-device-option="win-box"]',
	) as unknown as HTMLButtonElement;
	expect(online.disabled).toBe(false);
});

test("picking a remote device swaps in its own path editor and submits device + directory", () => {
	render();
	pickDevice("win-box");
	// The local picker no longer applies: its favorites and drive list are meaningless there.
	expect(container.querySelector("[data-local-directory-picker]")).toBeNull();
	// The device's declared directory is prefilled, and it is editable.
	expect(directoryField()?.getAttribute("data-value")).toBe("C:\\work");
	typeDirectory("C:\\srv");
	expect(directoryField()?.getAttribute("data-value")).toBe("C:\\srv");
	submit();
	const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
	expect(payload.deviceId).toBe("win-box");
	expect(payload.cwd).toBe("C:\\srv");
});

test("opening on a remote device does not adopt this server's default directory", () => {
	act(() => {
		root.render(<CreateNarratorModalBody opened onClose={() => {}} initialDeviceId="win-box" />);
	});
	expect(container.querySelector("[data-select]")?.getAttribute("data-value")).toBe("win-box");
	// The instance default is /instance. It belongs to this server, so a remote
	// target that arrived without a directory must stay empty.
	expect(directoryField()?.getAttribute("data-value")).toBe("");
	expect(directoryField()?.getAttribute("data-error")).toBe("workingDirectoryRemoteRequired");
});

test("a mounted dialog drops the local directory when handed a remote device", () => {
	render();
	expect(container.querySelector("[data-local-directory-picker]")).not.toBeNull();
	act(() => {
		root.render(<CreateNarratorModalBody opened onClose={() => {}} initialDeviceId="win-box" />);
	});
	expect(directoryField()?.getAttribute("data-value")).toBe("");
});

test("a remote creation with no directory cannot be submitted", () => {
	render();
	pickDevice("win-box");
	typeDirectory("");
	expect(directoryField()?.getAttribute("data-error")).toBe("workingDirectoryRemoteRequired");
	const button = [...container.querySelectorAll("button")].find(
		(element) => element.textContent === "createNarrator",
	) as unknown as HTMLButtonElement;
	expect(button.disabled).toBe(true);
});

test("a remote entry point opens on its own device with its filled directory", () => {
	act(() => {
		root.render(
			<CreateNarratorModalBody
				opened
				onClose={() => {}}
				initialDeviceId="win-box"
				initialCwd={"C:\\srv\\app"}
			/>,
		);
	});
	expect(container.querySelector("[data-select]")?.getAttribute("data-value")).toBe("win-box");
	expect(directoryField()?.getAttribute("data-value")).toBe("C:\\srv\\app");
	// A sidebar-seeded remote dialog must not offer the local-only prompt editor.
	expect(
		[...container.querySelectorAll("button")].some(
			(element) => element.textContent === "projectPromptOpen",
		),
	).toBe(false);
	submit();
	const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
	expect(payload.deviceId).toBe("win-box");
	expect(payload.cwd).toBe("C:\\srv\\app");
});

test("switching devices remembers what was filled for each device", () => {
	act(() => {
		root.render(
			<CreateNarratorModalBody
				opened
				onClose={() => {}}
				initialDeviceId="win-box"
				initialCwd={"C:\\srv\\app"}
			/>,
		);
	});
	pickDevice("local");
	// No directory was entered for local yet, so its instance default applies.
	expect(container.querySelector("[data-local-directory-picker]")?.getAttribute("data-value")).toBe(
		"/instance",
	);
	pickDevice("win-box");
	// Switching back restores the remote directory the dialog opened with.
	expect(directoryField()?.getAttribute("data-value")).toBe("C:\\srv\\app");
});

test("favorites stay selectable on a remote device", () => {
	favoriteDirectories = [{ id: "fav-1", path: "C:\\fav\\repo", label: "fav repo" }];
	render();
	pickDevice("win-box");
	expect(directoryField()?.getAttribute("data-value")).toBe("C:\\work");
	const favoriteButton = [...container.querySelectorAll("button")].find(
		(element) => element.textContent === "fav repo",
	);
	if (!favoriteButton) throw new Error("Favorite button not rendered");
	act(() => favoriteButton.click());
	expect(directoryField()?.getAttribute("data-value")).toBe("C:\\fav\\repo");
});

test("switching away and back preserves cleared local and remote directories", () => {
	render();
	const local = () => container.querySelector<HTMLButtonElement>("[data-local-directory-picker]");
	expect(local()?.getAttribute("data-value")).toBe("/instance");
	act(() => local()?.click());
	pickDevice("win-box");
	typeDirectory("");
	pickDevice("local");
	expect(local()?.getAttribute("data-value")).toBe("");
	pickDevice("win-box");
	expect(directoryField()?.getAttribute("data-value")).toBe("");
});

function renderInheritedProjectDevice(id = "win-box") {
	act(() => {
		root.render(
			<CreateNarratorModalBody
				opened
				onClose={() => {}}
				initialDeviceId={id}
				initialCwd="/srv/app"
				sourceProjectId="proj-1"
				sourceProjectCanWrite
			/>,
		);
	});
}

function expectBlocked(reason: string) {
	expect(container.querySelector("[data-select]")?.getAttribute("data-error")).toBe(reason);
	expect(
		[...container.querySelectorAll("button")].find(
			(button) => button.textContent === "createNarrator",
		)?.disabled,
	).toBe(true);
	if (!invokeCreate) throw new Error("Missing create handler");
	act(invokeCreate);
	expect(create).not.toHaveBeenCalled();
}

for (const remount of [false, true]) {
	test(`reopening rechecks a fresh offline cache after reconnect (remount=${remount})`, async () => {
		deviceClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		deviceClient.setQueryData(["workspaceDevices", "proj-1"], deviceData);
		const dialog = (opened: boolean) => (
			<CreateNarratorModalBody
				opened={opened}
				onClose={() => {}}
				initialDeviceId="asleep-box"
				initialCwd="/srv/app"
				sourceProjectId="proj-1"
				sourceProjectCanWrite
			/>
		);
		await act(async () => {
			root.render(dialog(true));
		});
		expectBlocked("executionDeviceOfflineHint");
		act(() => {
			root.render(remount ? null : dialog(false));
		});
		getWorkspaceDevices.mockClear();
		deviceData = { devices: devices.map((device) => ({ ...device, online: true })) };
		await act(async () => {
			root.render(dialog(true));
		});
		expect(getWorkspaceDevices).toHaveBeenCalledWith("proj-1");
		// React Query schedules observer notifications after the request settles.
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
		submit();
		expect(create.mock.calls[0]?.[0]).toMatchObject({
			deviceId: "asleep-box",
			deviceProjectId: "proj-1",
		});
	});
}

test("a cold device list must resolve before project authorization is submitted", () => {
	deviceData = undefined;
	renderInheritedProjectDevice();
	expectBlocked("executionDeviceLoading");
	deviceData = { devices };
	renderInheritedProjectDevice();
	submit();
	expect(create.mock.calls[0]?.[0]).toMatchObject({
		deviceId: "win-box",
		deviceProjectId: "proj-1",
		cwd: "/srv/app",
	});
	expect(create.mock.calls[0]?.[0]?.contextProjectId).toBeUndefined();
});

test("a missing or offline inherited project device requires an explicit switch", () => {
	renderInheritedProjectDevice("removed");
	expectBlocked("executionDeviceMissing");
	renderInheritedProjectDevice("asleep-box");
	expectBlocked("executionDeviceOfflineHint");
	pickDevice("global-box");
	submit();
	expect(create.mock.calls[0]?.[0]?.deviceId).toBe("global-box");
});

test("device query failures block remote creation even with cached data but not local creation", () => {
	deviceError = new Error("failed");
	deviceData = undefined;
	renderInheritedProjectDevice();
	expectBlocked("executionDeviceLoadFailed");
	deviceData = { devices };
	renderInheritedProjectDevice();
	expectBlocked("executionDeviceLoadFailed");
	pickDevice("local");
	submit();
	expect(create).toHaveBeenCalledTimes(1);
	expect(create.mock.calls[0]?.[0]?.deviceId).toBeUndefined();
});

test("a project-scoped inherited device authorizes through deviceProjectId only", () => {
	act(() => {
		root.render(
			<CreateNarratorModalBody
				opened
				onClose={() => {}}
				initialDeviceId="win-box"
				initialCwd={"C:\\srv\\app"}
				sourceProjectId="proj-1"
				sourceProjectCanWrite
			/>,
		);
	});
	expect(workspaceDevicesProjectId).toBe("proj-1");
	submit();
	const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
	expect(payload.deviceId).toBe("win-box");
	expect(payload.deviceProjectId).toBe("proj-1");
	expect(payload.contextProjectId).toBeUndefined();
});

test("a global inherited device does not gain project membership", () => {
	act(() => {
		root.render(
			<CreateNarratorModalBody
				opened
				onClose={() => {}}
				initialDeviceId="global-box"
				initialCwd="/srv/global"
				sourceProjectId="proj-1"
				sourceProjectCanWrite
			/>,
		);
	});
	expect(workspaceDevicesProjectId).toBe("proj-1");
	submit();
	const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
	expect(payload.deviceId).toBe("global-box");
	expect(payload.deviceProjectId).toBeUndefined();
	expect(payload.contextProjectId).toBeUndefined();
});

test("a read-only source project disables project devices until an explicit change", () => {
	act(() => {
		root.render(
			<CreateNarratorModalBody
				opened
				onClose={() => {}}
				initialDeviceId="win-box"
				initialCwd={"C:\\srv\\app"}
				sourceProjectId="proj-1"
				sourceProjectCanWrite={false}
			/>,
		);
	});
	const select = container.querySelector("[data-select]");
	expect(select?.getAttribute("data-error")).toBe("executionDeviceProjectReadOnlyHint");
	const projectOption = container.querySelector(
		'[data-device-option="win-box"]',
	) as unknown as HTMLButtonElement;
	expect(projectOption.disabled).toBe(true);
	const globalOption = container.querySelector(
		'[data-device-option="global-box"]',
	) as unknown as HTMLButtonElement;
	expect(globalOption.disabled).toBe(false);
	const createButton = () =>
		[...container.querySelectorAll("button")].find(
			(element) => element.textContent === "createNarrator",
		) as unknown as HTMLButtonElement;
	expect(createButton().disabled).toBe(true);
	pickDevice("global-box");
	expect(container.querySelector("[data-select]")?.getAttribute("data-error")).toBe("");
	expect(createButton().disabled).toBe(false);
	submit();
	const payload = create.mock.calls[0]?.[0] as Record<string, unknown>;
	expect(payload.deviceId).toBe("global-box");
	expect(payload.deviceProjectId).toBeUndefined();
	expect(payload.contextProjectId).toBeUndefined();
});

test("a remote device hides the local-only project prompt editor", () => {
	render();
	const promptButton = () =>
		[...container.querySelectorAll("button")].find(
			(element) => element.textContent === "projectPromptOpen",
		);
	expect(promptButton()).toBeDefined();
	pickDevice("win-box");
	expect(promptButton()).toBeUndefined();
});
