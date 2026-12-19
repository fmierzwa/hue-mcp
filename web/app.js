"use strict";

/* Philips Hue for Claude: local control panel. No framework, no build step. */

const CSRF = document.querySelector('meta[name="csrf-token"]')?.content || "";
const main = document.getElementById("main");
const syncEl = document.getElementById("sync");
const toastEl = document.getElementById("toast");
const ambientEl = document.querySelector(".ambient");

const VIEW_BY_HASH = { zuhause: "home", automationen: "automations", bridge: "bridge", zugang: "access" };
const HASH_BY_VIEW = { home: "zuhause", automations: "automationen", bridge: "bridge", access: "zugang" };
const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
const DAY_SHORT = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"];
const POLL_MS = 12000;

const S = {
  view: "home",
  data: null,
  model: null,
  error: null,
  syncedAt: null,
  room: null,
  confirm: null,
  pending: 0,
  lastLocal: 0,
  dragging: false,
  renderPending: false,
  refreshing: false,
  refreshTimer: null,
  busy: new Set(),
  form: defaultForm(),
  formError: null,
  access: { client_id: null, client_secret: "", error: null },
  firstLoad: true,
};

function defaultForm() {
  return {
    name: "", target: "all", start: "18:00", useEnd: true, end: "23:00", days: [...DAYS],
    mode: "on", brightness: 100, kelvin: 2700, scene: "", randomize: 0,
  };
}

/* --- helpers ---------------------------------------------------------------------- */

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const round = (v) => Math.round(Number(v) || 0);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const toKelvin = (mirek) => Math.round(1e6 / mirek / 50) * 50;
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
const timeFmt = new Intl.DateTimeFormat("de-DE", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const dateFmt = new Intl.DateTimeFormat("de-DE", { dateStyle: "medium", timeStyle: "short" });

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": CSRF },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) throw new Error((data && data.error) || `Fehler ${res.status}`);
  return data;
}

/* --- colour: what the lights actually look like ------------------------------------ */

const GROUND = [14, 13, 12];
const LIGHT_INK = [244, 240, 234];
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
const specRgb = (c) => (c.xy ? xyToRgb(c.xy.x, c.xy.y) : mirekToRgb(c.mirek || 370));
const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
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
  const cols = on.map(lightRgb);
  const t = 0.42 + 0.5 * (clamp(g.brightness, 1, 100) / 100);
  const c1 = mix(GROUND, cols[0], t);
  const c2 = cols.length > 1 ? mix(GROUND, cols[cols.length - 1], t) : mix(GROUND, cols[0], t * 0.74);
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
  let t = throttles.get(key);
  if (!t) { t = { last: 0, timer: null, fn: null }; throttles.set(key, t); }
  t.fn = fn;
  const remaining = wait - (Date.now() - t.last);
  if (remaining <= 0 && !t.timer) { t.last = Date.now(); fn(); }
  else if (!t.timer) t.timer = setTimeout(() => { t.last = Date.now(); t.timer = null; t.fn(); }, Math.max(remaining, 0));
}
function flush(key) {
  const t = throttles.get(key);
  if (t?.timer) { clearTimeout(t.timer); t.timer = null; t.last = Date.now(); t.fn(); }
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
      if (!d.ready && !location.hash) { location.replace("#zugang"); S.view = "access"; }
    }
  } catch {
    S.error = "Die Seite erreicht ihren lokalen Server nicht. Läuft hue_web.py noch?";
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
  main.innerHTML = renderView();
  paint();
  if (key) {
    const el = main.querySelector(`[data-key="${CSS.escape(key)}"]`);
    if (el) {
      el.focus({ preventScroll: true });
      if (selection) try { el.setSelectionRange(...selection); } catch { /* not a text field */ }
    }
  }
  updateNav();
  updateSync();
}

function renderView() {
  if (!S.data) return main.innerHTML;
  if (S.view === "access") return viewAccess();
  if (!S.data.ready) return viewNotConnected();
  if (!S.model) return viewUnavailable();
  const banner = S.error ? `<div class="notice is-error banner" role="alert">${icon("alert")}<div><p>${esc(S.error)}</p><p>Angezeigt wird der Stand von ${S.syncedAt ? timeFmt.format(S.syncedAt) : "vorhin"}.</p></div><button type="button" class="btn btn-sm" data-act="retry">Erneut versuchen</button></div>` : "";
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
  const titles = { home: "Zuhause", automations: "Automationen", bridge: "Bridge" };
  return `<header class="page-head"><div><h1>${titles[S.view] || "Zuhause"}</h1></div></header>
    ${emptyState("Noch nicht mit Hue verbunden",
      "Damit du hier deine Lichter siehst, braucht die Oberfläche einmalig deine Hue-Entwickler-App und eine Anmeldung bei Hue.",
      `<a class="btn btn-primary" href="#zugang">${icon("key")}Zugang einrichten</a>`)}`;
}

