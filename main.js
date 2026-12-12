const { app, BrowserWindow, Menu, ipcMain, powerMonitor, screen } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const PROVIDERS = require("./providers");

// The usage endpoints rate-limit, so poll gently. Countdowns tick locally in the
// renderer, so the numbers only need occasional refreshing.
const POLL_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 30 * 60_000;
const MIN_MANUAL_GAP_MS = 60_000;
const CARD_W = 210, CARD_H = 170;
// Bump when a provider changes what it reads, so readings cached by older code are dropped on start.
const CACHE_VERSION = 2;

const userFile = (name) => path.join(app.getPath("userData"), name);
const log = (msg) => { try { fs.appendFileSync(userFile("usage.log"), `${new Date().toISOString()} ${msg}\n`); } catch {} };

// ---- Settings: which clocks are shown, and how they're laid out ------------------------------
let settings = { providers: ["claude"], layout: "row" };
function loadSettings() {
  try { Object.assign(settings, JSON.parse(fs.readFileSync(userFile("settings.json"), "utf8"))); } catch {}
  settings.providers = settings.providers.filter((id) => PROVIDERS.some((p) => p.id === id));
  if (!settings.providers.length) settings.providers = ["claude"];
}
function saveSettings() { try { fs.writeFileSync(userFile("settings.json"), JSON.stringify(settings, null, 2)); } catch {} }
const shown = () => PROVIDERS.filter((p) => settings.providers.includes(p.id)); // registry order

// ---- One poller per shown provider ------------------------------------------------------------
class Poller {
  constructor(provider, send) {
    this.p = provider;
    this.send = () => send(provider.id, this.state);
    this.cacheFile = userFile(`usage-cache-${provider.id}.json`);
    this.state = { data: null, fetchedAt: 0, error: null, nextAt: 0 };
    // Last good result is cached to disk so restarts don't refetch (or blank out).
    try {
      const c = JSON.parse(fs.readFileSync(this.cacheFile, "utf8"));
      if (c.v === CACHE_VERSION) Object.assign(this.state, { data: c.data, fetchedAt: c.fetchedAt });
    } catch {}
    this.timer = null; this.backoff = POLL_MS; this.lastAttempt = 0; this.inFlight = false; this.stopped = false;
  }
  start() {
    const age = Date.now() - this.state.fetchedAt;
    if (age < POLL_MS) this.schedule(POLL_MS - age);
    else this.poll();
  }
  stop() { this.stopped = true; clearTimeout(this.timer); }
  schedule(delay) {
    if (this.stopped) return;
    // Also refresh just after a window resets, so the ring doesn't sit on stale numbers.
    for (const w of [this.state.data?.session, this.state.data?.weekly]) {
      const reset = new Date(w?.resets_at).getTime() + 30_000;
      if (reset > Date.now()) delay = Math.min(delay, reset - Date.now());
    }
    clearTimeout(this.timer);
    this.state.nextAt = Date.now() + delay;
    this.timer = setTimeout(() => this.poll(), delay);
    this.send();
  }
  async poll() {
    if (this.inFlight || this.stopped) return;
    this.inFlight = true;
    clearTimeout(this.timer);
    this.lastAttempt = Date.now();
    try {
      this.state.data = await this.p.fetchUsage();
      this.state.fetchedAt = Date.now();
      this.state.error = null;
      this.backoff = POLL_MS;
      try { fs.writeFileSync(this.cacheFile, JSON.stringify({ v: CACHE_VERSION, data: this.state.data, fetchedAt: this.state.fetchedAt })); } catch {}
      this.schedule(POLL_MS);
    } catch (e) {
      this.state.error = e.message;
      log(`${this.p.id} poll failed: ${e.message}`);
      if (e.rateLimited) this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF_MS);
      this.schedule(e.rateLimited ? this.backoff : POLL_MS);
    } finally {
      this.inFlight = false;
    }
  }
  refresh() { if (Date.now() - this.lastAttempt >= MIN_MANUAL_GAP_MS) this.poll(); }
  // Watchdog: if a poll hangs or the timer is lost (sleep, a stuck keychain/network call),
  // nothing reschedules and the data silently goes stale. Kick it when overdue.
  check() {
    const now = Date.now();
    if (now > this.state.nextAt + 2 * 60_000 && now - this.lastAttempt > 2 * 60_000) {
      log(`${this.p.id} watchdog: poll overdue by ${Math.round((now - this.state.nextAt) / 1000)}s`);
      this.poll();
    }
  }
}

