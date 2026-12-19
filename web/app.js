"use strict";

/* Philips Hue for Claude: local control panel. No framework, no build step. */

const CSRF = document.querySelector('meta[name="csrf-token"]')?.content || "";
const main = document.getElementById("main");
const syncEl = document.getElementById("sync");
const bridgeNameEl = document.getElementById("bridge-name");
const connEl = document.getElementById("conn");
const toastEl = document.getElementById("toast");
const ambientEl = document.querySelector(".ambient");

const VIEW_BY_HASH = {
  home: "home", automations: "automations", bridge: "bridge", settings: "settings",
  // older addresses, still accepted
  zuhause: "home", automationen: "automations", zugang: "settings", access: "settings",
};
const HASH_BY_VIEW = { home: "home", automations: "automations", bridge: "bridge", settings: "settings" };
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const POLL_MS = 12000;

/* --- language ------------------------------------------------------------------------ */

const LOCALES = window.HUE_LOCALES || {};
const LANGS = ["en", "de", "es", "fr", "pt", "it", "zh", "ja", "ru", "ar"].filter((l) => LOCALES[l]);
const LOCALE_TAG = { en: "en-GB", de: "de-DE", es: "es-ES", fr: "fr-FR", pt: "pt-BR", it: "it-IT", zh: "zh-CN", ja: "ja-JP", ru: "ru-RU", ar: "ar" };
const RTL = new Set(["ar"]);
const LANG_KEY = "hue-mcp.lang";

let lang = "en";
let fmt = {};

function storedLang() {
  try { return localStorage.getItem(LANG_KEY); } catch { return null; }
}

function setLang(code, persist = false) {
  lang = LOCALES[code] ? code : "en";
  if (persist) { try { localStorage.setItem(LANG_KEY, lang); } catch { /* private mode */ } }
  const tag = LOCALE_TAG[lang] || lang;
  fmt = {
    tag,
    time: new Intl.DateTimeFormat(tag, { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
    date: new Intl.DateTimeFormat(tag, { dateStyle: "medium", timeStyle: "short" }),
    plural: new Intl.PluralRules(tag),
    minutes: new Intl.NumberFormat(tag, { maximumFractionDigits: 1 }),
    dayShort: DAYS.map((_, i) => new Intl.DateTimeFormat(tag, { weekday: "short", timeZone: "UTC" }).format(new Date(Date.UTC(2024, 0, 1 + i)))),
  };
  document.documentElement.lang = tag;
  document.documentElement.dir = RTL.has(lang) ? "rtl" : "ltr";
  for (const el of document.querySelectorAll("[data-i18n]")) el.textContent = t(el.dataset.i18n);
  for (const el of document.querySelectorAll("[data-i18n-aria]")) el.setAttribute("aria-label", t(el.dataset.i18nAria));
}

function lookup(key) {
  const own = LOCALES[lang]?.[key];
  return own !== undefined ? own : LOCALES.en?.[key];
}

const fill = (text, params) => String(text).replace(/\{(\w+)\}/g, (m, k) => (params && k in params ? String(params[k]) : m));

function t(key, params) {
  const v = lookup(key);
  if (v === undefined) return key;
  if (typeof v === "object") return fill(v.other ?? Object.values(v)[0], params);
  return fill(v, params);
}

/* Plural: picks the form for n, then fills {n} and the other placeholders. */
function tn(key, n, params = {}) {
  const v = lookup(key);
  if (v === undefined) return key;
  if (typeof v !== "object") return fill(v, { n, ...params });
  const form = v[fmt.plural.select(n)] ?? v.other;
  return fill(form, { n, ...params });
}

/* Server errors carry a code the page translates; the English message is the fallback. */
function errorText(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  if (err.code && lookup("error." + err.code) !== undefined) return t("error." + err.code, err.params || {});
  return err.error || t("unavailable.unknown");
}

setLang(storedLang() || "en");

/* --- theme: carmine, amber or slate; light, dark or as the system -------------------- */

const THEMES = ["carmine", "amber", "slate"];
const MODES = ["system", "light", "dark"];
const THEME_KEY = "hue-mcp.theme";
const MODE_KEY = "hue-mcp.mode";
const systemLight = window.matchMedia("(prefers-color-scheme: light)");
let OFF_SWATCH = "#321f1f";

function store(key, value) { try { localStorage.setItem(key, value); } catch { /* private mode */ } }
function readFlag(key) { try { return localStorage.getItem(key) === "1"; } catch { return false; } }
const AI_NOTE_KEY = "hue-mcp.hide-ai-note";

/* Cards and swatches mix light colours into the page ground, so they follow the theme. */
function readPalette() {
  const css = getComputedStyle(document.documentElement);
  const v = (name) => css.getPropertyValue(name).trim();
  const toRgb = (h) => (/^#[0-9a-f]{6}$/i.test(h) ? hexToRgb(h) : null);
  GROUND = toRgb(v("--ground")) || GROUND;
  OFF_CARD = { "--card": v("--surface"), "--card-2": v("--surface"), "--card-glow": "transparent" };
  OFF_SWATCH = v("--surface-3") || OFF_SWATCH;
}

function applyTheme(theme, pref, persist = false) {
  const root = document.documentElement;
  theme = THEMES.includes(theme) ? theme : "carmine";
  pref = MODES.includes(pref) ? pref : "system";
  root.dataset.theme = theme;
  root.dataset.modePref = pref;
  root.dataset.mode = pref === "system" ? (systemLight.matches ? "light" : "dark") : pref;
  if (persist) { store(THEME_KEY, theme); store(MODE_KEY, pref); }
  readPalette();
}

systemLight.addEventListener("change", () => {
  if (document.documentElement.dataset.modePref === "system") {
    applyTheme(document.documentElement.dataset.theme, "system");
    if (S.data) render();
  }
});

/* --- state ------------------------------------------------------------------------------ */

const S = {
  view: "home",
  data: null,
  model: null,
  error: null,
  syncedAt: null,
  room: null,
  confirm: null,
  formOpen: false,
  pending: 0,
  lastLocal: 0,
  dragging: false,
  renderPending: false,
  refreshing: false,
  refreshTimer: null,
  busy: new Set(),
  form: defaultForm(),
  formError: null,
  editId: null,
  access: { client_id: null, client_secret: "", error: null },
  firstLoad: true,
  enter: new Set(),
  entering: true,
};
S.keyboard = false; // last input was the keyboard
addEventListener("keydown", (e) => { if (!e.metaKey && !e.ctrlKey) S.keyboard = true; }, true);
addEventListener("pointerdown", () => { S.keyboard = false; }, true);

function defaultForm() {
  return {
    name: "", target: "all", start: "18:00", useEnd: true, end: "23:00", days: [...DAYS],
    mode: "on", brightness: 100, kelvin: 2700, scene: "", randomize: 0,
  };
}

function formFromSchedule(e) {
  return {
    name: e.name || "", target: e.target || "all", start: e.start_time, useEnd: !!e.end_time, end: e.end_time || "23:00",
    days: DAYS.filter((d) => (e.days || []).includes(d)), mode: e.action === "scene" ? "scene" : "on",
    brightness: clamp(Math.round(e.brightness ?? 100), 1, 100), kelvin: clamp(Math.round((e.kelvin ?? 2700) / 50) * 50, 2000, 6500),
    scene: e.scene || "", randomize: e.randomize_minutes || 0,
  };
}

/* --- helpers ---------------------------------------------------------------------- */

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v) => Math.round(Number(v) || 0);
const toKelvin = (mirek) => Math.round(1e6 / mirek / 50) * 50;
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": CSRF },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data ? errorText(data) : t("error.http", { status: res.status }));
    err.status = res.status;
    throw err;
  }
  return data;
}

/* --- colour: what the lights actually look like ------------------------------------ */

let GROUND = [17, 11, 11];
const LIGHT_INK = [247, 236, 233];
const DARK_INK = [26, 19, 10];

function xyToRgb(x, y) {
  if (!y) return [255, 255, 255];
  const Y = 1, X = (Y / y) * x, Z = (Y / y) * (1 - x - y);
  let rgb = [
    X * 3.2406 - Y * 1.5372 - Z * 0.4986,
    -X * 0.9689 + Y * 1.8758 + Z * 0.0415,
    X * 0.0557 - Y * 0.204 + Z * 1.057,
  ].map((v) => Math.max(0, v));
  const max = Math.max(...rgb) || 1;
  rgb = rgb.map((v) => {
    v /= max;
    v = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    return clamp(Math.round(v * 255), 0, 255);
  });
  return rgb;
}

function mirekToRgb(mirek) {
  const k = 1e6 / mirek / 100;
  let r, g, b;
  if (k <= 66) {
    r = 255;
    g = 99.4708025861 * Math.log(k) - 161.1195681661;
    b = k <= 19 ? 0 : 138.5177312231 * Math.log(k - 10) - 305.0447927307;
  } else {
    r = 329.698727446 * Math.pow(k - 60, -0.1332047592);
    g = 288.1221695283 * Math.pow(k - 60, -0.0755148492);
    b = 255;
  }
  return [r, g, b].map((v) => clamp(Math.round(v), 0, 255));
}

function rgbToXy([r, g, b]) {
  const lin = (v) => { v /= 255; return v > 0.04045 ? Math.pow((v + 0.055) / 1.055, 2.4) : v / 12.92; };
  const R = lin(r), G = lin(g), B = lin(b);
  const X = R * 0.4124 + G * 0.3576 + B * 0.1805;
  const Y = R * 0.2126 + G * 0.7152 + B * 0.0722;
  const Z = R * 0.0193 + G * 0.1192 + B * 0.9505;
  const sum = X + Y + Z;
  if (!sum) return { x: 0.3227, y: 0.329 };
  return { x: +(X / sum).toFixed(4), y: +(Y / sum).toFixed(4) };
}

const lightRgb = (l) => (l.mirek ? mirekToRgb(l.mirek) : l.xy && l.has_color ? xyToRgb(l.xy.x, l.xy.y) : mirekToRgb(370));

