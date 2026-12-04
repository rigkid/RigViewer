/**
 * Thin adapter bridging RigViewer's panelAccess() to the shared rigWebUi library.
 */
import { THEMES, mountRigUi } from "./vendor/rig-ui.mjs";

export function mountDocUi(hostEl, parsed, access, opts = {}) {
	if (!hostEl || !parsed || !access) return { dispose() {}, refresh() {} };
	const qTheme = new URLSearchParams(location.search).get("theme") || "";
	const theme = opts.theme || (THEMES.includes(qTheme) ? qTheme : undefined);
	const adapter = {
		get: (target, key) => access.getProperty(parsed, target, key),
		set: (target, key, value) => {
			access.setProperty(parsed, target, key, value);
			access.onChange?.();
		},
		action: (actionId) => {
			access.runAction?.(parsed, actionId);
			access.onChange?.();
		},
		hasAction: (actionId) => !access.supportedActions || access.supportedActions.has(actionId),
	};
	return mountRigUi(hostEl, parsed, adapter, {
		layout: "dock",
		theme,
		skipCodePanels: !!opts.skipCodePanels,
	});
}
