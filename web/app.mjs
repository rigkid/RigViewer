/**
 * RigViewer web host — document-first present (ImTui only for rig.ui.*; ?edit=1 for IDE).
 */
import { parseDocumentText, mountViewer, documentWantsShaderPreview } from "./viewer.mjs";
import { mountDocUi } from "./doc-ui.mjs";
import { validateDocument } from "./validate.mjs";
import { createCodeEditor } from "./editor.mjs";
import {
	assessDocSize,
	buildDocUrl,
	decodeDocPayload,
	encodeDocPayload,
	loadLocalSketch,
	saveLocalSketch,
} from "./share.mjs";
import { getProperty, setProperty, runAction, SUPPORTED_ACTION_IDS } from "./parse.mjs";
import { clampStoryScroll, drawStory, storyRows } from "./story.mjs";
import {
	C,
	ImTui,
	TuiDock,
	drawTui,
	gridMetrics,
	drawDocumentPanel,
	drawOrphanControls,
	WIN,
	issueColor,
	viewMenuItems,
	syncHostWindows,
} from "./tui/index.mjs";

const tuiCanvas = document.getElementById("tui");
let view = document.getElementById("view");
const codePane = document.getElementById("code-pane");
const codeTabs = document.getElementById("code-tabs");
const codeLang = document.getElementById("code-lang");
const codeHost = document.getElementById("code-host");
const docUiHost = document.getElementById("doc-ui");
const fileInput = document.getElementById("file");
const boot = document.getElementById("boot");
const noteEl = document.getElementById("note");
const emptyEl = document.getElementById("empty");
const docTitleEl = document.getElementById("doc-title");
const docModeEl = document.getElementById("doc-mode");
const hostIssuesBtn = document.getElementById("host-issues");
const issuesDrawer = document.getElementById("issues-drawer");
const issuesList = document.getElementById("issues-list");
const issuesClose = document.getElementById("issues-close");
const exToggle = document.getElementById("ex-toggle");
const exDropdown = document.getElementById("ex-dropdown");
const hostToggle = document.getElementById("host-toggle");
const hostDropdown = document.getElementById("host-dropdown");
const dataHost = document.getElementById("data-host");
const hostDataBtn = document.getElementById("host-data");
const embed = document.documentElement.classList.contains("embed");
const editMode = document.documentElement.classList.contains("edit");
const documentFirst = !embed && !editMode;
const coarsePointer = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
let dataMode = false;
/** @type {{ originX: number, originY: number, cellW: number, cellH: number, cols: number, rows: number } | null} */
let lastMetrics = null;

const tuiCtx = tuiCanvas?.getContext("2d");
const tui = new ImTui();
const dock = new TuiDock();

/** @type {{ dispose: () => void, invalidate?: () => void, getTime?: () => number, resize?: () => void } | null} */
let handle = null;
/** @type {{ dispose: () => void, refresh?: () => void } | null} */
let docUiHandle = null;
/** @type {string | null} */
let currentText = null;
/** @type {string} */
let currentTitle = "";
/** @type {string} */
let currentLabel = "";
/** @type {object | null} */
let currentParsed = null;
/** @type {ReturnType<typeof validateDocument> | null} */
let currentReport = null;
let storyScroll = 0;
let hideStageForStory = false;

const PREFS_KEY = "rigviewer.prefs.v2";
function loadPrefs() {
	const defaults = { shading: "auto", sphereResolution: 48 };
	try {
		return { ...defaults, ...JSON.parse(localStorage.getItem(PREFS_KEY) || "{}") };
	} catch {
		return defaults;
	}
}
const prefs = loadPrefs();
function savePrefs() {
	try {
		localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
	} catch {
		/* private mode */
	}
}

let statusLine = "Ready — drop a Rig document";
let menuOpen = "";
let banner = "";
let bannerLevel = "";

function panelAccess() {
	return {
		getProperty,
		setProperty,
		runAction,
		supportedActions: SUPPORTED_ACTION_IDS,
		getTime: () => handle?.getTime?.() ?? 0,
		onChange: () => handle?.invalidate?.(),
	};
}

let ptrDown = false;
let ptrClicked = false;
let ptrReleased = false;
let ptrX = 0;
let ptrY = 0;

let last = performance.now();
let fps = 60;
let lastStageKey = "";

function hideBoot() {
	if (boot) boot.hidden = true;
}
function showBoot(msg, isError = false) {
	if (!boot) return;
	boot.hidden = false;
	boot.textContent = msg;
	boot.classList.toggle("error", isError);
}

function flashStatus(message) {
	statusLine = message;
}

let noteTimer = 0;
function syncNote() {
	if (!noteEl) return;
	clearTimeout(noteTimer);
	if (!banner) {
		noteEl.hidden = true;
		noteEl.textContent = "";
		noteEl.className = "";
		return;
	}
	noteEl.hidden = false;
	noteEl.textContent = banner;
	noteEl.className = bannerLevel === "hard" ? "err" : bannerLevel === "soft" ? "warn" : "";
	if (bannerLevel === "ok") {
		noteTimer = setTimeout(() => {
			if (bannerLevel === "ok") {
				banner = "";
				bannerLevel = "";
				noteEl.hidden = true;
			}
		}, 2600);
	}
}