/* Large surfaces take the light's hue, not its full saturation: a red lamp gives a muted
   terracotta card, not signal red on black. Swatches keep the true colour. */
function soften(c, maxSat = 0.6, maxLight = 0.42) {
  const [r, g, b] = c.map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  if (!d) return c;
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  const deg = h * 60;
  if (deg >= 22 && deg <= 52) return c; // amber and warm white: the look of the app, keep it
  const S = Math.min(s, maxSat), L = Math.min(l, maxLight);
  const C = (1 - Math.abs(2 * L - 1)) * S, X = C * (1 - Math.abs((h % 2) - 1)), m = L - C / 2;
  const [r1, g1, b1] = [[C, X, 0], [X, C, 0], [0, C, X], [0, X, C], [X, 0, C], [C, 0, X]][Math.floor(h) % 6];
  return [r1, g1, b1].map((v) => Math.round((v + m) * 255));
}
const surfaceRgb = (l) => (l.mirek ? lightRgb(l) : soften(lightRgb(l)));
const specRgb = (c) => (c.xy ? xyToRgb(c.xy.x, c.xy.y) : mirekToRgb(c.mirek || 370));
const mix = (a, b, f) => a.map((v, i) => Math.round(v + (b[i] - v) * f));
const rgb = (c, a) => (a === undefined ? `rgb(${c.join(" ")})` : `rgb(${c.join(" ")} / ${a})`);
const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

function luminance(c) {
  const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a, b) {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

/* The card is painted in the room's light, dimmer when the room is dimmer. */
function cardColors(g) {
  const on = memberLights(g).filter((l) => l.on && l.reachable);
  if (!g.on || !on.length) return null;
  const cols = on.map(surfaceRgb);
  const f = 0.42 + 0.5 * (clamp(g.brightness, 1, 100) / 100);
  const c1 = mix(GROUND, cols[0], f);
  const c2 = cols.length > 1 ? mix(GROUND, cols[cols.length - 1], f) : mix(GROUND, cols[0], f * 0.74);
  const darkScore = Math.min(contrast(DARK_INK, c1), contrast(DARK_INK, c2));
  const lightScore = Math.min(contrast(LIGHT_INK, c1), contrast(LIGHT_INK, c2));
  const ink = darkScore >= lightScore ? DARK_INK : LIGHT_INK;
  return { c1, c2, ink, ink2: rgb(ink, 0.74), glow: rgb(cols[0], 0.55) };
}

/* --- model access & local (optimistic) updates ------------------------------------- */

const lightById = (id) => S.model?.lights.find((l) => l.id === id);
const groupById = (id) => S.model?.groups.find((g) => g.id === id);
const sceneById = (id) => S.model?.scenes.find((s) => s.id === id);
const memberLights = (g) => (g.lights || []).map(lightById).filter(Boolean);

/* A room counts as on only if a light that can be reached is on. */
function normalize(m) {
  const byId = new Map(m.lights.map((l) => [l.id, l]));
  for (const g of m.groups) {
    const lit = g.lights.map((id) => byId.get(id)).filter((l) => l && l.on && l.reachable);
    if (!lit.length) g.on = false;
  }
  if (!m.lights.some((l) => l.on && l.reachable)) m.home.on = false;
  return m;
}

function recomputeGroups() {
  const m = S.model;
  const summarize = (lights) => {
    const on = lights.filter((l) => l.on && l.reachable);
    return { on: on.length > 0, brightness: on.length ? on.reduce((s, l) => s + l.brightness, 0) / on.length : 0 };
  };
  for (const g of m.groups) Object.assign(g, summarize(memberLights(g)));
  Object.assign(m.home, summarize(m.lights));
}

function applyLightLocal(id, body) {
  const l = lightById(id);
  if (!l) return;
  if ("on" in body) l.on = body.on;
  if ("brightness" in body) { l.brightness = body.brightness; l.on = true; }
  if ("mirek" in body) { l.mirek = body.mirek; l.on = true; }
  if ("xy" in body) { l.xy = body.xy; l.mirek = null; l.on = true; }
  deactivateScenes([id]);
  recomputeGroups();
}

function applyGroupLocal(groupedLight, body) {
  const m = S.model;
  const lights = m.home.grouped_light === groupedLight
    ? m.lights
    : memberLights(m.groups.find((g) => g.grouped_light === groupedLight) || { lights: [] });
  for (const l of lights) {
    if ("on" in body) l.on = body.on;
    if ("brightness" in body) { l.brightness = body.brightness; l.on = true; }
  }
  deactivateScenes(lights.map((l) => l.id));
  recomputeGroups();
}

function deactivateScenes(lightIds) {
  for (const g of S.model.groups) {
    if (g.lights.some((id) => lightIds.includes(id))) {
      for (const sid of g.scenes) { const s = sceneById(sid); if (s) s.active = false; }
    }
  }
}

/* --- network: optimistic sends, polling ------------------------------------------ */

const throttles = new Map();
function throttled(key, fn, wait = 450) {
  let th = throttles.get(key);
  if (!th) { th = { last: 0, timer: null, fn: null }; throttles.set(key, th); }
  th.fn = fn;
  const remaining = wait - (Date.now() - th.last);
  if (remaining <= 0 && !th.timer) { th.last = Date.now(); fn(); }
  else if (!th.timer) th.timer = setTimeout(() => { th.last = Date.now(); th.timer = null; th.fn(); }, Math.max(remaining, 0));
}
function flush(key) {
  const th = throttles.get(key);
  if (th?.timer) { clearTimeout(th.timer); th.timer = null; th.last = Date.now(); th.fn(); }
}

async function send(method, path, body, key) {
  S.pending++;
  S.lastLocal = Date.now();
  if (key) S.busy.add(key);
  updateSync();
  try {
    return await api(method, path, body);
  } catch (err) {
    toast(err.message, true);
    scheduleRefresh(200);
    throw err;
  } finally {
    S.pending--;
    S.lastLocal = Date.now();
    if (key) S.busy.delete(key);
    updateSync();
    scheduleRefresh(1600);
  }
}
const quietly = (p) => p.catch(() => {});

function scheduleRefresh(ms) {
  clearTimeout(S.refreshTimer);
  S.refreshTimer = setTimeout(refresh, ms);
}

async function refresh() {
  if (S.refreshing) return;
  S.refreshing = true;
  const started = Date.now();
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    const d = await res.json();
    S.data = d;
    if (d.model) {
      if (S.pending === 0 && S.lastLocal <= started) S.model = normalize(d.model);
      else scheduleRefresh(1500);
      S.error = null;
      S.syncedAt = new Date();
    } else {
      S.error = d.error;
      if (!d.ready) S.model = null;
    }
    if (S.firstLoad) {
      S.firstLoad = false;
      if (!d.ready && !location.hash) { location.replace("#settings"); S.view = "settings"; }
    }
  } catch {
    S.error = { code: "local" };
  } finally {
    S.refreshing = false;
  }
  requestRender();
}

setInterval(() => {
  if (document.visibilityState === "visible" && !S.pending && !S.dragging) refresh();
}, POLL_MS);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refresh(); });

/* --- rendering --------------------------------------------------------------------- */

function isEditing() {
  const a = document.activeElement;
  return !!a && main.contains(a) &&
    a.matches('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]):not([type="color"]), select, textarea');
}

function requestRender() {
  if (S.dragging || isEditing()) { S.renderPending = true; updateSync(); return; }
  render();
}

function render() {
  S.renderPending = false;
  const active = document.activeElement;
  const key = active && main.contains(active) ? active.dataset.key : null;
  const selection = key && typeof active.selectionStart === "number" ? [active.selectionStart, active.selectionEnd] : null;
  const html = renderView();
  // Polling re-renders every few seconds; leave the DOM alone when nothing changed, so hover
  // states, glass layers and running transitions are not reset (that showed as flicker).
  if (html === render.last && !S.entering && !S.enter.size) { paint(); updateNav(); updateSync(); return; }
  render.last = html;
  main.innerHTML = html;
  paint();
  if (S.entering && S.data) {
    S.entering = false;
    main.classList.remove("is-entering");
    void main.offsetWidth;
    main.classList.add("is-entering");
    clearTimeout(render.enterTimer);
    render.enterTimer = setTimeout(() => main.classList.remove("is-entering"), 900);
  }
  for (const sel of S.enter) main.querySelector(sel)?.classList.add(sel.startsWith(".scene") ? "just-active" : "enter");
  S.enter.clear();
  if (key) {
    const el = main.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (el) {
      // restoring focus after a re-render must not show a focus ring after a mouse click
      el.focus({ preventScroll: true, focusVisible: S.keyboard });
      if (selection) try { el.setSelectionRange(...selection); } catch { /* not a text field */ }
    }
  }
  updateNav();
  updateSync();
}

function renderView() {
  if (!S.data) return main.innerHTML;
  if (S.view === "settings") return viewSettings();
  if (!S.data.ready) return viewNotConnected();
  if (!S.model) return viewUnavailable();
  const banner = S.error ? `<div class="notice is-error banner" role="alert">${icon("alert")}<div><p>${esc(errorText(S.error))}</p><p>${esc(t("banner.stale", { time: S.syncedAt ? fmt.time.format(S.syncedAt) : t("common.earlier") }))}</p></div><button type="button" class="btn btn-sm" data-act="retry">${esc(t("common.retry"))}</button></div>` : "";
  const views = { home: viewHome, automations: viewAutomations, bridge: viewBridge };
  return banner + (views[S.view] || viewHome)(S.model);
}

function switchHtml({ act, id, checked, label, key, disabled = false }) {
  return `<span class="switch"><input type="checkbox" role="switch" data-act="${act}" data-id="${esc(id)}" data-key="${esc(key)}" ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} aria-label="${esc(label)}"><span class="switch-ui" aria-hidden="true"></span></span>`;
}

function emptyState(title, text, action = "") {
  return `<div class="empty"><h2>${esc(title)}</h2><p>${esc(text)}</p>${action}</div>`;
}