function createWindow() {
  loadSettings();
  const { x, y, width } = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    width: CARD_W, height: CARD_H, x: x + width - CARD_W - 16, y: y + 40, title: "Usage Clock",
    frame: false, transparent: true, resizable: false,
    alwaysOnTop: true, hasShadow: false, skipTaskbar: true,
    // Each clock is its own iframe (card.html?p=<id>), so the preload has to run in subframes too.
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, nodeIntegration: false,
                      sandbox: true, nodeIntegrationInSubFrames: true },
  });
  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  const pollers = new Map(), frames = new Map();
  // Usage goes straight to the card's own iframe; webContents.send would only reach the shell page.
  const send = (id, state) => {
    const frame = frames.get(id);
    if (win.isDestroyed() || !frame || frame.isDestroyed?.()) return;
    try { frame.send("usage", id, state); } catch {}
  };

  // Size the window to the clocks, keeping its top-right corner where it is so it doesn't
  // wander off the edge of the screen it's pinned to.
  function layout() {
    const n = shown().length, row = settings.layout === "row";
    const [w, h] = row ? [CARD_W * n, CARD_H] : [CARD_W, CARD_H * n];
    const [bx, by] = win.getPosition(), [bw] = win.getSize();
    win.setBounds({ x: bx + bw - w, y: by, width: w, height: h });
  }
  function apply() {
    for (const [id, p] of pollers) if (!settings.providers.includes(id)) { p.stop(); pollers.delete(id); frames.delete(id); }
    layout();
    win.webContents.send("layout", { providers: shown().map(({ id, label }) => ({ id, label })), layout: settings.layout });
  }
  // A card announces itself once loaded; start (or resend) its provider's data then.
  ipcMain.on("card-ready", (e, id) => {
    const provider = PROVIDERS.find((p) => p.id === id);
    if (!provider || !settings.providers.includes(id)) return;
    frames.set(id, e.senderFrame);
    if (!pollers.has(id)) { const p = new Poller(provider, send); pollers.set(id, p); p.start(); }
    else pollers.get(id).send();
  });
  win.webContents.on("did-finish-load", apply);
  win.loadFile(path.join(__dirname, "index.html"));

  setInterval(() => { for (const p of pollers.values()) p.check(); }, 60_000);
  // Timers can stall across sleep; refresh on wake if the data is due.
  powerMonitor.on("resume", () => setTimeout(() => {
    for (const p of pollers.values()) if (Date.now() - p.state.fetchedAt >= POLL_MS) p.poll();
  }, 10_000));

  // Window dragging is done by hand so the cards can still receive swipe (wheel) events.
  let dragFrom = null;
  ipcMain.on("drag-start", () => { dragFrom = win.getPosition(); });
  ipcMain.on("drag-move", (_e, dx, dy) => {
    if (dragFrom) win.setPosition(Math.round(dragFrom[0] + dx), Math.round(dragFrom[1] + dy));
  });
  ipcMain.on("refresh", (_e, id) => pollers.get(id)?.refresh());

  // Right-click (or the ☰ button) on any clock: choose which clocks to show.
  ipcMain.on("menu", () => {
    const toggle = (id) => {
      const on = settings.providers.includes(id);
      if (on && settings.providers.length === 1) return; // keep at least one
      settings.providers = on ? settings.providers.filter((x) => x !== id) : [...settings.providers, id];
      saveSettings(); apply();
    };
    Menu.buildFromTemplate([
      { label: "Show", enabled: false },
      ...PROVIDERS.map((p) => ({ label: p.name, type: "checkbox", checked: settings.providers.includes(p.id),
                                 enabled: !(settings.providers.length === 1 && settings.providers[0] === p.id), click: () => toggle(p.id) })),
      { type: "separator" },
      { label: "Side by side", type: "radio", checked: settings.layout === "row", click: () => { settings.layout = "row"; saveSettings(); apply(); } },
      { label: "Stacked", type: "radio", checked: settings.layout === "column", click: () => { settings.layout = "column"; saveSettings(); apply(); } },
      { type: "separator" },
      { label: "Refresh all", click: () => { for (const p of pollers.values()) p.refresh(); } },
      { label: "Quit", click: () => app.quit() },
    ]).popup({ window: win });
  });
}

if (process.platform === "darwin") app.dock?.hide();
app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
ipcMain.on("quit", () => app.quit());
