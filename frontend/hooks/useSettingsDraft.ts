import {
	createContext,
	type Dispatch,
	type SetStateAction,
	useContext,
	useEffect,
	useRef,
} from "react";

/** 设置里一份还没保存的草稿。 */
export interface SettingsDraft {
	/** 草稿所在的路径：离开它（及其子路径）草稿就丢了。 */
	path: string;
	dirty: boolean;
	/** 存好了才返回 true。 */
	save: () => Promise<boolean>;
	discard: () => void;
	/** 草稿已另存、整页跳转后能恢复时返回 true，此时不提示。 */
	survivesUnload?: () => boolean;
}

/** 登记的是引用：前一份草稿保存后，后一份要用重新渲染过的内容。 */
export type SettingsDraftRef = { readonly current: SettingsDraft };

/** 由 /settings 布局提供，它持有当前有改动的草稿。 */
export const SettingsDraftContext = createContext<Dispatch<
	SetStateAction<readonly SettingsDraftRef[]>
> | null>(null);

/** 让 /settings 的离开确认管住本页草稿。不在设置布局里时不起作用。 */
export function useRegisterSettingsDraft(draft: SettingsDraft): void {
	const setDrafts = useContext(SettingsDraftContext);
	const latest = useRef(draft);
	latest.current = draft;
	const { dirty } = draft;
	useEffect(() => {
		if (!setDrafts || !dirty) return;
		setDrafts((drafts) => [...drafts, latest]);
		return () => setDrafts((drafts) => drafts.filter((item) => item !== latest));
	}, [setDrafts, dirty]);
}

/** 去往 `nextPathname` 会丢掉哪些草稿。实例设置的草稿在 /settings 内切换页面时仍在。 */
export function draftsLostByLeaving(
	drafts: readonly SettingsDraftRef[],
	nextPathname: string,
): SettingsDraftRef[] {
	return drafts.filter(
		({ current }) => current.dirty && !`${nextPathname}/`.startsWith(`${current.path}/`),
	);
}