function viewNotConnected() {
  return `<header class="page-head"><div><h1>${esc(t("nav." + S.view))}</h1></div></header>
    ${emptyState(t("notConnected.title"), t("notConnected.text"),
      `<a class="btn btn-primary" href="#settings">${icon("key")}${esc(t("notConnected.action"))}</a>`)}`;
}

function viewUnavailable() {
  return `<header class="page-head"><div><h1>${esc(t("unavailable.heading"))}</h1></div></header>
    ${emptyState(t("unavailable.title"), S.error ? errorText(S.error) : t("unavailable.unknown"),
      `<button type="button" class="btn" data-act="retry">${esc(t("common.retry"))}</button>`)}`;
}

/* Home ------------------------------------------------------------------------------ */

function roomMeta(g) {
  const lights = memberLights(g);
  const reachable = lights.filter((l) => l.reachable);
  const on = reachable.filter((l) => l.on);
  const offline = lights.length - reachable.length;
  const pct = round(g.brightness);
  let text;
  if (!lights.length) text = t("room.noLights");
  else if (!on.length) text = lights.length === 1 ? t("room.off") : t("room.offCount", { lights: tn("count.lights", lights.length) });
  else if (lights.length === 1) text = t("room.on", { pct });
  else if (on.length === reachable.length) text = t("room.allOn", { pct });
  else text = t("room.someOn", { on: on.length, total: reachable.length, pct });
  return offline ? `${text} · ${tn("room.offline", offline)}` : text;
}

function roomCard(g) {
  const selected = S.room === g.id;
  const lights = memberLights(g);
  const dimmable = g.grouped_light && lights.some((l) => l.dimmable && l.reachable);
  const value = g.on ? clamp(round(g.brightness), 1, 100) : 1;
  return `<article class="room ${g.on ? "is-on" : "is-off"} ${selected ? "is-selected" : ""}" data-paint="group:${g.id}">
    <div class="room-top">
      <button type="button" class="room-open" data-act="select-room" data-id="${g.id}" data-key="open-${g.id}" aria-pressed="${selected}" aria-controls="detail">
        <span class="room-name">${esc(g.name)}</span>
        <span class="room-meta">${esc(roomMeta(g))}</span>
      </button>
      ${g.grouped_light && lights.length ? switchHtml({ act: "group-toggle", id: g.grouped_light, checked: g.on, label: t("room.toggle", { name: g.name }), key: `gt-${g.id}` }) : ""}
    </div>
    ${dimmable ? `<div class="level-row"><input type="range" class="level" min="1" max="100" step="1" value="${value}" data-act="group-bri" data-id="${g.grouped_light}" data-key="gb-${g.id}" aria-label="${esc(t("room.brightness", { name: g.name }))}" aria-valuetext="${g.on ? `${value} %` : esc(t("room.offValue"))}">
      ${numField({ act: "group-num", id: g.grouped_light, value: g.on ? value : 0, label: t("room.brightness", { name: g.name }), key: `gn-${g.id}` })}</div>` : ""}
  </article>`;
}

/* What a scene does, in one line: how many lights it sets and how bright. */
function sceneSummary(s) {
  const acts = s.actions || [];
  if (!acts.length) return s.schedule_scene ? t("scene.forSchedule") : "";
  const on = acts.filter((a) => a.on);
  if (!on.length) return t("scene.allOff");
  const bri = on.filter((a) => typeof a.brightness === "number");
  const parts = [tn("count.lights", acts.length)];
  if (bri.length) parts.push(`${round(bri.reduce((x, a) => x + a.brightness, 0) / bri.length)} %`);
  return parts.join(" · ");
}

function sceneButton(s) {
  const summary = sceneSummary(s);
  const note = s.active ? `${icon("check")}${esc(t("scene.active"))}` : esc(summary);
  return `<button type="button" class="scene ${s.active ? "is-active" : ""}" data-act="recall-scene" data-id="${s.id}" data-key="sc-${s.id}" data-paint="scene:${s.id}" aria-pressed="${s.active}" aria-label="${esc(t("scene.aria", { name: s.name, summary }))}" ${S.busy.has("sc-" + s.id) ? 'aria-busy="true"' : ""}>
    <span class="scene-swatch" aria-hidden="true"></span>
    <span class="scene-text" aria-hidden="true"><span class="scene-name">${esc(s.name)}</span>${note ? `<span class="scene-note">${note}</span>` : ""}</span>
  </button>`;
}

function lightStatus(l) {
  if (!l.reachable) return t("light.unreachable");
  if (!l.on) return t("light.off");
  const parts = [l.dimmable ? `${round(l.brightness)} %` : t("light.on")];
  if (l.mirek) parts.push(`${toKelvin(l.mirek)} K`);
  else if (l.has_color && l.xy) parts.push(t("light.color"));
  return parts.join(" · ");
}

function control(label, input, output = "") {
  return `<div class="ctl"><span>${esc(label)}</span>${input}${output.startsWith("<") ? output : `<output>${output}</output>`}</div>`;
}

/* Exact value next to a slider. 0 switches off where the slider itself stops at 1. */
function numField({ act, id, value, min = 0, label, key }) {
  return `<span class="num-field"><input class="num-input" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="3" autocomplete="off" spellcheck="false" min="${min}" max="100" role="spinbutton" aria-valuemin="${min}" aria-valuemax="100" aria-valuenow="${value}" value="${value}" data-act="${act}" data-id="${esc(id)}" data-key="${esc(key)}" aria-label="${esc(label)}">%</span>`;
}

function lightRow(l) {
  const kelvin = l.mirek ? toKelvin(l.mirek) : null;
  let controls = "";
  if (l.reachable) {
    if (l.dimmable) {
      controls += control(t("light.brightness"),
        `<input type="range" min="1" max="100" step="1" value="${clamp(round(l.brightness), 1, 100)}" data-act="light-bri" data-id="${l.id}" data-key="lb-${l.id}" aria-label="${esc(t("light.brightnessAria", { name: l.name }))}">`,
        numField({ act: "light-num", id: l.id, value: l.on ? clamp(round(l.brightness), 1, 100) : 0, label: t("light.brightnessAria", { name: l.name }), key: `ln-${l.id}` }));
    }
    if (l.ct) {
      const lo = toKelvin(l.ct.max), hi = toKelvin(l.ct.min);
      controls += control(t("light.white"),
        `<input type="range" class="ct" min="${lo}" max="${hi}" step="50" value="${kelvin ?? 2700}" data-act="light-ct" data-id="${l.id}" data-key="lc-${l.id}" aria-label="${esc(t("light.whiteAria", { name: l.name }))}">`,
        kelvin ? `${kelvin} K` : "–");
    }
    if (l.has_color) {
      controls += control(t("light.color"),
        `<input type="color" value="${hex(lightRgb(l))}" data-act="light-color" data-id="${l.id}" data-key="lx-${l.id}" aria-label="${esc(t("light.colorAria", { name: l.name }))}">`);
    }
  }
  return `<li class="light ${l.on ? "is-on" : "is-off"} ${l.reachable ? "" : "is-offline"}" data-paint="light:${l.id}">
    <div class="light-top">
      <span class="light-swatch" aria-hidden="true"></span>
      <div class="light-name">
        <strong>${esc(l.name)}</strong>
        ${l.reachable ? `<span class="meta" data-status>${esc(lightStatus(l))}</span>` : `<span class="badge">${icon("alert")}${esc(t("light.unreachableHint"))}</span>`}
      </div>
      ${switchHtml({ act: "light-toggle", id: l.id, checked: l.on && l.reachable, label: t("light.toggle", { name: l.name }), key: `lt-${l.id}`, disabled: !l.reachable })}
    </div>
    ${controls ? `<div class="light-controls">${controls}</div>` : ""}
  </li>`;
}

function roomDetail(g) {
  if (!g) return "";
  const lights = memberLights(g);
  const scenes = g.scenes.map(sceneById).filter(Boolean);
  return `<div class="detail-head"><div>
      <h2 id="detail-title">${esc(g.name)}</h2>
      <p class="meta">${esc(t(g.type === "zone" ? "room.zone" : "room.room"))} · ${esc(tn("count.lights", lights.length))}</p>
    </div></div>
    <h3 class="section-title">${esc(t("detail.scenes"))}</h3>
    ${scenes.length ? `<p class="meta scene-hint">${esc(t("scene.hint"))}</p><div class="scenes">${scenes.map(sceneButton).join("")}</div>`
      : `<p class="meta">${esc(t(g.type === "zone" ? "detail.noScenesZone" : "detail.noScenesRoom"))}</p>`}
    <h3 class="section-title section-gap">${esc(t("detail.lights"))}</h3>
    ${lights.length ? `<ul class="lights">${lights.map(lightRow).join("")}</ul>` : `<p class="meta">${esc(t("detail.noLights"))}</p>`}`;
}

function viewHome(m) {
  const reachable = m.lights.filter((l) => l.reachable);
  const on = reachable.filter((l) => l.on).length;
  const rooms = m.groups.filter((g) => g.type === "room");
  const zones = m.groups.filter((g) => g.type === "zone");
  if (!m.groups.some((g) => g.id === S.room)) {
    const lit = rooms.find((g) => g.on);
    S.room = (lit || rooms[0] || zones[0] || {}).id || null;
  }
  const homeScenes = m.home.scenes.map(sceneById).filter(Boolean);
  const sub = !m.lights.length ? t("home.noLights")
    : on ? tn("home.onOf", reachable.length, { on }) : t("home.allOff");
  const toggle = m.home.grouped_light && m.lights.length
    ? `<button type="button" class="btn" data-act="home-toggle" data-key="home-toggle">${esc(t(on ? "home.turnAllOff" : "home.turnAllOn"))}</button>` : "";

  if (!m.groups.length) {
    return `<header class="page-head"><div><h1>${esc(t("home.title"))}</h1><p class="sub">${esc(sub)}</p></div>${toggle}</header>
      ${emptyState(t("home.noRooms"), t("home.noRoomsText"))}`;
  }
  return `<header class="page-head"><div><h1>${esc(t("home.title"))}</h1><p class="sub num">${esc(sub)}</p></div>${toggle}</header>
    <div class="home-grid">
      <div>
        <h2 class="section-title">${esc(t("home.rooms"))}</h2>
        <div class="rooms">${rooms.map(roomCard).join("") || `<p class="meta">${esc(t("home.noRoomsShort"))}</p>`}</div>
        ${zones.length ? `<h2 class="section-title">${esc(t("home.zones"))}</h2><div class="rooms">${zones.map(roomCard).join("")}</div>` : ""}
      </div>
      <section class="detail" id="detail" aria-labelledby="detail-title">${roomDetail(groupById(S.room))}</section>
    </div>
    ${homeScenes.length ? `<section class="section-gap" aria-labelledby="home-scenes"><h2 class="section-title" id="home-scenes">${esc(t("home.homeScenes"))}</h2><p class="meta scene-hint">${esc(t("scene.hintAll"))}</p><div class="scenes">${homeScenes.map(sceneButton).join("")}</div></section>` : ""}`;
}