function syncTopbar() {
	if (docTitleEl) {
		docTitleEl.textContent = currentTitle || currentParsed?.title || "Untitled";
	}
	if (docModeEl) {
		if (!currentParsed) {
			docModeEl.hidden = true;
		} else {
			docModeEl.hidden = false;
			docModeEl.textContent = documentWantsShaderPreview(currentParsed)
				? "GLSL"
				: currentParsed.stories?.length && !currentParsed.geometryCount
					? "STORY"
					: "SCENE";
		}
	}
	if (hostIssuesBtn && issuesList) {
		const errs = currentReport?.errors?.length || 0;
		const warns = currentReport?.warnings?.length || 0;
		const total = errs + warns;
		if (total > 0) {
			hostIssuesBtn.hidden = false;
			hostIssuesBtn.classList.toggle("is-err", errs > 0);
			hostIssuesBtn.textContent = errs > 0
				? `${errs} error${errs === 1 ? "" : "s"}`
				: `${warns} warning${warns === 1 ? "" : "s"}`;
			issuesList.replaceChildren();
			for (const it of currentReport.issues || []) {
				const row = document.createElement("div");
				row.className = `issue-row is-${it.level || "note"}`;
				row.textContent = it.hint ? `${it.message} — ${it.hint}` : it.message;
				issuesList.append(row);
			}
		} else {
			hostIssuesBtn.hidden = true;
			if (issuesDrawer) issuesDrawer.hidden = true;
		}
	}
}

function syncEmpty() {
	if (!documentFirst) return;
	const empty = !currentParsed;
	if (emptyEl) emptyEl.hidden = !empty;
	document.documentElement.classList.toggle("empty", empty);
	if (empty) {
		dataMode = false;
	}
	syncTopbar();
	syncDataChrome();
}

function setShareBanner(level, message) {
	if (!message || !level || level === "ok") {
		banner = message && level === "ok" ? message : "";
		bannerLevel = level === "ok" ? "ok" : "";
		if (message && level === "ok") flashStatus(message);
		syncNote();
		return;
	}
	banner = message;
	bannerLevel = level;
	flashStatus(message);
	syncNote();
}

const editor = createCodeEditor({
	onInput: (text) => {
		const codes = currentParsed?.codes || [];
		const code = codes.find((c) => c.id === currentParsed.activeCodeId) || codes[0];
		if (!code || code.readOnly) return;
		code.text = text;
		handle?.invalidate?.();
	},
});
if (codeHost) codeHost.appendChild(editor.el);

const docEditor = createCodeEditor({});
docEditor.setLanguage("json");
if (dataHost) dataHost.appendChild(docEditor.el);

function formatDocText(text) {
	try {
		return JSON.stringify(JSON.parse(text), null, "\t");
	} catch {
		return text;
	}
}

function syncDataChrome() {
	document.documentElement.classList.toggle("data", dataMode);
	if (hostDataBtn) {
		hostDataBtn.textContent = dataMode ? "View" : "Data";
		hostDataBtn.classList.toggle("is-active", dataMode);
		hostDataBtn.hidden = !documentFirst || !currentText;
	}
}

async function enterDataMode() {
	if (!currentText) return;
	dataMode = true;
	docEditor.setValue(formatDocText(currentText), { keepSelection: false });
	syncDataChrome();
	docEditor.focus();
}

async function leaveDataMode() {
	const next = docEditor.getValue();
	const ok = await loadText(next, currentLabel || "data");
	if (!ok) {
		setShareBanner("hard", "Fix the JSON, then View again.");
		dataMode = true;
		syncDataChrome();
		return;
	}
	dataMode = false;
	syncDataChrome();
}

async function toggleDataMode() {
	if (dataMode) await leaveDataMode();
	else await enterDataMode();
}

function activeCode() {
	const codes = currentParsed?.codes || [];
	if (!codes.length) return null;
	return codes.find((c) => c.id === currentParsed.activeCodeId) || codes[0];
}

function syncEditor() {
	const code = activeCode();
	if (!code) return;
	editor.setLanguage(code.language || "glsl");
	editor.setReadOnly(!!code.readOnly);
	editor.setValue(code.text ?? "");
}

function resetViewCanvas() {
	if (!view || !view.parentNode) return view;
	const fresh = document.createElement("canvas");
	fresh.id = view.id;
	fresh.width = 128;
	fresh.height = 128;
	fresh.hidden = view.hidden;
	view.replaceWith(fresh);
	view = fresh;
	return view;
}

function remountViewer() {
	if (!currentParsed) return;
	handle?.dispose();
	resetViewCanvas();
	handle = mountViewer(view, currentParsed, prefs);
	lastStageKey = "";
}