function viewUnavailable() {
  return `<header class="page-head"><div><h1>Keine Verbindung</h1></div></header>
    ${emptyState("Die Hue Cloud antwortet gerade nicht", S.error || "Unbekannter Fehler.",
      `<button type="button" class="btn" data-act="retry">Erneut versuchen</button>`)}`;
}

/* Home ------------------------------------------------------------------------------ */

function roomMeta(g) {
  const lights = memberLights(g);
  const reachable = lights.filter((l) => l.reachable);
  const on = reachable.filter((l) => l.on);
  const offline = lights.length - reachable.length;
  let text;
  if (!lights.length) text = "Keine Lichter";
  else if (!on.length) text = lights.length === 1 ? "Aus" : `Aus · ${plural(lights.length, "Licht", "Lichter")}`;
  else if (lights.length === 1) text = `An · ${round(g.brightness)} %`;
  else if (on.length === reachable.length) text = `Alle an · ${round(g.brightness)} %`;
  else text = `${on.length} von ${reachable.length} an · ${round(g.brightness)} %`;
  return offline ? `${text} · ${offline} nicht erreichbar` : text;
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
      ${g.grouped_light && lights.length ? switchHtml({ act: "group-toggle", id: g.grouped_light, checked: g.on, label: `${g.name} ein- oder ausschalten`, key: `gt-${g.id}` }) : ""}
    </div>
    ${dimmable ? `<input type="range" class="level" min="1" max="100" step="1" value="${value}" data-act="group-bri" data-id="${g.grouped_light}" data-key="gb-${g.id}" aria-label="Helligkeit ${esc(g.name)}" aria-valuetext="${g.on ? `${value} %` : "aus"}">` : ""}
  </article>`;
}

function sceneButton(s) {
  const note = s.active ? "Aktiv" : s.schedule_scene ? "Für einen Zeitplan" : "";
  return `<button type="button" class="scene ${s.active ? "is-active" : ""}" data-act="recall-scene" data-id="${s.id}" data-key="sc-${s.id}" data-paint="scene:${s.id}" aria-pressed="${s.active}" ${S.busy.has("sc-" + s.id) ? 'aria-busy="true"' : ""}>
    <span class="scene-swatch" aria-hidden="true"></span>
    <span class="scene-text"><span class="scene-name">${esc(s.name)}</span>${note ? `<span class="scene-note">${note}</span>` : ""}</span>
  </button>`;
}

function lightStatus(l) {
  if (!l.reachable) return "Nicht erreichbar";
  if (!l.on) return "Aus";
  const parts = [l.dimmable ? `${round(l.brightness)} %` : "An"];
  if (l.mirek) parts.push(`${toKelvin(l.mirek)} K`);
  else if (l.has_color && l.xy) parts.push("Farbe");
  return parts.join(" · ");
}

function control(label, input, output = "") {
  return `<label class="ctl"><span>${label}</span>${input}<output>${output}</output></label>`;
}

function lightRow(l) {
  const kelvin = l.mirek ? toKelvin(l.mirek) : null;
  let controls = "";
  if (l.reachable) {
    if (l.dimmable) {
      controls += control("Helligkeit",
        `<input type="range" min="1" max="100" step="1" value="${clamp(round(l.brightness), 1, 100)}" data-act="light-bri" data-id="${l.id}" data-key="lb-${l.id}" aria-label="Helligkeit ${esc(l.name)}">`,
        `${round(l.brightness)} %`);
    }
    if (l.ct) {
      const lo = toKelvin(l.ct.max), hi = toKelvin(l.ct.min);
      controls += control("Weißton",
        `<input type="range" class="ct" min="${lo}" max="${hi}" step="50" value="${kelvin ?? 2700}" data-act="light-ct" data-id="${l.id}" data-key="lc-${l.id}" aria-label="Weißton ${esc(l.name)} in Kelvin">`,
        kelvin ? `${kelvin} K` : "–");
    }
    if (l.has_color) {
      controls += control("Farbe",
        `<input type="color" value="${hex(lightRgb(l))}" data-act="light-color" data-id="${l.id}" data-key="lx-${l.id}" aria-label="Farbe ${esc(l.name)}">`);
    }
  }
  return `<li class="light ${l.on ? "is-on" : "is-off"} ${l.reachable ? "" : "is-offline"}" data-paint="light:${l.id}">
    <div class="light-top">
      <span class="light-swatch" aria-hidden="true"></span>
      <div class="light-name">
        <strong>${esc(l.name)}</strong>
        ${l.reachable ? `<span class="meta" data-status>${esc(lightStatus(l))}</span>` : `<span class="badge">${icon("alert")}Nicht erreichbar. Strom oder Wandschalter prüfen.</span>`}
      </div>
      ${switchHtml({ act: "light-toggle", id: l.id, checked: l.on && l.reachable, label: `${l.name} ein- oder ausschalten`, key: `lt-${l.id}`, disabled: !l.reachable })}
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
      <p class="meta">${g.type === "zone" ? "Zone" : "Raum"} · ${plural(lights.length, "Licht", "Lichter")}</p>
    </div></div>
    <h3 class="section-title">Szenen</h3>
    ${scenes.length ? `<div class="scenes">${scenes.map(sceneButton).join("")}</div>`
      : `<p class="meta">Für ${g.type === "zone" ? "diese Zone" : "diesen Raum"} gibt es noch keine Szenen. Szenen legst du in der Hue-App an.</p>`}
    <h3 class="section-title section-gap">Lichter</h3>
    ${lights.length ? `<ul class="lights">${lights.map(lightRow).join("")}</ul>` : `<p class="meta">Keine Lichter zugeordnet.</p>`}`;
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
  const sub = !m.lights.length ? "Noch keine Lichter mit der Bridge verbunden."
    : on ? `${on} von ${plural(reachable.length, "Licht", "Lichtern")} an` : "Alle Lichter aus";
  const toggle = m.home.grouped_light && m.lights.length
    ? `<button type="button" class="btn" data-act="home-toggle" data-key="home-toggle">${on ? "Alle ausschalten" : "Alle einschalten"}</button>` : "";

  if (!m.groups.length) {
    return `<header class="page-head"><div><h1>Zuhause</h1><p class="sub">${esc(sub)}</p></div>${toggle}</header>
      ${emptyState("Noch keine Räume", "Räume und Zonen legst du in der Hue-App an. Sie erscheinen danach hier.")}`;
  }
  return `<header class="page-head"><div><h1>Zuhause</h1><p class="sub num">${esc(sub)}</p></div>${toggle}</header>
    <div class="home-grid">
      <div>
        <h2 class="section-title">Räume</h2>
        <div class="rooms">${rooms.map(roomCard).join("") || `<p class="meta">Keine Räume.</p>`}</div>
        ${zones.length ? `<h2 class="section-title">Zonen</h2><div class="rooms">${zones.map(roomCard).join("")}</div>` : ""}
      </div>
      <section class="detail" id="detail" aria-labelledby="detail-title">${roomDetail(groupById(S.room))}</section>
    </div>
    ${homeScenes.length ? `<section class="section-gap" aria-labelledby="home-scenes"><h2 class="section-title" id="home-scenes">Szenen für alle Lichter</h2><div class="scenes">${homeScenes.map(sceneButton).join("")}</div></section>` : ""}`;
}

/* Automations ----------------------------------------------------------------------- */

function fmtTime(t) {
  if (!t) return "";
  if (/^\d\d:\d\d$/.test(t)) return t;
  return t.replace("sunset", "Sonnenuntergang").replace("sunrise", "Sonnenaufgang").replace(/min$/, " Min.");
}

function fmtDays(days) {
  if (!Array.isArray(days)) return "Einmalig";
  const set = new Set(days);
  if (set.size === 7) return "Täglich";
  if (set.size === 5 && DAYS.slice(0, 5).every((d) => set.has(d))) return "Werktags";
  if (set.size === 2 && set.has("saturday") && set.has("sunday")) return "Am Wochenende";
  return DAYS.filter((d) => set.has(d)).map((d) => DAY_SHORT[DAYS.indexOf(d)]).join(", ");
}

function fmtWhat(w) {
  if (w.startsWith("scene ")) return `Szene „${w.slice(6)}“`;
  return w.replace(/: on\b/, ": an").replace(/: off\b/, ": aus");
}

function automationItem(a) {
  const where = (a.where || []).map((w) => (w === "All lights" ? "Alle Lichter" : w));
  const parts = a.start ? [fmtDays(a.days), ...where, ...(a.what || []).map(fmtWhat)] : [];
  if (a.randomize_minutes) parts.push(`bis zu ${a.randomize_minutes} Min. zufällig verschoben`);
  const tag = a.schedule ? "Zeitplan" : /ai/i.test(a.type || "") ? "KI-Automation der Hue-App" : (a.type || "Automation");
  const time = a.start
    ? `<div class="auto-time">${esc(fmtTime(a.start))}${a.end ? `<span>bis ${esc(fmtTime(a.end))}</span>` : ""}</div>`
    : `<div class="auto-time is-unknown">Zeit nur in der Hue-App</div>`;
  const confirm = S.confirm === a.id ? `<div class="confirm" role="group" aria-label="Löschen bestätigen">
      <p>„${esc(a.name)}“ endgültig löschen? Die Automation verschwindet auch aus der Hue-App.</p>
      <button type="button" class="btn btn-danger btn-sm" data-act="auto-delete-yes" data-id="${a.id}" data-key="del-yes-${a.id}">Löschen</button>
      <button type="button" class="btn btn-quiet btn-sm" data-act="confirm-cancel" data-key="del-no-${a.id}">Abbrechen</button>
    </div>` : "";
  return `<li class="auto ${a.enabled ? "" : "is-disabled"}">
    ${time}
    <div class="auto-text">
      <h3>${esc(a.name || "Ohne Namen")}</h3>
      ${parts.length ? `<p class="meta">${esc(parts.join(" · "))}</p>` : `<p class="meta">Die Bridge gibt die Details dieser Automation nicht heraus.</p>`}
      ${a.last_error ? `<span class="badge">${icon("alert")}Fehler auf der Bridge</span>` : ""}
      <span class="tag">${esc(tag)}</span>
    </div>
    <div class="auto-actions">
      ${switchHtml({ act: "auto-enabled", id: a.id, checked: !!a.enabled, label: `${a.name} aktivieren`, key: `ae-${a.id}` })}
      <button type="button" class="btn btn-quiet is-danger btn-sm" data-act="auto-delete" data-id="${a.id}" data-key="del-${a.id}">Löschen</button>
    </div>
    ${confirm}
  </li>`;
}

function scheduleForm(m) {
  const f = S.form;
  const targets = [{ id: "all", name: "Alle Lichter", sceneGroup: m.home.id }]
    .concat(m.groups.map((g) => ({ id: g.id, name: `${g.name}${g.type === "zone" ? " (Zone)" : ""}`, sceneGroup: g.id })));
  if (!targets.some((t) => t.id === f.target)) f.target = "all";
  const target = targets.find((t) => t.id === f.target);
  const scenes = m.scenes.filter((s) => s.group === target.sceneGroup);
  if (f.mode === "scene" && !scenes.some((s) => s.id === f.scene)) f.scene = scenes[0]?.id || "";
  const busy = S.busy.has("create");
  const dayChips = DAYS.map((d, i) => `<label class="chip"><input type="checkbox" data-field="day" value="${d}" data-key="day-${d}" ${f.days.includes(d) ? "checked" : ""}><span>${DAY_SHORT[i]}</span></label>`).join("");
  const light = f.mode === "on"
    ? `<div class="field"><span class="field-label" id="f-bri-l">Helligkeit</span>
        <div class="range-field"><input type="range" min="1" max="100" step="1" value="${f.brightness}" data-field="brightness" data-key="f-bri" aria-labelledby="f-bri-l"><output class="num">${f.brightness} %</output></div></div>
       <div class="field"><span class="field-label" id="f-k-l">Weißton</span>
        <div class="range-field"><input type="range" class="ct" min="2000" max="6500" step="50" value="${f.kelvin}" data-field="kelvin" data-key="f-k" aria-labelledby="f-k-l"><output class="num">${f.kelvin} K</output></div></div>`
    : scenes.length
      ? `<label class="field"><span class="field-label">Szene</span><select class="input" data-field="scene" data-key="f-scene">${scenes.map((s) => `<option value="${s.id}" ${s.id === f.scene ? "selected" : ""}>${esc(s.name)}</option>`).join("")}</select></label>`
      : `<p class="hint">Für „${esc(target.name)}“ gibt es keine Szene. Wähle Weißlicht oder lege die Szene in der Hue-App an.</p>`;

  return `<h2 id="new-title">Neuer Zeitplan</h2>
    <p class="meta">Erscheint danach in der Hue-App unter Automationen.</p>
    <form id="schedule-form" novalidate>
      <label class="field"><span class="field-label">Name</span>
        <input class="input" type="text" maxlength="32" required placeholder="z. B. Abendlicht" value="${esc(f.name)}" data-field="name" data-key="f-name" autocomplete="off"></label>
      <label class="field"><span class="field-label">Licht für</span>
        <select class="input" data-field="target" data-key="f-target">${targets.map((t) => `<option value="${t.id}" ${t.id === f.target ? "selected" : ""}>${esc(t.name)}</option>`).join("")}</select></label>
      <div class="field-row">
        <label class="field"><span class="field-label">Beginn</span>
          <input class="input" type="time" required value="${esc(f.start)}" data-field="start" data-key="f-start"></label>
        <div class="field"><label class="field-label with-check"><input type="checkbox" data-field="useEnd" data-key="f-useend" ${f.useEnd ? "checked" : ""}>Ende</label>
          <input class="input" type="time" aria-label="Ende" value="${esc(f.end)}" data-field="end" data-key="f-end" ${f.useEnd ? "" : "disabled"}></div>
      </div>
      <fieldset class="field"><legend>Tage</legend>
        <div class="chips">${dayChips}</div>
        <div class="quick">
          <button type="button" class="btn btn-quiet btn-sm" data-act="quick-days" data-days="all" data-key="q-all">Täglich</button>
          <button type="button" class="btn btn-quiet btn-sm" data-act="quick-days" data-days="weekdays" data-key="q-wd">Werktags</button>
          <button type="button" class="btn btn-quiet btn-sm" data-act="quick-days" data-days="weekend" data-key="q-we">Wochenende</button>
        </div>
        ${f.days.length ? "" : `<p class="hint">Ohne Tag läuft der Zeitplan einmal, beim nächsten Erreichen der Startzeit.</p>`}
      </fieldset>
      <fieldset class="field"><legend>Licht</legend>
        <div class="segmented">
          <label><input type="radio" name="mode" value="on" data-field="mode" data-key="f-mode-on" ${f.mode === "on" ? "checked" : ""}><span>Weißlicht</span></label>
          <label><input type="radio" name="mode" value="scene" data-field="mode" data-key="f-mode-scene" ${f.mode === "scene" ? "checked" : ""}><span>Szene</span></label>
        </div>
      </fieldset>
      ${light}
      <label class="field"><span class="field-label">Zeiten zufällig verschieben</span>
        <select class="input" data-field="randomize" data-key="f-rand">
          ${[[0, "Nein"], [15, "Um bis zu 15 Minuten"], [30, "Um bis zu 30 Minuten"], [60, "Um bis zu 60 Minuten"]].map(([v, t]) => `<option value="${v}" ${f.randomize === v ? "selected" : ""}>${t}</option>`).join("")}
        </select>
        <span class="hint">Lässt das Zuhause bewohnt wirken, wenn niemand da ist.</span></label>
      ${S.formError ? `<p class="form-error" role="alert">${esc(S.formError)}</p>` : ""}
      <div class="form-actions"><button type="submit" class="btn btn-primary" data-key="f-submit" ${busy ? 'disabled aria-busy="true"' : ""}>${icon("plus")}${busy ? "Wird angelegt …" : "Zeitplan anlegen"}</button></div>
    </form>`;
}

function viewAutomations(m) {
  const list = m.automations.length
    ? `<ul class="list">${m.automations.map(automationItem).join("")}</ul>`
    : emptyState("Noch keine Automationen", "Lege daneben deinen ersten Zeitplan an. Er erscheint danach auch in der Hue-App.");
  return `<header class="page-head"><div><h1>Automationen</h1>
      <p class="sub">Zeitpläne laufen auf der Bridge, auch wenn dein Mac aus ist.</p></div></header>
    <div class="auto-grid">
      <section aria-label="Vorhandene Automationen">${list}</section>
      <aside class="form-panel" aria-labelledby="new-title">${scheduleForm(m)}</aside>
    </div>`;
}

/* Bridge ------------------------------------------------------------------------------ */

function viewBridge(m) {
  const b = m.bridge || {};
  let local = "–";
  if (b.time_zone) {
    try { local = new Intl.DateTimeFormat("de-DE", { timeZone: b.time_zone, dateStyle: "medium", timeStyle: "short" }).format(new Date()); } catch { /* unknown zone */ }
  }
  const fact = (label, value) => `<div class="fact"><dt>${label}</dt><dd>${esc(value ?? "–")}</dd></div>`;
  const offline = m.lights.filter((l) => !l.reachable).length;
  const count = (n, label) => `<div><strong>${n}</strong><span>${label}</span></div>`;
  return `<header class="page-head"><div><h1>Bridge</h1>
      <p class="sub">${esc(b.name || "Hue Bridge")} · ${S.data.mode === "demo" ? "Demo-Daten, keine echte Bridge" : "verbunden über die Hue Cloud"}</p></div></header>
    <dl class="facts list">
      ${fact("Name", b.name)}
      ${fact("Modell", [b.product, b.model && `(${b.model})`].filter(Boolean).join(" "))}
      ${fact("Software", b.software)}
      ${fact("API-Version", b.api_version)}
      ${fact("Zeitzone", b.time_zone)}
      ${fact("Uhrzeit dort", local)}
      ${fact("Bridge-ID", b.bridge_id)}
      ${fact("Zigbee-Kanal", b.zigbee_channel)}
      ${fact("Verbindung", S.data.mode === "demo" ? "Demo-Modus" : "Hue Cloud (Remote API)")}
    </dl>
    <h2 class="section-title section-gap">Im System</h2>
    <div class="inventory">
      ${count(m.lights.length, "Lichter")}
      ${count(m.groups.filter((g) => g.type === "room").length, "Räume")}
      ${count(m.groups.filter((g) => g.type === "zone").length, "Zonen")}
      ${count(m.scenes.length, "Szenen")}
      ${count(m.automations.length, "Automationen")}
      ${offline ? count(offline, "nicht erreichbar") : ""}
    </div>`;
}

/* Access -------------------------------------------------------------------------------- */

function maskId(id) {
  return id.length > 12 ? `${id.slice(0, 6)} … ${id.slice(-4)}` : id;
}

function viewAccess() {
  const a = S.data.access || {};
  const demo = S.data.mode === "demo";
  const cid = S.access.client_id ?? a.client_id ?? "";
  const canLogin = !!a.client_id && a.client_secret_set && a.callback_port_ok && !demo;
  const row = (label, value, ok, note = "") => `<li class="status-row">
      <span class="status-dot ${ok ? "is-ok" : "is-missing"}" aria-hidden="true"></span>
      <div><strong>${label}</strong>${note ? `<span class="meta">${note}</span>` : ""}</div>
      <span class="status-value">${esc(value)}</span></li>`;
  const notices = [];
  if (demo) notices.push(`<div class="notice">${icon("alert")}<p>Demo-Modus: Alle Werte sind erfunden. Änderungen hier betreffen keine echten Dateien und keine echte Bridge.</p></div>`);
  if (!a.callback_port_ok) notices.push(`<div class="notice is-error">${icon("alert")}<p>Die Oberfläche läuft auf Port ${a.port}. Die Hue-Anmeldung funktioniert nur auf Port 8765, weil die Callback-URL in deiner Entwickler-App so eingetragen ist. Starte sie ohne <code>--port</code>.</p></div>`);
  const last = a.last_login;
  if (last && Date.now() / 1000 - last.at < 900) {
    notices.push(`<div class="notice ${last.ok ? "is-ok" : "is-error"}" role="status">${icon(last.ok ? "key" : "alert")}<p>${esc(last.message)}</p></div>`);
  }
  const confirm = S.confirm === "disconnect" ? `<div class="confirm" role="group" aria-label="Abmelden bestätigen">
      <p>Claude und diese Oberfläche verlieren den Zugriff auf deine Lichter, bis du dich neu anmeldest. Deine Entwickler-App bleibt gespeichert.</p>
      <button type="button" class="btn btn-danger btn-sm" data-act="disconnect-yes" data-key="dc-yes">Abmelden</button>
      <button type="button" class="btn btn-quiet btn-sm" data-act="confirm-cancel" data-key="dc-no">Abbrechen</button></div>` : "";
  const expires = a.access_token_expires_at ? dateFmt.format(new Date(a.access_token_expires_at * 1000)) : "–";

  return `<header class="page-head"><div><h1>Zugang</h1>
      <p class="sub">Die Verbindung zur Hue Cloud, die auch Claude nutzt. Secret und Tokens bleiben auf deinem Mac und werden hier nie angezeigt.</p></div></header>
    ${notices.length ? `<div class="stack banner">${notices.join("")}</div>` : ""}
    <div class="access-grid">
      <section aria-labelledby="status-title">
        <h2 class="section-title" id="status-title">Status</h2>
        <ul class="list">
          ${row("Entwickler-App", a.client_id ? maskId(a.client_id) : "Nicht eingetragen", !!a.client_id, "Client ID")}
          ${row("Client Secret", a.client_secret_set ? "Gespeichert" : "Fehlt", !!a.client_secret_set)}
          ${row("Hue-Konto", a.signed_in ? "Angemeldet" : "Nicht angemeldet", !!a.signed_in)}
          ${row("Bridge", a.paired ? "Gekoppelt" : "Nicht gekoppelt", !!a.paired)}
          ${a.signed_in ? row("Zugriff gültig bis", expires, true, "Verlängert sich automatisch") : ""}
        </ul>
        <div class="panel section-gap">
          <h2>Anmeldung</h2>
          <p class="meta">Öffnet die Anmeldeseite von Hue. Danach koppelt sich die Bridge über die Cloud, ohne Knopfdruck an der Bridge.</p>
          <div class="form-actions section-gap">
            <button type="button" class="btn btn-primary" data-act="login" data-key="login" ${canLogin ? "" : "disabled"}>${a.signed_in ? "Neu anmelden" : "Bei Hue anmelden"}</button>
            ${a.signed_in ? `<button type="button" class="btn btn-quiet is-danger" data-act="disconnect" data-key="dc">Abmelden</button>` : ""}
          </div>
          ${!canLogin && !demo && a.callback_port_ok ? `<p class="hint section-gap">Trage zuerst Client ID und Client Secret ein.</p>` : ""}
          ${confirm}
        </div>
      </section>
      <section class="panel" aria-labelledby="app-title">
        <h2 id="app-title">Entwickler-App</h2>
        <p class="meta">Client ID und Client Secret stammen aus deiner App im Hue-Entwicklerportal.</p>
        <ol class="steps">
          <li>Im <a href="https://developers.meethue.com/my-apps/" target="_blank" rel="noopener noreferrer">Hue-Entwicklerportal</a> anmelden und unter „Remote Hue API appids“ eine App anlegen.</li>
          <li>Als Callback-URL genau diese Adresse eintragen:
            <div class="copy-field"><input class="input mono" readonly value="${esc(a.callback_url || "")}" aria-label="Callback-URL" data-key="cb">
            <button type="button" class="btn btn-sm" data-act="copy" data-copy="${esc(a.callback_url || "")}" data-key="cb-copy">${icon("copy")}Kopieren</button></div></li>
          <li>Client ID und Client Secret hier speichern, dann „Bei Hue anmelden“.</li>
        </ol>
        <form id="app-form" class="section-gap" novalidate autocomplete="off">
          <label class="field"><span class="field-label">Client ID</span>
            <input class="input mono" type="text" value="${esc(cid)}" data-access="client_id" data-key="a-id" spellcheck="false" autocapitalize="off" required></label>
          <label class="field"><span class="field-label">Client Secret</span>
            <input class="input mono" type="password" value="${esc(S.access.client_secret)}" data-access="client_secret" data-key="a-secret" autocomplete="new-password" spellcheck="false"
              placeholder="${a.client_secret_set ? "Gespeichert. Leer lassen, um es zu behalten" : "Aus dem Entwicklerportal"}"></label>
          ${S.access.error ? `<p class="form-error" role="alert">${esc(S.access.error)}</p>` : ""}
          <div class="form-actions"><button type="submit" class="btn" data-key="a-save" ${S.busy.has("access") ? "disabled" : ""}>Speichern</button></div>
        </form>
      </section>
    </div>`;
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

function paintGroup(el, g) {
  if (!g) return;
  const c = cardColors(g);
  el.classList.toggle("is-on", !!c);
  el.classList.toggle("is-off", !c);
  const props = ["--card", "--card-2", "--card-ink", "--card-ink-2", "--card-glow"];
  if (!c) props.forEach((p) => el.style.removeProperty(p));
  else {
    el.style.setProperty("--card", rgb(c.c1));
    el.style.setProperty("--card-2", rgb(c.c2));
    el.style.setProperty("--card-ink", rgb(c.ink));
    el.style.setProperty("--card-ink-2", c.ink2);
    el.style.setProperty("--card-glow", c.glow);
  }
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
    sw.style.setProperty("--sw", rgb(mix(GROUND, c, 0.35 + 0.65 * (l.brightness / 100))));
    sw.style.setProperty("--sw-glow", rgb(c, 0.25 + 0.5 * (l.brightness / 100)));
  } else {
    sw.style.removeProperty("--sw");
    sw.style.removeProperty("--sw-glow");
  }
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
  const c1 = lightRgb(on[0]), c2 = lightRgb(on[1] || on[0]);
  const avg = on.reduce((s, l) => s + l.brightness, 0) / on.length;
  const a = (0.09 + 0.15 * (avg / 100)).toFixed(3);
  ambientEl.style.background = `radial-gradient(42% 55% at 30% 18%, ${rgb(c1, a)}, transparent 70%), radial-gradient(38% 50% at 78% 10%, ${rgb(c2, (a * 0.8).toFixed(3))}, transparent 70%)`;
  ambientEl.classList.add("is-lit");
}

function updateNav() {
  for (const a of document.querySelectorAll(".nav a")) {
    if (a.dataset.view === S.view) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const titles = { home: "Zuhause", automations: "Automationen", bridge: "Bridge", access: "Zugang" };
  document.title = `${titles[S.view]} · Philips Hue für Claude`;
}

function updateSync() {
  let state = "ok", text;
  if (!S.data) { state = "busy"; text = "Wird geladen …"; }
  else if (S.pending) { state = "busy"; text = "Wird übertragen …"; }
  else if (S.error) { state = "error"; text = "Keine Verbindung zur Hue Cloud"; }
  else if (!S.data.ready) { state = "error"; text = "Nicht angemeldet"; }
  else if (S.data.mode === "demo") { state = "demo"; text = "Demo-Daten (erfunden)"; }
  else text = `Aktualisiert ${S.syncedAt ? timeFmt.format(S.syncedAt) : ""}`;
  syncEl.dataset.state = state;
  syncEl.textContent = text;
}

let toastTimer = null;
function toast(message, error = false) {
  toastEl.textContent = message;
  toastEl.classList.toggle("is-error", error);
  toastEl.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("is-visible"), error ? 6500 : 3200);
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

async function createSchedule() {
  const f = S.form;
  if (!f.name.trim()) { S.formError = "Gib dem Zeitplan einen Namen."; render(); return; }
  if (f.useEnd && f.end === f.start) { S.formError = "Beginn und Ende müssen sich unterscheiden."; render(); return; }
  const body = { name: f.name.trim(), target: f.target, start_time: f.start, end_time: f.useEnd ? f.end : null, days: f.days, randomize_minutes: f.randomize };
  if (f.mode === "scene") {
    if (!f.scene) { S.formError = "Wähle eine Szene oder Weißlicht."; render(); return; }
    Object.assign(body, { action: "scene", scene: f.scene });
  } else Object.assign(body, { action: "on", brightness: f.brightness, kelvin: f.kelvin });
  S.formError = null;
  S.busy.add("create");
  render();
  try {
    await send("POST", "/api/automations", body);
    toast(S.data?.mode === "demo" ? `Zeitplan „${body.name}“ im Demo-Modus angelegt.` : `Zeitplan „${body.name}“ angelegt. Er erscheint jetzt auch in der Hue-App.`);
    S.form = { ...defaultForm(), target: f.target };
    scheduleRefresh(100);
  } catch (err) {
    S.formError = err.message;
  } finally {
    S.busy.delete("create");
    render();
  }
}

async function saveAccess() {
  const a = S.data.access || {};
  const cid = (S.access.client_id ?? a.client_id ?? "").trim();
  const secret = S.access.client_secret.trim();
  if (!cid) { S.access.error = "Gib die Client ID ein."; render(); return; }
  if (!secret && !a.client_secret_set) { S.access.error = "Gib das Client Secret ein."; render(); return; }
  S.access.error = null;
  S.busy.add("access");
  render();
  try {
    const r = await api("PUT", "/api/access/app", { client_id: cid, client_secret: secret || null });
    S.access = { client_id: null, client_secret: "", error: null };
    toast(r.relogin ? "Gespeichert. Die Client ID hat sich geändert, bitte melde dich neu an." : "Entwickler-App gespeichert.");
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
  if (!el || el.matches("input")) return;
  const id = el.dataset.id;
  switch (el.dataset.act) {
    case "select-room":
      S.room = id;
      render();
      if (window.matchMedia("(max-width: 960px)").matches) document.getElementById("detail")?.scrollIntoView({ behavior: "smooth", block: "start" });
      break;
    case "recall-scene": {
      const s = sceneById(id);
      if (!s) break;
      for (const g of S.model.groups) if (g.scenes.includes(id)) for (const sid of g.scenes) { const o = sceneById(sid); if (o) o.active = sid === id; }
      s.active = true;
      render();
      quietly(send("POST", `/api/scenes/${id}/recall`, {}, "sc-" + id).then(() => toast(`Szene „${s.name}“ aktiviert.`)));
      break;
    }
    case "home-toggle": {
      const on = S.model.lights.some((l) => l.on && l.reachable);
      setGroup(S.model.home.grouped_light, { on: !on }, "home");
      render();
      break;
    }
    case "auto-delete":
      S.confirm = id;
      render();
      main.querySelector(`[data-key="del-yes-${CSS.escape(id)}"]`)?.focus();
      break;
    case "auto-delete-yes": {
      const a = S.model.automations.find((x) => x.id === id);
      S.confirm = null;
      S.model.automations = S.model.automations.filter((x) => x.id !== id);
      render();
      quietly(send("DELETE", `/api/automations/${id}`).then(() => toast(`„${a?.name || "Automation"}“ gelöscht.`)));
      break;
    }
    case "confirm-cancel":
      S.confirm = null;
      render();
      break;
    case "quick-days": {
      const sets = { all: DAYS, weekdays: DAYS.slice(0, 5), weekend: DAYS.slice(5) };
      S.form.days = [...sets[el.dataset.days]];
      render();
      break;
    }
    case "copy":
      try { await navigator.clipboard.writeText(el.dataset.copy); toast("Callback-URL kopiert."); }
      catch { toast("Kopieren ging nicht. Markiere die Adresse und kopiere sie von Hand.", true); }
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
      render();
      main.querySelector('[data-key="dc-yes"]')?.focus();
      break;
    case "disconnect-yes":
      S.confirm = null;
      try { await api("POST", "/api/access/disconnect"); toast("Abgemeldet."); } catch (err) { toast(err.message, true); }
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
      el.setAttribute("aria-valuetext", `${v} %`);
      throttled("g" + gl, () => quietly(send("PUT", `/api/groups/${gl}`, { brightness: v })));
      return;
    }
    case "light-bri": {
      applyLightLocal(el.dataset.id, { brightness: v });
      paint();
      el.closest(".ctl").querySelector("output").textContent = `${v} %`;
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
    else if (field === "brightness") { f.brightness = v; el.nextElementSibling.textContent = `${v} %`; }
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
      quietly(send("PUT", `/api/automations/${id}`, { enabled: el.checked }).then(() =>
        toast(`„${a?.name || "Automation"}“ ${el.checked ? "aktiviert" : "pausiert"}.`)));
      return;
    }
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

main.addEventListener("submit", (e) => {
  e.preventDefault();
  if (e.target.id === "schedule-form") createSchedule();
  else if (e.target.id === "app-form") saveAccess();
});

main.addEventListener("pointerdown", (e) => { if (e.target.matches('input[type="range"]')) S.dragging = true; });
window.addEventListener("pointerup", () => {
  if (!S.dragging) return;
  S.dragging = false;
  if (S.renderPending) setTimeout(requestRender, 0);
});
main.addEventListener("focusout", () => {
  setTimeout(() => { if (S.renderPending && !isEditing() && !S.dragging) render(); }, 0);
});

function route() {
  const view = VIEW_BY_HASH[location.hash.slice(1)] || "home";
  const changed = view !== S.view;
  S.view = view;
  S.confirm = null;
  if (S.data) render();
  else updateNav();
  if (changed) { main.focus({ preventScroll: true }); window.scrollTo({ top: 0 }); }
}
window.addEventListener("hashchange", route);

route();
refresh();