/* Automations ----------------------------------------------------------------------- */

function fmtTime(tp) {
  if (!tp) return "";
  if (/^\d\d:\d\d$/.test(tp)) return tp;
  const m = /^(sunrise|sunset)([+-]\d+)min$/.exec(tp);
  if (m) return `${t("time." + m[1])} ${m[2].startsWith("-") ? "−" : "+"}${t("time.minutes", { n: Math.abs(Number(m[2])) })}`;
  return /^(sunrise|sunset)$/.test(tp) ? t("time." + tp) : tp;
}

function fmtDays(days) {
  if (!Array.isArray(days) || !days.length) return t("days.once");
  const set = new Set(days);
  if (set.size === 7) return t("days.daily");
  if (set.size === 5 && DAYS.slice(0, 5).every((d) => set.has(d))) return t("days.weekdays");
  if (set.size === 2 && set.has("saturday") && set.has("sunday")) return t("days.weekend");
  return DAYS.filter((d) => set.has(d)).map((d) => fmt.dayShort[DAYS.indexOf(d)]).join(", ");
}

function fmtWhat(w) {
  if (w.startsWith("scene ")) return t("what.scene", { name: w.slice(6) });
  return w.replace(/: on\b/, ": " + t("what.on")).replace(/: off\b/, ": " + t("what.off"));
}

function automationItem(a) {
  const where = (a.where || []).map((w) => (w === "All lights" ? t("auto.allLights") : w));
  const parts = a.start ? [fmtDays(a.days), ...where, ...(a.what || []).map(fmtWhat)] : [];
  if (a.randomize_minutes) parts.push(t("auto.randomized", { half: fmt.minutes.format(a.randomize_minutes / 2) }));
  const tag = a.schedule ? t("auto.tagSchedule") : /ai/i.test(a.type || "") ? t("auto.tagAi") : (a.type || t("auto.tagOther"));
  const time = a.start
    ? `<div class="auto-time">${esc(fmtTime(a.start))}${a.end ? `<span>${esc(t("auto.until", { time: fmtTime(a.end) }))}</span>` : ""}</div>`
    : `<div class="auto-time is-unknown">${esc(t("auto.timeUnknown"))}</div>`;
  const name = a.name || t("auto.unnamed");
  const editing = S.editId === a.id;
  const confirm = S.confirm === a.id ? `<div class="confirm" role="group" aria-label="${esc(t("auto.deleteGroup"))}">
      <p>${esc(t("auto.deleteConfirm", { name }))}</p>
      <button type="button" class="btn btn-danger btn-sm" data-act="auto-delete-yes" data-id="${a.id}" data-key="del-yes-${a.id}">${esc(t("common.delete"))}</button>
      <button type="button" class="btn btn-quiet btn-sm" data-act="confirm-cancel" data-key="del-no-${a.id}">${esc(t("common.cancel"))}</button>
    </div>` : "";
  return `<li class="auto ${a.enabled ? "" : "is-disabled"} ${editing ? "is-editing" : ""}">
    ${time}
    <div class="auto-text">
      <h3>${esc(name)}</h3>
      ${parts.length ? `<p class="meta">${esc(parts.join(" · "))}</p>` : `<p class="meta">${esc(t("auto.noDetails"))}</p>`}
      ${a.last_error ? `<span class="badge">${icon("alert")}${esc(t("auto.bridgeError"))}</span>` : ""}
      <span class="tag">${esc(editing ? t("auto.editing") : tag)}</span>
    </div>
    <div class="auto-actions">
      ${switchHtml({ act: "auto-enabled", id: a.id, checked: !!a.enabled, label: t("auto.enable", { name }), key: `ae-${a.id}` })}
      ${a.edit ? `<button type="button" class="btn btn-quiet btn-sm" data-act="auto-edit" data-id="${a.id}" data-key="edit-${a.id}" aria-pressed="${editing}">${esc(t("auto.edit"))}</button>` : `<span class="act-gap" aria-hidden="true"></span>`}
      <button type="button" class="btn btn-quiet is-danger btn-sm" data-act="auto-delete" data-id="${a.id}" data-key="del-${a.id}">${esc(t("common.delete"))}</button>
    </div>
    ${confirm}
  </li>`;
}