function syncCodeTabs() {
	if (!documentFirst || !codePane || !codeTabs) return;
	const codes = currentParsed?.codes || [];
	const hasCodes = codes.length > 0;
	document.documentElement.classList.toggle("has-code", hasCodes);
	codePane.hidden = !hasCodes;
	if (codeHost) codeHost.hidden = !hasCodes;
	codeTabs.replaceChildren();
	if (!hasCodes) return;
	const active = activeCode();
	if (codeLang) codeLang.textContent = (active?.language || "text").toUpperCase();
	for (const c of codes) {
		const btn = document.createElement("button");
		btn.type = "button";
		btn.className = "code-tab" + (c.id === active?.id ? " is-active" : "");
		btn.textContent = c.name || c.id;
		btn.addEventListener("click", () => {
			if (!currentParsed) return;
			currentParsed.activeCodeId = c.id;
			syncEditor();
			syncCodeTabs();
			handle?.invalidate?.();
		});
		codeTabs.append(btn);
	}
	lastStageKey = "";
}

function syncDocUi() {
	docUiHandle?.dispose();
	docUiHandle = null;
	if (!documentFirst || !docUiHost) return;
	if (!currentParsed) {
		docUiHost.hidden = true;
		return;
	}
	const hasCodes = (currentParsed.codes || []).length > 0;
	docUiHandle = mountDocUi(docUiHost, currentParsed, panelAccess(), {
		skipCodePanels: hasCodes,
	});
}

function disposeAll() {
	handle?.dispose();
	handle = null;
	resetViewCanvas();
	docUiHandle?.dispose();
	docUiHandle = null;
	currentParsed = null;
	lastStageKey = "";
	document.documentElement.classList.remove("has-code");
	if (codePane) codePane.hidden = true;
	if (codeHost) codeHost.hidden = true;
	if (docUiHost) docUiHost.hidden = true;
	syncEmpty();
}

function placeRect(el, r) {
	if (!el || !r) return;
	el.style.left = `${r.x}px`;
	el.style.top = `${r.y}px`;
	el.style.width = `${Math.max(1, r.w)}px`;
	el.style.height = `${Math.max(1, r.h)}px`;
}

function needsPlayer(parsed) {
	if (parsed.codes?.some((c) => c.language === "lua" || c.language === "pico8")) return true;
	return (parsed.skipped || []).some(
		(k) =>
			k.startsWith("rig.pixel.") ||
			k.startsWith("rig.music.") ||
			k.startsWith("rig.synth.") ||
			k.startsWith("rig.input.") ||
			k.startsWith("rig.media.code"),
	);
}

function controlsHint(parsed) {
	if (parsed.codes?.some((c) => c.language === "glsl") && !parsed.geometryCount) {
		return "live GLSL — edit buffers";
	}
	if (parsed.cameras?.some((c) => c.active && c.projection === "perspective")) {
		return "drag orbit · scroll zoom";
	}
	if (parsed.cameras?.some((c) => c.active)) {
		return "drag pan · scroll zoom";
	}
	if (parsed.stories?.length) return "wheel scroll · drag title to dock";
	return "";
}

function showParsed(parsed, label, sourceText) {
	disposeAll();
	banner = "";
	bannerLevel = "";
	syncNote();
	storyScroll = 0;
	const storyOnly = !!(parsed.stories?.length && !parsed.geometryCount);
	hideStageForStory = storyOnly;
	if (!storyOnly && (parsed.geometryCount || (parsed.codes || []).some((c) => c.language === "glsl"))) {
		dock.setVisible(WIN.stage, true);
	}
	handle = mountViewer(view, parsed, prefs);
	if (typeof sourceText === "string") {
		currentText = sourceText;
		currentTitle = parsed.title || "";
	}
	currentParsed = parsed;
	currentLabel = label || "";
	document.title = `${parsed.title || "Untitled"} · RigViewer`;
	flashStatus(parsed.title || "Untitled");
	dock.setVisible(WIN.code, (parsed.codes || []).length > 0);
	syncEditor();
	syncCodeTabs();
	syncDocUi();
	syncEmpty();
	if (needsPlayer(parsed)) {
		setShareBanner("soft", "Open this document in RigPlayer to play.");
	}
}

async function loadText(text, label) {
	const report = validateDocument(text);
	currentReport = report;
	const serious = (report?.errors?.length || 0) + (report?.warnings?.length || 0);
	if (!documentFirst) dock.setVisible(WIN.issues, serious > 0);

	if (!report.doc) {
		flashStatus(report.errors[0]?.message || "Invalid document");
		syncTopbar();
		if (documentFirst && issuesDrawer) issuesDrawer.hidden = false;
		return false;
	}

	try {
		const parsed = parseDocumentText(text);
		if (parsed.skipped?.length) {
			for (const key of parsed.skipped) {
				if (report.issues.some((i) => i.key === key)) continue;
				const w = {
					level: "warn",
					code: "skipped",
					message: `Skipped component key "${key}"`,
					key,
				};
				report.warnings.push(w);
				report.issues.push(w);
			}
			currentReport = report;
		}
		showParsed(parsed, label, text);
		if (!report.ok || report.warnings.length) {
			const n = report.errors.length + report.warnings.length;
			flashStatus(`${parsed.title || "Untitled"} · ${n} issue${n === 1 ? "" : "s"}`);
		}
		syncTopbar();
		return true;
	} catch (err) {
		flashStatus(`Load failed: ${err.message || err}`);
		console.error(err);
		disposeAll();
		if (!report.errors.length) {
			const e = { level: "error", code: "parse", message: String(err.message || err) };
			report.errors.push(e);
			report.issues = [...report.errors, ...report.warnings, ...report.notes];
			report.ok = false;
			currentReport = report;
			if (!documentFirst) dock.setVisible(WIN.issues, true);
		}
		syncTopbar();
		if (documentFirst && issuesDrawer) issuesDrawer.hidden = false;
		return false;
	}
}