function scheduleForm(m) {
  const f = S.form;
  const editing = !!S.editId;
  const targets = [{ id: "all", name: t("form.allLights"), sceneGroup: m.home.id }]
    .concat(m.groups.map((g) => ({ id: g.id, name: g.type === "zone" ? t("form.zone", { name: g.name }) : g.name, sceneGroup: g.id })));
  if (!targets.some((x) => x.id === f.target)) f.target = "all";
  const target = targets.find((x) => x.id === f.target);
  // A schedule's own scene belongs to that schedule; offering it to another one would tie them together.
  const scenes = m.scenes.filter((s) => s.group === target.sceneGroup && (!s.schedule_scene || s.id === f.scene));
  if (f.mode === "scene" && !scenes.some((s) => s.id === f.scene)) f.scene = scenes[0]?.id || "";
  const busy = S.busy.has("schedule");
  const allDays = f.days.length === DAYS.length;
  const dayChips = DAYS.map((d, i) => `<label class="chip"><input type="checkbox" data-field="day" value="${d}" data-key="day-${d}" ${f.days.includes(d) ? "checked" : ""}><span>${esc(fmt.dayShort[i])}</span></label>`).join("");
  const light = f.mode === "on"
    ? `<div class="field"><span class="field-label" id="f-bri-l">${esc(t("form.brightness"))}</span>
        <div class="range-field"><input type="range" min="1" max="100" step="1" value="${f.brightness}" data-field="brightness" data-key="f-bri" aria-labelledby="f-bri-l">${numField({ act: "form-num", id: "", value: f.brightness, min: 1, label: t("form.brightness"), key: "f-bri-n" })}</div></div>
       <div class="field"><span class="field-label" id="f-k-l">${esc(t("form.whiteTone"))}</span>
        <div class="range-field"><input type="range" class="ct" min="2000" max="6500" step="50" value="${f.kelvin}" data-field="kelvin" data-key="f-k" aria-labelledby="f-k-l"><output class="num">${f.kelvin} K</output></div></div>`
    : scenes.length
      ? `<label class="field"><span class="field-label">${esc(t("form.scene"))}</span><select class="input" data-field="scene" data-key="f-scene">${scenes.map((s) => `<option value="${s.id}" ${s.id === f.scene ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>`
      : `<p class="hint">${esc(t("form.noScene", { name: target.name }))}</p>`;
  const randOptions = [0, 15, 30, 45, 60];
  if (!randOptions.includes(f.randomize)) randOptions.push(f.randomize);
  randOptions.sort((a, b) => a - b);
  const submitLabel = editing ? (busy ? t("form.saving") : t("form.saveChanges")) : (busy ? t("form.creating") : t("form.create"));

  return `<div class="form-head"><div><h2 id="form-title">${esc(t(editing ? "form.editTitle" : "form.newTitle"))}</h2>
    <p class="meta">${esc(t(editing ? "form.editSub" : "form.newSub"))}</p></div>
    <button type="button" class="icon-btn" data-act="form-close" data-key="f-close" aria-label="${esc(t("common.cancel"))}">${icon("close")}</button></div>
    <form id="schedule-form" class="schedule-form" novalidate>
      <label class="field"><span class="field-label">${esc(t("form.name"))}</span>
        <input class="input" type="text" maxlength="32" required placeholder="${esc(t("form.namePlaceholder"))}" value="${esc(f.name)}" data-field="name" data-key="f-name" autocomplete="off"></label>
      <label class="field"><span class="field-label">${esc(t("form.target"))}</span>
        <select class="input" data-field="target" data-key="f-target">${targets.map((x) => `<option value="${x.id}" ${x.id === f.target ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>
      <div class="field-row">
        <label class="field"><span class="field-label">${esc(t("form.start"))}</span>
          <input class="input" type="time" required value="${esc(f.start)}" data-field="start" data-key="f-start"></label>
        <div class="field"><label class="field-label with-check"><input type="checkbox" data-field="useEnd" data-key="f-useend" ${f.useEnd ? "checked" : ""}>${esc(t("form.end"))}</label>
          <input class="input" type="time" aria-label="${esc(t("form.end"))}" value="${esc(f.end)}" data-field="end" data-key="f-end" ${f.useEnd ? "" : "disabled"}></div>
      </div>
      <fieldset class="field span-all"><legend>${esc(t("form.days"))}</legend>
        <div class="chips days">${dayChips}</div>
        <div class="quick">
          <button type="button" class="btn btn-quiet btn-sm" data-act="quick-days" data-days="${allDays ? "none" : "all"}" data-key="q-all" aria-pressed="${allDays}">${esc(t(allDays ? "form.selectNone" : "form.selectAll"))}</button>
          <button type="button" class="btn btn-quiet btn-sm" data-act="quick-days" data-days="weekdays" data-key="q-wd">${esc(t("form.weekdays"))}</button>
          <button type="button" class="btn btn-quiet btn-sm" data-act="quick-days" data-days="weekend" data-key="q-we">${esc(t("form.weekend"))}</button>
        </div>
        ${f.days.length ? "" : `<p class="hint">${esc(t("form.onceHint"))}</p>`}
      </fieldset>
      <fieldset class="field"><legend>${esc(t("form.light"))}</legend>
        <div class="segmented">
          <label><input type="radio" name="mode" value="on" data-field="mode" data-key="f-mode-on" ${f.mode === "on" ? "checked" : ""}><span>${esc(t("form.white"))}</span></label>
          <label><input type="radio" name="mode" value="scene" data-field="mode" data-key="f-mode-scene" ${f.mode === "scene" ? "checked" : ""}><span>${esc(t("form.scene"))}</span></label>
        </div>
      </fieldset>
      ${light}
      <label class="field"><span class="field-label">${esc(t("form.randomize"))}</span>
        <select class="input" data-field="randomize" data-key="f-rand">
          ${randOptions.map((v) => `<option value="${v}" ${f.randomize === v ? "selected" : ""}>${esc(v ? t("form.randomizeBy", { half: fmt.minutes.format(v / 2) }) : t("form.randomizeNo"))}</option>`).join("")}
        </select>
        <span class="hint">${esc(t("form.randomizeHint"))}</span></label>
      ${S.formError ? `<p class="form-error span-all" role="alert">${esc(S.formError)}</p>` : ""}
      <div class="form-actions span-all">
        <button type="submit" class="btn btn-primary" data-key="f-submit" ${busy ? 'disabled aria-busy="true"' : ""}>${editing ? "" : icon("plus")}${esc(submitLabel)}</button>
        <button type="button" class="btn btn-quiet" data-act="form-close" data-key="f-cancel">${esc(t("common.cancel"))}</button>
      </div>
    </form>`;
}

function viewAutomations(m) {
  if (S.editId && !m.automations.some((a) => a.id === S.editId)) {
    S.editId = null;
    S.form = defaultForm();
    S.formError = t("form.gone");
  }
  const list = m.automations.length
    ? `<ul class="list">${m.automations.map(automationItem).join("")}</ul>`
    : emptyState(t("auto.emptyTitle"), t("auto.emptyText"));
  const open = S.formOpen || !!S.editId;
  const aiNote = readFlag(AI_NOTE_KEY) ? "" : `<div class="notice banner" role="note">${icon("alert")}
      <p>${esc(t("auto.aiNote"))}</p>
      <button type="button" class="btn btn-quiet btn-sm" data-act="ai-note-hide" data-key="ai-note">${esc(t("auto.dontShowAgain"))}</button></div>`;
  return `<header class="page-head"><div><h1>${esc(t("auto.title"))}</h1>
      <p class="sub">${esc(t("auto.sub"))}</p></div>
      ${open ? "" : `<button type="button" class="btn btn-primary" data-act="form-open" data-key="f-open">${esc(t("form.newTitle"))}${icon("plus")}</button>`}</header>
    ${aiNote}
    ${open ? `<section class="form-panel ${S.editId ? "is-editing" : ""}" id="schedule-panel" aria-labelledby="form-title">${scheduleForm(m)}</section>` : ""}
    <section class="auto-list" aria-label="${esc(t("auto.list"))}">${list}</section>`;
}

/* Bridge ------------------------------------------------------------------------------ */

function viewBridge(m) {
  const b = m.bridge || {};
  let local = "–";
  if (b.time_zone) {
    try { local = new Intl.DateTimeFormat(fmt.tag, { timeZone: b.time_zone, dateStyle: "medium", timeStyle: "short" }).format(new Date()); } catch { /* unknown zone */ }
  }
  const fact = (label, value) => `<div class="fact"><dt>${esc(t(label))}</dt><dd>${esc(value ?? "–")}</dd></div>`;
  const offline = m.lights.filter((l) => !l.reachable).length;
  const count = (n, key) => `<div><strong>${n}</strong><span>${esc(tn(key, n))}</span></div>`;
  const demo = S.data.mode === "demo";
  return `<header class="page-head"><div><h1>${esc(t("bridge.title"))}</h1>
      <p class="sub">${b.name ? `${esc(b.name)} · ` : ""}${esc(t(demo ? "bridge.subDemo" : "bridge.subCloud"))}</p></div></header>
    <dl class="facts list">
      ${b.name ? fact("bridge.name", b.name) : ""}
      ${fact("bridge.model", [b.product, b.model && `(${b.model})`].filter(Boolean).join(" "))}
      ${fact("bridge.software", b.software)}
      ${fact("bridge.apiVersion", b.api_version)}
      ${fact("bridge.timeZone", b.time_zone)}
      ${fact("bridge.localTime", local)}
      ${fact("bridge.id", b.bridge_id)}
      ${fact("bridge.zigbee", b.zigbee_channel)}
      ${fact("bridge.connection", t(demo ? "bridge.demoMode" : "bridge.remote"))}
    </dl>
    <h2 class="section-title section-gap">${esc(t("bridge.inSystem"))}</h2>
    <div class="inventory">
      ${count(m.lights.length, "inv.lights")}
      ${count(m.groups.filter((g) => g.type === "room").length, "inv.rooms")}
      ${count(m.groups.filter((g) => g.type === "zone").length, "inv.zones")}
      ${count(m.scenes.length, "inv.scenes")}
      ${count(m.automations.length, "inv.automations")}
      ${offline ? count(offline, "inv.offline") : ""}
    </div>`;
}

/* Settings: language, developer app, Hue sign-in ----------------------------------------- */

function maskId(id) {
  return id.length > 12 ? `${id.slice(0, 6)} … ${id.slice(-4)}` : id;
}

function viewSettings() {
  const a = S.data.access || {};
  const demo = S.data.mode === "demo";
  const cid = S.access.client_id ?? a.client_id ?? "";
  const canLogin = !!a.client_id && a.client_secret_set && a.callback_port_ok && !demo;
  const row = (label, value, ok, note = "") => `<li class="status-row">
      <span class="status-dot ${ok ? "is-ok" : "is-missing"}" aria-hidden="true"></span>
      <div><strong>${esc(label)}</strong>${note ? `<span class="meta">${esc(note)}</span>` : ""}</div>
      <span class="status-value">${esc(value)}</span></li>`;
  const notices = [];
  if (demo) notices.push(`<div class="notice">${icon("alert")}<p>${esc(t("settings.demo"))}</p></div>`);
  if (!a.callback_port_ok) notices.push(`<div class="notice is-error">${icon("alert")}<p>${esc(t("settings.port", { port: a.port }))}</p></div>`);
  const last = a.last_login;
  if (last && Date.now() / 1000 - last.at < 900) {
    const msg = last.code ? t("login." + last.code, { detail: last.message || "" }) : last.message;
    notices.push(`<div class="notice ${last.ok ? "is-ok" : "is-error"}" role="status">${icon(last.ok ? "key" : "alert")}<p>${esc(msg)}</p></div>`);
  }
  const confirm = S.confirm === "disconnect" ? `<div class="confirm" role="group" aria-label="${esc(t("settings.signOutGroup"))}">
      <p>${esc(t("settings.signOutConfirm"))}</p>
      <button type="button" class="btn btn-danger btn-sm" data-act="disconnect-yes" data-key="dc-yes">${esc(t("settings.signOut"))}</button>
      <button type="button" class="btn btn-quiet btn-sm" data-act="confirm-cancel" data-key="dc-no">${esc(t("common.cancel"))}</button></div>` : "";
  const expires = a.access_token_expires_at ? fmt.date.format(new Date(a.access_token_expires_at * 1000)) : "–";
  const portal = `<a href="https://developers.meethue.com/my-apps/" target="_blank" rel="noopener noreferrer">${esc(t("settings.portal"))}</a>`;
  const langOptions = LANGS.map((code) => `<option value="${code}" lang="${LOCALE_TAG[code]}" ${code === lang ? "selected" : ""}>${esc(LOCALES[code]["meta.name"] || code)}</option>`).join("");

  return `<header class="page-head"><div><h1>${esc(t("settings.title"))}</h1>
      <p class="sub">${esc(t("settings.sub"))}</p></div></header>
    ${notices.length ? `<div class="stack banner">${notices.join("")}</div>` : ""}
    <h2 class="section-title" id="status-title">${esc(t("settings.status"))}</h2>
    <div class="access-grid">
      <section aria-labelledby="status-title">
        <ul class="list">
          ${row(t("settings.devApp"), a.client_id ? maskId(a.client_id) : t("settings.notSet"), !!a.client_id, "Client ID")}
          ${row("Client Secret", t(a.client_secret_set ? "settings.secretSaved" : "settings.secretMissing"), !!a.client_secret_set)}
          ${row(t("settings.account"), t(a.signed_in ? "settings.signedIn" : "settings.notSignedIn"), !!a.signed_in)}
          ${row(t("settings.bridge"), t(a.paired ? "settings.paired" : "settings.notPaired"), !!a.paired)}
          ${a.signed_in ? row(t("settings.validUntil"), expires, true, t("settings.autoRenew")) : ""}
        </ul>
        <div class="panel section-gap">
          <h2>${esc(t("settings.signInTitle"))}</h2>
          <p class="meta">${esc(t("settings.signInText"))}</p>
          <div class="form-actions section-gap">
            <button type="button" class="btn btn-primary" data-act="login" data-key="login" ${canLogin ? "" : "disabled"}>${esc(t(a.signed_in ? "settings.signInAgain" : "settings.signIn"))}</button>
            ${a.signed_in ? `<button type="button" class="btn btn-quiet is-danger" data-act="disconnect" data-key="dc">${esc(t("settings.signOut"))}</button>` : ""}
          </div>
          ${!canLogin && !demo && a.callback_port_ok ? `<p class="hint section-gap">${esc(t("settings.needApp"))}</p>` : ""}
          ${confirm}
        </div>
      </section>
      <section class="panel" aria-labelledby="app-title">
        <h2 id="app-title">${esc(t("settings.devApp"))}</h2>
        <p class="meta">${esc(t("settings.appText"))}</p>
        <ol class="steps">
          <li>${fill(esc(t("settings.step1")), { portal })}</li>
          <li>${esc(t("settings.step2"))}
            <div class="copy-field"><input class="input mono" dir="ltr" readonly value="${esc(a.callback_url || "")}" aria-label="${esc(t("settings.callbackUrl"))}" data-key="cb">
            <button type="button" class="btn btn-sm" data-act="copy" data-copy="${esc(a.callback_url || "")}" data-key="cb-copy">${icon("copy")}${esc(t("settings.copy"))}</button></div></li>
          <li>${esc(t("settings.step3", { signIn: t("settings.signIn") }))}</li>
        </ol>
        <form id="app-form" class="section-gap" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Client ID</span>
            <input class="input mono" dir="ltr" type="text" value="${esc(cid)}" data-access="client_id" data-key="a-id" spellcheck="false" autocapitalize="off" required></label>
          <label class="field"><span class="field-label">Client Secret</span>
            <input class="input mono" dir="ltr" type="password" value="${esc(S.access.client_secret)}" data-access="client_secret" data-key="a-secret" autocomplete="new-password" spellcheck="false"
              placeholder="${esc(t(a.client_secret_set ? "settings.secretKeep" : "settings.secretPlaceholder"))}"></label>
          ${S.access.error ? `<p class="form-error" role="alert">${esc(S.access.error)}</p>` : ""}
          <div class="form-actions"><button type="submit" class="btn" data-key="a-save" ${S.busy.has("access") ? "disabled" : ""}>${esc(t("common.save"))}</button></div>
        </form>
      </section>
    </div>
    <section class="panel display-panel section-gap" aria-labelledby="display-title">
      <h2 id="display-title">${esc(t("settings.display"))}</h2>
      <fieldset class="field display-row"><legend>${esc(t("settings.theme"))}</legend>
        <div class="themes">${THEMES.map((th) => `<label class="theme-opt" data-theme-opt="${th}">
          <input type="radio" name="theme" value="${th}" data-act="theme" data-key="th-${th}" ${document.documentElement.dataset.theme === th ? "checked" : ""}>
          <span class="theme-card"><span class="theme-preview" aria-hidden="true"><i></i><i></i><i></i></span><span class="theme-name">${esc(t("theme." + th))}</span></span>
        </label>`).join("")}</div>
      </fieldset>
      <fieldset class="field display-row"><legend>${esc(t("settings.mode"))}</legend>
        <div class="segmented">${MODES.map((m) => `<label><input type="radio" name="mode-pref" value="${m}" data-act="mode" data-key="md-${m}" ${document.documentElement.dataset.modePref === m ? "checked" : ""}><span>${esc(t("mode." + m))}</span></label>`).join("")}</div>
      </fieldset>
      <label class="field display-row"><span class="field-label">${esc(t("settings.language"))}</span>
        <select class="input" data-act="lang" data-key="lang">${langOptions}</select></label>
      <p class="hint">${esc(t("settings.displayHint"))}</p>
    </section>`;
}

/* --- painting: colours that come from the model ------------------------------------- */

function setPct(input) {
  const min = Number(input.min) || 0, max = Number(input.max) || 100;
  input.style.setProperty("--pct", `${((Number(input.value) - min) / (max - min)) * 100}%`);
}

function paint() {
  if (S.model) {
    for (const el of main.querySelectorAll("[data-paint]")) {
      const [kind, id] = el.dataset.paint.split(":");
      if (kind === "group") paintGroup(el, groupById(id));
      else if (kind === "light") paintLight(el, lightById(id));
      else if (kind === "scene") paintScene(el, sceneById(id));
    }
  }
  for (const r of main.querySelectorAll('input[type="range"]')) setPct(r);
  updateAmbient();
}

/* Colours survive re-renders: a new element starts from the colour its predecessor showed,
   then transitions to the new one (the custom properties are registered in app.css). */
const lastColours = new Map();
function setColours(el, id, props) {
  const before = lastColours.get(id);
  const fresh = !el.dataset.painted;
  el.dataset.painted = "1";
  lastColours.set(id, props);
  if (fresh && before && Object.keys(props).some((k) => props[k] !== before[k])) {
    el.style.transition = "none";
    for (const [k, v] of Object.entries(before)) el.style.setProperty(k, v);
    void el.offsetWidth;
    el.style.removeProperty("transition");
  }
  for (const [k, v] of Object.entries(props)) el.style.setProperty(k, v);
}

let OFF_CARD = { "--card": "#1b1212", "--card-2": "#1b1212", "--card-glow": "transparent" };

function syncLevel(el, act, value) {
  const range = el.querySelector(`input[data-act="${act}"]`);
  const num = el.querySelector(`input[data-act="${act === "group-bri" ? "group-num" : "light-num"}"]`);
  if (range && document.activeElement !== range && !S.dragging) { range.value = clamp(value || 1, 1, 100); setPct(range); }
  if (num && document.activeElement !== num) { num.value = value; num.setAttribute("aria-valuenow", value); }
}

function paintGroup(el, g) {
  if (!g) return;
  const c = cardColors(g);
  el.classList.toggle("is-on", !!c);
  el.classList.toggle("is-off", !c);
  if (!c) {
    ["--card-ink", "--card-ink-2"].forEach((p) => el.style.removeProperty(p));
    setColours(el, "g" + g.id, OFF_CARD);
  } else {
    el.style.setProperty("--card-ink", rgb(c.ink));
    el.style.setProperty("--card-ink-2", c.ink2);
    setColours(el, "g" + g.id, { "--card": rgb(c.c1), "--card-2": rgb(c.c2), "--card-glow": c.glow });
  }
  syncLevel(el, "group-bri", g.on ? clamp(round(g.brightness), 1, 100) : 0);
  const meta = el.querySelector(".room-meta");
  if (meta) meta.textContent = roomMeta(g);
  const sw = el.querySelector('[data-act="group-toggle"]');
  if (sw && !S.busy.has("gt-" + g.grouped_light)) sw.checked = g.on;
}

function paintLight(el, l) {
  if (!l) return;
  el.classList.toggle("is-on", l.on);
  el.classList.toggle("is-off", !l.on);
  const sw = el.querySelector(".light-swatch");
  if (l.on && l.reachable) {
    const c = lightRgb(l);
    setColours(sw, "l" + l.id, { "--sw": rgb(mix(GROUND, c, 0.35 + 0.65 * (l.brightness / 100))), "--sw-glow": rgb(c, 0.25 + 0.5 * (l.brightness / 100)) });
  } else {
    setColours(sw, "l" + l.id, { "--sw": OFF_SWATCH, "--sw-glow": "transparent" });
  }
  if (l.reachable) syncLevel(el, "light-bri", l.on ? clamp(round(l.brightness), 1, 100) : 0);
  const status = el.querySelector("[data-status]");
  if (status) status.textContent = lightStatus(l);
}

function paintScene(el, s) {
  if (!s) return;
  const cols = (s.colors.length ? s.colors : [{ mirek: 370 }]).map(specRgb);
  const sw = el.querySelector(".scene-swatch");
  sw.style.background = cols.length > 1
    ? `conic-gradient(from 200deg, ${cols.map((c) => rgb(c)).join(", ")}, ${rgb(cols[0])})`
    : `radial-gradient(circle at 35% 30%, ${rgb(mix(cols[0], [255, 255, 255], 0.35))}, ${rgb(cols[0])} 70%)`;
}

function updateAmbient() {
  const m = S.model;
  const on = m ? m.lights.filter((l) => l.on && l.reachable).sort((a, b) => b.brightness - a.brightness) : [];
  if (!on.length) { ambientEl.classList.remove("is-lit"); return; }
  const c1 = surfaceRgb(on[0]), c2 = surfaceRgb(on[1] || on[0]);
  const avg = on.reduce((s, l) => s + l.brightness, 0) / on.length;
  const a = 0.09 + 0.15 * (avg / 100);
  ambientEl.style.setProperty("--amb-1", rgb(c1, a.toFixed(3)));
  ambientEl.style.setProperty("--amb-2", rgb(c2, (a * 0.8).toFixed(3)));
  ambientEl.classList.add("is-lit");
}

function updateNav() {
  for (const a of document.querySelectorAll(".nav a")) {
    if (a.dataset.view === S.view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  document.title = `${t("nav." + S.view)} · ${t("app.title")}`;
}

function updateSync() {
  let state = "ok", text;
  if (!S.data) { state = "busy"; text = t("sync.loading"); }
  else if (S.pending) { state = "busy"; text = t("sync.sending"); }
  else if (S.error) { state = "error"; text = t("sync.offline"); }
  else if (!S.data.ready) { state = "error"; text = t("sync.signedOut"); }
  else if (S.data.mode === "demo") { state = "demo"; text = t("sync.demo"); }
  else text = t("sync.updated", { time: S.syncedAt ? fmt.time.format(S.syncedAt) : "" });
  syncEl.dataset.state = state;
  syncEl.textContent = text;
  updateRailStatus();
}

/* Sidebar: the bridge's name and a quiet three-dot connection summary. */
function updateRailStatus() {
  const name = S.model?.bridge?.name || S.data?.bridge?.name || "";
  bridgeNameEl.hidden = !name;
  bridgeNameEl.textContent = name;
  const a = S.data?.access;
  if (!a) { connEl.hidden = true; return; }
  const items = [
    [t("settings.devApp"), !!a.client_id && !!a.client_secret_set],
    [t("settings.account"), !!a.signed_in],
    [t("settings.bridge"), !!a.paired],
  ];
  const html = items.map(([label, ok]) => `<span class="conn-item ${ok ? "is-ok" : "is-missing"}"><i aria-hidden="true"></i>${esc(label)}<span class="visually-hidden">: ${esc(t(ok ? "conn.ok" : "conn.missing"))}</span></span>`).join("");
  if (connEl.dataset.html !== html) { connEl.innerHTML = html; connEl.dataset.html = html; }
  connEl.setAttribute("aria-label", t("settings.status"));
  connEl.hidden = false;
}

let toastTimer = null;
function toast(message, error = false, action = null) {
  toastEl.textContent = "";
  const text = document.createElement("span");
  text.textContent = message;
  toastEl.append(text);
  if (action) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "toast-action";
    b.innerHTML = icon("undo");
    b.append(document.createTextNode(action.label));
    b.addEventListener("click", () => { toastEl.classList.remove("is-visible"); clearTimeout(toastTimer); action.run(); }, { once: true });
    toastEl.append(b);
  }
  toastEl.classList.toggle("is-error", error);
  toastEl.classList.toggle("has-action", !!action);
  toastEl.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("is-visible"), action ? 9000 : error ? 6500 : 3200);
}

/* --- scenes: preview and undo ------------------------------------------------------------ */

/* The lights a scene touches, as they are right now, so "Undo" can put them back. */
function snapshotLights(s) {
  return (s.actions || []).map((a) => lightById(a.light)).filter((l) => l && l.reachable)
    .map((l) => ({ id: l.id, on: l.on, brightness: l.brightness, mirek: l.mirek, xy: l.has_color ? l.xy : null }));
}

/* Show the scene's result right away; the next refresh confirms it from the bridge. */
function applySceneLocal(s) {
  for (const a of s.actions || []) {
    const l = lightById(a.light);
    if (!l || !l.reachable) continue;
    const body = { on: a.on };
    if (a.on && typeof a.brightness === "number" && l.dimmable) body.brightness = a.brightness;
    if (a.on && a.mirek) body.mirek = a.mirek;
    else if (a.on && a.xy && l.has_color) body.xy = a.xy;
    applyLightLocal(l.id, body);
  }
}

/* Puts each light back. The bridge then reports no scene as active, and neither does the page. */
function undoScene(s, before) {
  for (const b of before) {
    const body = { on: b.on };
    if (b.on) {
      if (typeof b.brightness === "number" && b.brightness >= 1) body.brightness = round(b.brightness);
      if (b.mirek) body.mirek = b.mirek;
      else if (b.xy) body.xy = b.xy;
    }
    setLight(b.id, body, "undo-" + b.id);
  }
  s.active = false;
  render();
  toast(t("scene.undone", { name: s.name }));
}

/* Hovering or focusing a scene shows on the light list what it would do, without sending anything. */
function previewScene(s) {
  clearPreview();
  for (const a of s.actions || []) {
    const row = main.querySelector(`[data-paint="light:${CSS.escape(a.light)}"]`);
    const l = lightById(a.light);
    if (!row || !l) continue;
    row.classList.add("is-preview");
    const sw = row.querySelector(".light-swatch");
    const status = row.querySelector("[data-status]");
    if (a.on) {
      const c = a.mirek ? mirekToRgb(a.mirek) : a.xy ? xyToRgb(a.xy.x, a.xy.y) : lightRgb(l);
      const bri = typeof a.brightness === "number" ? a.brightness : l.brightness;
      sw.style.setProperty("--sw", rgb(mix(GROUND, c, 0.35 + 0.65 * (bri / 100))));
      sw.style.setProperty("--sw-glow", rgb(c, 0.25 + 0.5 * (bri / 100)));
      if (status) status.textContent = "→ " + lightStatus({ ...l, on: true, brightness: bri, mirek: a.mirek || null, xy: a.xy || l.xy });
    } else {
      sw.style.setProperty("--sw", OFF_SWATCH);
      sw.style.setProperty("--sw-glow", "transparent");
      if (status) status.textContent = "→ " + t("light.off");
    }
  }
  S.previewing = s.id;
}

function clearPreview() {
  if (!S.previewing) return;
  S.previewing = null;
  for (const row of main.querySelectorAll(".light.is-preview")) {
    row.classList.remove("is-preview");
    const l = lightById(row.dataset.paint.split(":")[1]);
    if (l) paintLight(row, l);
  }
}

/* --- actions --------------------------------------------------------------------------- */

function setGroup(groupedLight, body, key) {
  applyGroupLocal(groupedLight, body);
  paint();
  return quietly(send("PUT", `/api/groups/${groupedLight}`, body, key));
}

function setLight(id, body, key) {
  applyLightLocal(id, body);
  paint();
  return quietly(send("PUT", `/api/lights/${id}`, body, key));
}

function startEdit(id) {
  const a = S.model?.automations.find((x) => x.id === id);
  if (!a?.edit) return;
  S.editId = id;
  S.form = formFromSchedule(a.edit);
  S.formError = null;
  S.confirm = null;
  S.enter.add("#schedule-panel");
  render();
  const panel = document.getElementById("schedule-panel");
  panel?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  main.querySelector('[data-key="f-name"]')?.focus({ preventScroll: true });
}

function openForm() {
  S.formOpen = true;
  S.formError = null;
  S.enter.add("#schedule-panel");
  render();
  main.querySelector('[data-key="f-name"]')?.focus();
}

function stopEdit() {
  S.formOpen = false;
  S.editId = null;
  S.form = defaultForm();
  S.formError = null;
}

async function submitSchedule() {
  const f = S.form;
  if (!f.name.trim()) { S.formError = t("form.errName"); render(); return; }
  if (f.useEnd && f.end === f.start) { S.formError = t("form.errSameTime"); render(); return; }
  const body = { name: f.name.trim(), target: f.target, start_time: f.start, end_time: f.useEnd ? f.end : null, days: f.days, randomize_minutes: f.randomize };
  if (f.mode === "scene") {
    if (!f.scene) { S.formError = t("form.errScene"); render(); return; }
    Object.assign(body, { action: "scene", scene: f.scene });
  } else Object.assign(body, { action: "on", brightness: f.brightness, kelvin: f.kelvin });
  const editId = S.editId;
  S.formError = null;
  S.busy.add("schedule");
  render();
  try {
    if (editId) {
      await send("PUT", `/api/automations/${editId}`, body);
      toast(t("form.saved", { name: body.name }));
      stopEdit();
    } else {
      await send("POST", "/api/automations", body);
      toast(t(S.data?.mode === "demo" ? "form.createdDemo" : "form.created", { name: body.name }));
      stopEdit();
      S.form = { ...defaultForm(), target: f.target };
    }
    scheduleRefresh(100);
  } catch (err) {
    S.formError = err.message;
  } finally {
    S.busy.delete("schedule");
    render();
  }
}

async function saveAccess() {
  const a = S.data.access || {};
  const cid = (S.access.client_id ?? a.client_id ?? "").trim();
  const secret = S.access.client_secret.trim();
  if (!cid) { S.access.error = t("settings.errId"); render(); return; }
  if (!secret && !a.client_secret_set) { S.access.error = t("settings.errSecret"); render(); return; }
  S.access.error = null;
  S.busy.add("access");
  render();
  try {
    const r = await api("PUT", "/api/access/app", { client_id: cid, client_secret: secret || null });
    S.access = { client_id: null, client_secret: "", error: null };
    toast(t(r.relogin ? "settings.appSavedRelogin" : "settings.appSaved"));
  } catch (err) {
    S.access.error = err.message;
  } finally {
    S.busy.delete("access");
    await refresh();
  }
}

/* --- events ------------------------------------------------------------------------------ */

main.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act]");
  if (!el || el.matches("input, select")) return;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case "select-room":
      if (S.room !== id) S.enter.add("#detail");
      S.room = id;
      render();
      if (window.matchMedia("(max-width: 960px)").matches) document.getElementById("detail")?.scrollIntoView({ behavior: "smooth", block: "start" });
      break;
    case "recall-scene": {
      const s = sceneById(id);
      if (!s) break;
      for (const g of S.model.groups) if (g.scenes.includes(id)) for (const sid of g.scenes) { const o = sceneById(sid); if (o) o.active = sid === id; }
      s.active = true;
      S.enter.add(`.scene[data-id="${CSS.escape(id)}"]`);
      const before = snapshotLights(s);
      clearPreview();
      applySceneLocal(s);
      s.active = true; // applying light changes clears active scenes; this one is the cause
      render();
      quietly(send("POST", `/api/scenes/${id}/recall`, {}, "sc-" + id).then(() => {
        scheduleRefresh(1500);
        toast(t("scene.activated", { name: s.name }), false, before.length ? {
          label: t("scene.undo"),
          run: () => undoScene(s, before),
        } : null);
      }));
      break;
    }
    case "home-toggle": {
      const on = S.model.lights.some((l) => l.on && l.reachable);
      setGroup(S.model.home.grouped_light, { on: !on }, "home");
      render();
      break;
    }
    case "auto-edit":
      if (S.editId === id) { stopEdit(); render(); }
      else startEdit(id);
      break;
    case "edit-cancel":
      stopEdit();
      render();
      main.querySelector(`[data-key="edit-${CSS.escape(id || "")}"]`)?.focus();
      break;
    case "auto-delete":
      S.confirm = id;
      S.enter.add(".confirm");
      render();
      main.querySelector(`[data-key="del-yes-${CSS.escape(id)}"]`)?.focus();
      break;
    case "auto-delete-yes": {
      const a = S.model.automations.find((x) => x.id === id);
      S.confirm = null;
      if (S.editId === id) stopEdit();
      S.model.automations = S.model.automations.filter((x) => x.id !== id);
      render();
      quietly(send("DELETE", `/api/automations/${id}`).then(() => toast(t("auto.deleted", { name: a?.name || t("auto.tagOther") }))));
      break;
    }
    case "ai-note-hide":
      store(AI_NOTE_KEY, "1");
      render();
      break;
    case "form-open":
      openForm();
      break;
    case "form-close":
      stopEdit();
      render();
      main.querySelector('[data-key="f-open"]')?.focus();
      break;
    case "confirm-cancel":
      S.confirm = null;
      render();
      break;
    case "quick-days": {
      const sets = { all: DAYS, none: [], weekdays: DAYS.slice(0, 5), weekend: DAYS.slice(5) };
      S.form.days = [...sets[el.dataset.days]];
      render();
      break;
    }
    case "copy":
      try { await navigator.clipboard.writeText(el.dataset.copy); toast(t("settings.copied")); }
      catch { toast(t("settings.copyFailed"), true); }
      break;
    case "login":
      try {
        el.disabled = true;
        const r = await api("POST", "/api/access/login");
        location.assign(r.url);
      } catch (err) { toast(err.message, true); el.disabled = false; }
      break;
    case "disconnect":
      S.confirm = "disconnect";
      S.enter.add(".confirm");
      render();
      main.querySelector('[data-key="dc-yes"]')?.focus();
      break;
    case "disconnect-yes":
      S.confirm = null;
      try { await api("POST", "/api/access/disconnect"); toast(t("settings.signedOut")); } catch (err) { toast(err.message, true); }
      await refresh();
      break;
    case "retry":
      S.data && (S.error = null);
      updateSync();
      await refresh();
      break;
  }
});

main.addEventListener("input", (e) => {
  const el = e.target;
  if (el.type === "range") setPct(el);
  const v = Number(el.value);
  switch (el.dataset.act) {
    case "group-bri": {
      const gl = el.dataset.id;
      applyGroupLocal(gl, { brightness: v });
      paint();
      const n = el.closest(".level-row")?.querySelector(".num-input");
      if (n) n.value = v;
      el.setAttribute("aria-valuetext", `${v} %`);
      throttled("g" + gl, () => quietly(send("PUT", `/api/groups/${gl}`, { brightness: v })));
      return;
    }
    case "light-bri": {
      applyLightLocal(el.dataset.id, { brightness: v });
      paint();
      const n = el.closest(".ctl")?.querySelector(".num-input");
      if (n) n.value = v;
      throttled("l" + el.dataset.id, () => quietly(send("PUT", `/api/lights/${el.dataset.id}`, { brightness: v })));
      return;
    }
    case "light-ct": {
      const mirek = clamp(Math.round(1e6 / v), 153, 500);
      applyLightLocal(el.dataset.id, { mirek });
      paint();
      el.closest(".ctl").querySelector("output").textContent = `${v} K`;
      throttled("c" + el.dataset.id, () => quietly(send("PUT", `/api/lights/${el.dataset.id}`, { mirek })));
      return;
    }
  }
  if (el.dataset.field) {
    const f = S.form;
    const field = el.dataset.field;
    if (field === "name") f.name = el.value;
    else if (field === "start") f.start = el.value;
    else if (field === "end") f.end = el.value;
    else if (field === "brightness") { f.brightness = v; const n = el.parentElement.querySelector(".num-input"); if (n) n.value = v; }
    else if (field === "kelvin") { f.kelvin = v; el.nextElementSibling.textContent = `${v} K`; }
  }
  if (el.dataset.access) S.access[el.dataset.access] = el.value;
});