async function loadFile(file) {
	await loadText(await file.text(), file.name);
}

async function tryFetch(urls) {
	for (const url of urls) {
		try {
			const r = await fetch(url);
			if (!r.ok) continue;
			await loadText(await r.text(), url);
			return true;
		} catch {
			/* try next */
		}
	}
	return false;
}

async function copyShareLink() {
	if (!currentText) {
		setShareBanner("hard", "Nothing loaded to share yet.");
		return;
	}
	const encoded = await encodeDocPayload(currentText);
	const assessment = assessDocSize(encoded);
	if (!assessment.okToLink) {
		const saved = saveLocalSketch(currentText, currentTitle);
		setShareBanner("hard", assessment.message + " · " + saved.message);
		return;
	}
	const url = buildDocUrl(encoded.payload);
	try {
		await navigator.clipboard.writeText(url);
		setShareBanner(
			assessment.level === "soft" ? "soft" : "ok",
			(assessment.level === "ok" ? "Copied ?doc= link. " : "") + assessment.message,
		);
	} catch (err) {
		setShareBanner(
			"soft",
			`Clipboard blocked — copy from the address bar after Replace URL, or: ${err.message || err}`,
		);
		if (assessment.okToLink) history.replaceState(null, "", url);
	}
}

function saveCurrentLocal() {
	if (!currentText) {
		setShareBanner("hard", "Nothing loaded to save.");
		return;
	}
	const saved = saveLocalSketch(currentText, currentTitle);
	setShareBanner(saved.ok ? "ok" : "hard", saved.message);
}

async function restoreLocal() {
	const local = loadLocalSketch();
	if (!local) {
		setShareBanner("hard", "No local sketch saved.");
		return;
	}
	const ok = await loadText(local.text, "localStorage");
	if (ok) {
		setShareBanner(
			"ok",
			`Restored local sketch (${local.bytes || "?"} bytes). Use Copy link for a ?doc= URL if it still fits.`,
		);
	}
}

function runCmd(cmd) {
	const EXAMPLE_PATHS = {
		"ex-3d": "examples/demo-3d.json",
		"ex-solar": "examples/demo-solar.json",
		"ex-glsl": "examples/demo-gleditor.json",
		"ex-2d": "examples/minimal-scene.json",
		"ex-lfo": "examples/lfo-binding.json",
		"ex-tool": "examples/portable-tool.json",
	};
	if (EXAMPLE_PATHS[cmd]) {
		const target = EXAMPLE_PATHS[cmd];
		if (dataMode) {
			dataMode = false;
			syncDataChrome();
		}
		void (async () => {
			const ok = await tryFetch(srcCandidates(target));
			if (ok && location.protocol !== "file:") {
				const u = new URL(location.href);
				u.searchParams.delete("doc");
				u.searchParams.delete("local");
				u.searchParams.set("src", target);
				history.replaceState(null, "", u.pathname + u.search);
			}
		})();
		return;
	}
	switch (cmd) {
		case "open":
			fileInput?.click();
			break;
		case "copy-link":
			void copyShareLink();
			break;
		case "save-local":
			saveCurrentLocal();
			break;
		case "restore-local":
			void restoreLocal();
			break;
		case "single":
			location.href = new URL("rigviewer.html" + location.search, location.href).href;
			break;
		case "fullscreen":
			if (document.fullscreenElement) void document.exitFullscreen();
			else void document.documentElement.requestFullscreen();
			break;
		case "about":
			dock.setVisible("about", true);
			break;
		case "player":
			window.open("https://player.rig.works/", "_blank");
			break;
		case "site":
			window.open("https://rig.works/", "_blank");
			break;
		default:
			if (cmd.startsWith("win:")) dock.toggle(cmd.slice(4));
			break;
	}
}

fileInput?.addEventListener("change", () => {
	const f = fileInput.files?.[0];
	if (f) void loadFile(f);
	fileInput.value = "";
});

document.getElementById("host-open")?.addEventListener("click", () => runCmd("open"));
document.getElementById("host-share")?.addEventListener("click", () => runCmd("copy-link"));
hostDataBtn?.addEventListener("click", () => {
	void toggleDataMode();
});
hostIssuesBtn?.addEventListener("click", () => {
	if (issuesDrawer) issuesDrawer.hidden = !issuesDrawer.hidden;
});
issuesClose?.addEventListener("click", () => {
	if (issuesDrawer) issuesDrawer.hidden = true;
});