main.addEventListener("change", (e) => {
  const el = e.target;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case "group-toggle": setGroup(id, { on: el.checked }, "gt-" + id); return;
    case "light-toggle": setLight(id, { on: el.checked }, "lt-" + id); return;
    case "group-bri": flush("g" + id); return;
    case "light-bri": flush("l" + id); return;
    case "light-ct": flush("c" + id); return;
    case "light-color": {
      const xy = rgbToXy(hexToRgb(el.value));
      setLight(id, { xy }, "lx-" + id);
      return;
    }
    case "auto-enabled": {
      const a = S.model.automations.find((x) => x.id === id);
      if (a) a.enabled = el.checked;
      el.closest(".auto")?.classList.toggle("is-disabled", !el.checked);
      const name = a?.name || t("auto.tagOther");
      quietly(send("PUT", `/api/automations/${id}`, { enabled: el.checked }).then(() =>
        toast(t(el.checked ? "auto.enabled" : "auto.paused", { name }))));
      return;
    }
    case "group-num":
    case "light-num":
    case "form-num":
      commitNumber(el);
      return;
    case "theme":
      applyTheme(el.value, document.documentElement.dataset.modePref, true);
      render();
      return;
    case "mode":
      applyTheme(document.documentElement.dataset.theme, el.value, true);
      render();
      return;
    case "lang":
      setLang(el.value, true);
      el.blur();
      render();
      return;
  }
  const field = el.dataset.field;
  if (!field) return;
  const f = S.form;
  if (field === "day") {
    f.days = el.checked ? DAYS.filter((d) => d === el.value || f.days.includes(d)) : f.days.filter((d) => d !== el.value);
    render();
  } else if (field === "useEnd") { f.useEnd = el.checked; render(); }
  else if (field === "target") { f.target = el.value; render(); }
  else if (field === "mode") { f.mode = el.value; render(); }
  else if (field === "scene") f.scene = el.value;
  else if (field === "randomize") f.randomize = Number(el.value);
});