function closeExamplesMenu() {
	if (exDropdown) exDropdown.hidden = true;
	exToggle?.setAttribute("aria-expanded", "false");
}
function closeHostMenu() {
	if (hostDropdown) hostDropdown.hidden = true;
	hostToggle?.setAttribute("aria-expanded", "false");
}
exToggle?.addEventListener("click", (e) => {
	e.stopPropagation();
	closeHostMenu();
	if (!exDropdown) return;
	const open = exDropdown.hidden;
	exDropdown.hidden = !open;
	exToggle.setAttribute("aria-expanded", String(open));
});
hostToggle?.addEventListener("click", (e) => {
	e.stopPropagation();
	closeExamplesMenu();
	if (!hostDropdown) return;
	const open = hostDropdown.hidden;
	hostDropdown.hidden = !open;
	hostToggle.setAttribute("aria-expanded", String(open));
});
window.addEventListener("click", (e) => {
	if (exDropdown && !exDropdown.hidden && !document.getElementById("ex-menu")?.contains(e.target)) {
		closeExamplesMenu();
	}
	if (hostDropdown && !hostDropdown.hidden && !document.getElementById("host-menu")?.contains(e.target)) {
		closeHostMenu();
	}
});
const SHARED_EXAMPLES = new Set([
	"examples/demo-3d.json",
	"examples/minimal-scene.json",
	"examples/demo-gleditor.json",
	"examples/portable-tool.json",
	"examples/demo-solar.json",
	"examples/lfo-binding.json",
]);
async function switchHost(target) {
	closeHostMenu();
	if (target === "viewer") return;
	const local = location.hostname === "127.0.0.1" || location.hostname === "localhost";
	if (target === "kit") {
		window.open("https://github.com/rigkid/RigKit", "_blank", "noopener");
		return;
	}
	if (target === "site") {
		const url = local ? `http://${location.hostname}:4173/` : "https://rig.works/";
		window.open(url, "_blank", "noopener");
		return;
	}
	if (target === "player") {
		const base = local ? `http://${location.hostname}:4174/web/` : "https://player.rig.works/";
		const u = new URL(base);
		const cur = new URLSearchParams(location.search);
		const theme = cur.get("theme");
		if (theme) u.searchParams.set("theme", theme);
		const docParam = cur.get("doc");
		const srcParam = cur.get("src");
		if (docParam) {
			u.searchParams.set("doc", docParam);
		} else if (srcParam && (/^https?:\/\//i.test(srcParam) || SHARED_EXAMPLES.has(srcParam))) {
			u.searchParams.set("src", srcParam);
		} else if (currentText) {
			try {
				const enc = await encodeDocPayload(currentText);
				if (assessDocSize(enc).okToLink) u.searchParams.set("doc", enc.payload);
			} catch {
				/* open player cleanly without payload */
			}
		}
		location.href = u.href;
	}
}
document.querySelectorAll("[data-host]").forEach((btn) => {
	btn.addEventListener("click", (e) => {
		e.stopPropagation();
		const target = btn.getAttribute("data-host");
		if (target) void switchHost(target);
	});
});
document.querySelectorAll("[data-cmd]").forEach((btn) => {
	btn.addEventListener("click", (e) => {
		e.stopPropagation();
		closeExamplesMenu();
		const cmd = btn.getAttribute("data-cmd");
		if (cmd) runCmd(cmd);
	});
});
const isFileDrag = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
["dragenter", "dragover"].forEach((ev) => {
	window.addEventListener(ev, (e) => {
		if (!isFileDrag(e)) return;
		e.preventDefault();
	});
});
window.addEventListener("drop", (e) => {
	e.preventDefault();
	const f = e.dataTransfer?.files?.[0];
	if (f) void loadFile(f);
});

const cssPos = (e, canvas) => {
	const r = canvas.getBoundingClientRect();
	return { x: e.clientX - r.left, y: e.clientY - r.top };
};

function cellFromCss(px, py) {
	const m = lastMetrics;
	if (!m) return { c: 0, r: 0 };
	return {
		c: Math.floor((px - m.originX) / m.cellW),
		r: Math.floor((py - m.originY) / m.cellH),
	};
}

function syncDocPointer(px, py) {
	if (!documentFirst || !tuiCanvas) return;
	ptrX = px;
	ptrY = py;
	const cell = cellFromCss(px, py);
	const overUi = !!dock.drag || dock.coversChrome(cell.c, cell.r) || !!tui.activeId;
	tuiCanvas.style.pointerEvents = overUi ? "auto" : "none";
}

if (documentFirst) {
	window.addEventListener(
		"pointermove",
		(e) => {
			if (!tuiCanvas) return;
			const p = cssPos(e, tuiCanvas);
			syncDocPointer(p.x, p.y);
		},
		{ passive: true },
	);
}

if (tuiCanvas) {
	tuiCanvas.addEventListener("pointerdown", (e) => {
		const p = cssPos(e, tuiCanvas);
		ptrX = p.x;
		ptrY = p.y;
		ptrDown = true;
		ptrClicked = true;
		tuiCanvas.setPointerCapture?.(e.pointerId);
		e.preventDefault();
	});
	tuiCanvas.addEventListener("pointermove", (e) => {
		const p = cssPos(e, tuiCanvas);
		ptrX = p.x;
		ptrY = p.y;
		if (documentFirst) syncDocPointer(p.x, p.y);
	});
	tuiCanvas.addEventListener("pointerup", () => {
		ptrDown = false;
		ptrReleased = true;
	});
	tuiCanvas.addEventListener("pointercancel", () => {
		ptrDown = false;
		ptrReleased = true;
	});
	tuiCanvas.addEventListener(
		"wheel",
		(e) => {
			const p = cssPos(e, tuiCanvas);
			const cell = tui.cellAt(p.x, p.y);
			const w = dock.topAt(cell.c, cell.r);
			if (w?.kind !== "book") return;
			e.preventDefault();
			const step =
				e.deltaMode === 1
					? Math.sign(e.deltaY)
					: Math.sign(e.deltaY) * Math.max(1, Math.round(Math.abs(e.deltaY) / 48));
			nudgeStory(step);
		},
		{ passive: false },
	);
}

function nudgeStory(delta) {
	if (!currentParsed?.stories?.length) return;
	const book = dock.get(WIN.book);
	if (!book?.visible) return;
	const page = Math.max(1, book.h - 2);
	const rows = storyRows(currentParsed, Math.max(8, book.w - 2));
	storyScroll = clampStoryScroll(storyScroll + delta, rows, page);
}

window.addEventListener("keydown", (e) => {
	if (documentFirst && dataMode && e.key === "Escape") {
		e.preventDefault();
		void leaveDataMode();
		return;
	}
	if (menuOpen && e.key === "Escape") {
		menuOpen = "";
		e.preventDefault();
		return;
	}
	const tag = (e.target && e.target.tagName) || "";
	if (tag === "TEXTAREA" || tag === "INPUT") return;
	if (!currentParsed?.stories?.length) return;
	if (e.key === "ArrowDown" || e.key === "j") {
		nudgeStory(1);
		e.preventDefault();
	} else if (e.key === "ArrowUp" || e.key === "k") {
		nudgeStory(-1);
		e.preventDefault();
	} else if (e.key === "PageDown" || e.key === " ") {
		nudgeStory(8);
		e.preventDefault();
	} else if (e.key === "PageUp") {
		nudgeStory(-8);
		e.preventDefault();
	} else if (e.key === "Home") {
		storyScroll = 0;
		e.preventDefault();
	}
});

function menusForFrame() {
	const hasLocal = !!loadLocalSketch();
	return [
		{
			id: "file",
			label: "File",
			items: [
				{ id: "open", label: "Open..." },
				{ id: "copy-link", label: "Copy link" },
				{ id: "save-local", label: "Save local" },
				{ id: "restore-local", label: "Restore local", disabled: !hasLocal },
			],
		},
		{
			id: "examples",
			label: "Examples",
			items: [
				{ id: "ex-3d", label: "3D demo" },
				{ id: "ex-solar", label: "Solar system" },
				{ id: "ex-glsl", label: "glEditor" },
				{ id: "ex-2d", label: "2D scene" },
				{ id: "ex-lfo", label: "LFO" },
				{ id: "ex-tool", label: "Portable tool" },
			],
		},
		{
			id: "view",
			label: "View",
			items: viewMenuItems(dock, [
				{ id: "fullscreen", label: document.fullscreenElement ? "Exit full screen" : "Full screen" },
			]),
		},
		{
			id: "help",
			label: "Help",
			items: [
				{ id: "about", label: "About RigViewer" },
				{ id: "player", label: "RigPlayer..." },
				{ id: "site", label: "RigWorks..." },
				{ id: "single", label: "Single-file HTML" },
			],
		},
	];
}

function paintHost(now) {
	const rect = tuiCanvas.getBoundingClientRect();
	const dpr = Math.min(window.devicePixelRatio || 1, 3);
	const m = gridMetrics(rect.width, rect.height);
	lastMetrics = m;
	tui.setPointer(ptrX, ptrY, ptrDown, ptrClicked, ptrReleased);
	tui.beginScreen(m.originX, m.originY, m.cellW, m.cellH, m.cols, m.rows);
	if (!documentFirst) tui.fillDesk();

	const codes = currentParsed?.codes || [];
	const hasCodes = codes.length > 0;
	const issues = currentReport?.issues || [];
	const aboutWas = dock.get("about")?.visible ?? false;
	syncHostWindows(dock, {
		parsed: currentParsed,
		report: currentReport,
		hasCode: hasCodes,
		hasStory: !!(currentParsed?.stories?.length),
		storyOnly: !!(currentParsed?.stories?.length && !currentParsed.geometryCount),
		storyTitle: currentParsed?.stories?.[0]?.name || currentParsed?.title || "Book",
		documentFirst,
		showInfo: !documentFirst,
		showPrefs: !documentFirst,
		stageTitle: documentWantsShaderPreview(currentParsed || {})
			? "Stage - GLSL"
			: currentParsed
				? "Stage - Scene"
				: "Stage",
		stageBadge: currentParsed ? "LIVE" : "",
		supportedActions: SUPPORTED_ACTION_IDS,
	});
	if (!documentFirst) {
		dock.define("about", {
			title: "About",
			dock: "float",
			w: 46,
			h: 16,
			kind: "about",
			visible: aboutWas,
		});
	}
	if (hideStageForStory) {
		dock.setVisible(WIN.stage, false);
		hideStageForStory = false;
	}

	const menus = documentFirst ? [] : menusForFrame();
	let bar = { open: "", anchors: [] };
	if (!documentFirst) {
		bar = tui.menubar(menus, menuOpen, "RigViewer");
		menuOpen = bar.open;
	} else {
		menuOpen = "";
	}

	const work = documentFirst
		? { x: 0, y: 0, w: m.cols, h: m.rows }
		: { x: 0, y: 1, w: m.cols, h: Math.max(6, m.rows - 2) };
	dock.begin(tui, work, { menuOpen });

	/** @type {{x:number,y:number,w:number,h:number}|null} */
	let stageClient = null;
	/** @type {{x:number,y:number,w:number,h:number}|null} */
	let codePx = null;
	const acc = panelAccess();

	for (const w of dock.viewItems()) {
		const client = dock.draw(tui, w.id);
		if (!client) continue;
		if (w.kind === "stage") {
			stageClient = client;
			if (!documentFirst && !currentParsed) {
				tui.cy = client.y + Math.floor(client.h / 2) - 1;
				tui.text("Drop a Rig document, or File → Open", C.dim);
				tui.text("Viewer presents  ·  Player plays", C.dim);
			}
			continue;
		}
		if (w.kind === "code" && hasCodes && !codePx) codePx = tui.rectToPixel(client);
		if (menuOpen) continue;
		if (w.kind === "info") {
			const title = currentParsed?.title || currentTitle || "(no document)";
			tui.text(title, C.text);
			tui.text(controlsHint(currentParsed || {}) || "present only", C.dim);
			if (banner) tui.text(banner.slice(0, client.w), bannerLevel === "hard" ? C.err : C.warn);
			if (currentParsed) {
				const p = currentParsed;
				tui.text(`from ${currentLabel || "—"}`, C.dim);
				tui.text(`entities ${p.entityCount ?? "—"}  draw ${p.geometryCount ?? 0}`, C.dim);
				tui.text(
					`code ${p.codes?.length ?? 0}  panels ${p.panels?.length ?? 0}  story ${p.stories?.length ?? 0}  lfo ${p.lfos?.length ?? 0}`,
					C.dim,
				);
				tui.text(`skipped ${p.skipped?.length ? p.skipped.join(",") : "none"}`, C.dim);
			}
		} else if (w.kind === "prefs") {
			const shades = ["auto", "flat", "smooth"];
			const nextShade = tui.choice("shading", "shde", prefs.shading, shades);
			if (nextShade !== prefs.shading) {
				prefs.shading = nextShade;
				savePrefs();
				remountViewer();
			}
			const res = Math.round(tui.slider("sphereseg", "sphr", prefs.sphereResolution, 8, 64, 0));
			if (res !== prefs.sphereResolution) {
				prefs.sphereResolution = res;
				savePrefs();
				remountViewer();
			}
		} else if (w.kind === "doc-panel" && currentParsed) {
			const panel = (currentParsed.panels || []).find((p) => p.id === w.panelId);
			if (panel) drawDocumentPanel(tui, currentParsed, panel, acc);
		} else if (w.kind === "orphan" && currentParsed) {
			drawOrphanControls(tui, currentParsed, acc);
		} else if (w.kind === "about") {
			tui.text("RigViewer", C.live);
			tui.text("Presents a Rig document. Look, not play.", C.text);
			tui.text("Viewer presents. Player plays.", C.dim);
			tui.text("Document UI travels with the .rig.", C.dim);
			tui.text("rig.works", C.hot);
		} else if (w.kind === "issues") {
			if (!issues.length) tui.text("No issues.", C.dim);
			const max = Math.max(3, client.y + client.h - tui.cy);
			for (const it of issues.slice(0, max)) {
				tui.text(`${it.level || "note"}  ${it.message}`, issueColor(it.level, C));
			}
		} else if (w.kind === "book" && currentParsed?.stories?.length) {
			const rows = storyRows(currentParsed, client.w);
			storyScroll = drawStory(tui, C, rows, storyScroll);
		} else if (w.kind === "code" && hasCodes) {
			if (codes.length > 1) {
				const ids = codes.map((c) => c.id);
				const cur = currentParsed.activeCodeId || ids[0];
				const next = tui.choice("buf", "buf", cur, ids);
				if (next !== cur) {
					currentParsed.activeCodeId = next;
					syncEditor();
					handle?.invalidate?.();
				}
				codePx = tui.rectToPixel({
					x: client.x,
					y: tui.cy,
					w: client.w,
					h: Math.max(1, client.y + client.h - tui.cy),
				});
			} else {
				codePx = tui.rectToPixel(client);
			}
		}
	}

	if (!documentFirst) {
		const dt = now - last;
		const mode = currentParsed
			? documentWantsShaderPreview(currentParsed)
				? "glsl"
				: "scene"
			: "idle";
		tui.statusbar(`LIVE  ${statusLine}`, `${dt.toFixed(0)}ms ${fps.toFixed(0)}fps  ${mode}`);
		const drop = tui.menuDropdown(menus, menuOpen, bar.anchors);
		menuOpen = drop.open;
		if (drop.cmd) runCmd(drop.cmd);
	}

	tui.finishScreen();
	if (tuiCtx) drawTui(tuiCtx, tui, rect.width, rect.height, dpr);

	if (documentFirst) {
		const overUi = !!dock.drag || dock.coversChrome(tui.mx, tui.my) || !!tui.activeId;
		tuiCanvas.style.pointerEvents = overUi ? "auto" : "none";
		tuiCanvas.style.zIndex = "5";
		if (view) view.style.pointerEvents = "auto";
	} else {
		const chrome = menuOpen || !!dock.drag || dock.floatsOverStage() || !!tui.activeId;
		tuiCanvas.style.zIndex = chrome ? "5" : "2";
		if (view) view.style.pointerEvents = chrome ? "none" : "auto";
	}
	tuiCanvas.style.cursor = dock.resizeCursor();

	return { stagePx: stageClient ? tui.rectToPixel(stageClient) : null, codePx };
}

function frameLoop(now) {
	const dt = now - last;
	fps = fps * 0.9 + (1000 / Math.max(dt, 0.01)) * 0.1;

	if (documentFirst) {
		view.hidden = !currentParsed;
		if (currentParsed && view) {
			view.style.left = "";
			view.style.top = "";
			view.style.width = "";
			view.style.height = "";
			const r = view.getBoundingClientRect();
			const w = Math.round(r.width);
			const h = Math.round(r.height);
			const stageKey = `${w}x${h}`;
			if (w > 1 && h > 1 && stageKey !== lastStageKey) {
				lastStageKey = stageKey;
				handle?.resize?.();
			}
		}
	} else if (!embed && tuiCanvas && tuiCtx) {
		const { stagePx, codePx } = paintHost(now);
		if (currentParsed && stagePx) {
			placeRect(view, stagePx);
			view.hidden = false;
			const stageKey = `${Math.round(stagePx.w)}x${Math.round(stagePx.h)}`;
			if (stageKey !== lastStageKey) {
				lastStageKey = stageKey;
				handle?.resize?.();
			}
		} else {
			view.hidden = true;
		}
		if (codePx && dock.get(WIN.code)?.visible && (currentParsed?.codes || []).length) {
			codeHost.hidden = false;
			placeRect(codeHost, codePx);
		} else if (codeHost) {
			codeHost.hidden = true;
		}
	} else if (embed) {
		view.hidden = !currentParsed;
		if (codeHost) codeHost.hidden = true;
		if (currentParsed && view) {
			const w = view.clientWidth || Math.floor(view.getBoundingClientRect().width);
			const h = view.clientHeight || Math.floor(view.getBoundingClientRect().height);
			const stageKey = `${w}x${h}`;
			if (w > 1 && h > 1 && stageKey !== lastStageKey) {
				lastStageKey = stageKey;
				handle?.resize?.();
			}
		}
	}

	last = now;
	ptrClicked = false;
	ptrReleased = false;
	requestAnimationFrame(frameLoop);
}

function srcCandidates(s) {
	if (/^([a-z]+:)?\/\//i.test(s) || s.startsWith("/")) return [s];
	if (location.pathname.includes("/web/")) return ["../" + s, s];
	return [s, "../" + s];
}

async function bootFromUrl() {
	const params = new URLSearchParams(location.search);
	const docParam = params.get("doc");
	const src = params.get("src");
	const wantLocal = params.get("local") === "1" || params.get("local") === "true";
	const defaultDemo = "examples/demo-3d.json";

	if (docParam) {
		flashStatus("Decoding ?doc=…");
		try {
			const text = await decodeDocPayload(docParam);
			const encodedChars = docParam.length;
			const assessment = assessDocSize({
				encodedChars,
				rawBytes: new TextEncoder().encode(text).byteLength,
			});
			const ok = await loadText(text, "?doc=");
			if (ok) {
				setShareBanner(
					assessment.level === "ok" ? "ok" : assessment.level,
					assessment.level === "ok"
						? `Loaded from ?doc= (${encodedChars} chars).`
						: assessment.message,
				);
			}
		} catch (err) {
			flashStatus(`?doc= decode failed: ${err.message || err}`);
			setShareBanner("hard", `Could not decode ?doc=: ${err.message || err}`);
		}
	} else if (src) {
		flashStatus(`Fetching ${src}…`);
		const ok = await tryFetch(srcCandidates(src));
		if (!ok) flashStatus(`Fetch failed: ${src}`);
		else setShareBanner("ok", "Loaded via ?src= (good for larger documents).");
	} else if (wantLocal) {
		await restoreLocal();
	} else {
		flashStatus("Loading 3D demo…");
		const ok = await tryFetch(srcCandidates(defaultDemo));
		if (!ok) {
			flashStatus("Drop a Rig document, or Open");
			syncEmpty();
		}
	}
	hideBoot();
	syncEmpty();
}

requestAnimationFrame(frameLoop);
bootFromUrl().catch((err) => {
	console.error(err);
	showBoot(String(err?.stack || err), true);
});