/* Number fields commit on Enter (Chrome sends no change event for it) and when left. */
function commitNumber(el) {
  const raw = el.value.trim();
  const act = el.dataset.act;
  if (raw === "" || Number.isNaN(Number(raw))) {
    if (act === "form-num") el.value = S.form.brightness;
    else paint();
    return;
  }
  const n = clamp(Math.round(Number(raw)), Number(el.getAttribute("min")), 100);
  el.value = n;
  el.setAttribute("aria-valuenow", n);
  if (el.dataset.sent === String(n)) return;
  el.dataset.sent = String(n);
  el.classList.remove("bump"); void el.offsetWidth; el.classList.add("bump");
  if (act === "form-num") {
    S.form.brightness = n;
    const r = el.closest(".range-field")?.querySelector('input[type="range"]');
    if (r) { r.value = n; setPct(r); }
    return;
  }
  const body = n === 0 ? { on: false } : { brightness: n };
  if (act === "group-num") setGroup(el.dataset.id, body, "gn-" + el.dataset.id);
  else setLight(el.dataset.id, body, "ln-" + el.dataset.id);
}

main.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && (S.formOpen || S.editId) && e.target.closest?.("#schedule-panel") && !e.target.classList.contains("num-input")) {
    stopEdit(); render(); main.querySelector('[data-key="f-open"]')?.focus(); return;
  }
  const el = e.target;
  if (!el.classList?.contains("num-input")) return;
  if (e.key === "Enter") { e.preventDefault(); commitNumber(el); el.select(); }
  else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    const step = (e.shiftKey ? 10 : 1) * (e.key === "ArrowUp" ? 1 : -1);
    el.value = clamp((Number(el.value) || 0) + step, Number(el.getAttribute("min")), 100);
    throttled("num" + el.dataset.key, () => commitNumber(el), 350);
  }
  else if (e.key === "Escape") { if (el.dataset.sent !== undefined) el.value = el.dataset.sent; el.blur(); }
});
main.addEventListener("focusin", (e) => {
  const el = e.target;
  if (!el.classList?.contains("num-input")) return;
  el.dataset.sent = el.value;
  el.dataset.fresh = "1";
  el.select();
  setTimeout(() => { if (document.activeElement === el && el.dataset.fresh) el.select(); }, 0);
});
/* A click that focuses a number field keeps its selection, so typing replaces the value. */
main.addEventListener("mouseup", (e) => {
  const el = e.target;
  if (el.classList?.contains("num-input") && el.dataset.fresh) { e.preventDefault(); delete el.dataset.fresh; }
});
main.addEventListener("input", (e) => {
  const el = e.target;
  if (el.dataset) delete el.dataset.fresh;
  if (el.classList?.contains("num-input") && /\D/.test(el.value)) el.value = el.value.replace(/\D/g, "").slice(0, 3);
}, true);

main.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "schedule-form") submitSchedule();
  else if (e.target.id === "app-form") saveAccess();
});

main.addEventListener("pointerdown", (e) => { if (e.target.matches('input[type="range"]')) S.dragging = true; });
main.addEventListener("pointerover", (e) => {
  const tile = e.target.closest?.("#detail .scene");
  if (tile && S.previewing !== tile.dataset.id && e.pointerType !== "touch") { const s = sceneById(tile.dataset.id); if (s && !s.active) previewScene(s); }
});
main.addEventListener("pointerout", (e) => {
  const tile = e.target.closest?.("#detail .scene");
  if (tile && !tile.contains(e.relatedTarget)) clearPreview();
});
main.addEventListener("focusin", (e) => {
  const tile = e.target.closest?.("#detail .scene");
  if (tile && S.keyboard) { const s = sceneById(tile.dataset.id); if (s && !s.active) previewScene(s); }
});
main.addEventListener("focusout", (e) => { if (e.target.closest?.("#detail .scene")) clearPreview(); });
window.addEventListener("pointerup", () => {
  if (!S.dragging) return;
  S.dragging = false;
  if (S.renderPending) setTimeout(requestRender, 0);
});
main.addEventListener("focusout", () => {
  setTimeout(() => { if (S.renderPending && !isEditing() && !S.dragging) render(); }, 0);
});

/* Another tab changed the language or the theme. */
window.addEventListener("storage", (e) => {
  if (e.key === THEME_KEY || e.key === MODE_KEY) {
    applyTheme(localStorage.getItem(THEME_KEY), localStorage.getItem(MODE_KEY));
    if (S.data) render();
    return;
  }
  if (e.key === LANG_KEY && e.newValue && e.newValue !== lang) { setLang(e.newValue); if (S.data) render(); else updateNav(); }
});

function route() {
  const hash = location.hash.slice(1);
  const view = VIEW_BY_HASH[hash] || "home";
  if (hash && HASH_BY_VIEW[view] !== hash) history.replaceState(null, "", "#" + HASH_BY_VIEW[view]);
  const changed = view !== S.view;
  if (changed) S.entering = true;
  S.view = view;
  S.confirm = null;
  if (S.data) render();
  else updateNav();
  if (changed) { main.focus({ preventScroll: true }); window.scrollTo({ top: 0 }); }
}
window.addEventListener("hashchange", route);

applyTheme(document.documentElement.dataset.theme, document.documentElement.dataset.modePref);
route();
refresh();
