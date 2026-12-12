// Antigravity has no public quota API. Three ways in, tried in order:
//  0. CLI: `agy -p /usage` prints exactly what Antigravity's own /usage shows, including
//     quota groups (e.g. Gemini on accounts served by Google's "AICode" backend) that the
//     cloud summary below leaves out. It also keeps agy's login fresh. Takes ~2s.
//  1. Cloud: the Antigravity login (shared by the `agy` CLI and the app) sits in the macOS
//     keychain. Its access token can ask Google's Code Assist service for the quota summary.
//     Antigravity refreshes that token while it runs, so this works without anything open
//     until the token expires (about an hour after Antigravity was last running).
//  2. Local: the Antigravity desktop app runs a "language server" that the IDE queries over
//     Connect RPC on 127.0.0.1. We find that process, take its CSRF token and port from its
//     command line, and ask it. (The `agy` CLI runs its server in-process and keeps the token
//     to itself, so this only works with the desktop app.)
const { execFile } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const http = require("node:http");

const SERVICE = "/exa.language_server_pb.LanguageServerService/";
const SESSION_MIN = 300, WEEK_MIN = 10080;
const METADATA = { metadata: { ideName: "antigravity", extensionName: "antigravity", locale: "en", ideVersion: "unknown" } };

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 10_000, maxBuffer: 8 << 20 }, (err, out) => resolve(err && !out ? "" : String(out)));
  });
}

// Pick the Antigravity language server out of `ps` output and read its flags.
function findServer(psOutput) {
  for (const line of psOutput.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const cmd = m[2];
    if (!/language[_-]server/.test(cmd)) continue;
    if (!/--app_data_dir[= ]antigravity\b|antigravity/i.test(cmd)) continue;
    const flag = (name) => cmd.match(new RegExp(`--${name}[= ](\\S+)`))?.[1] ?? null;
    const csrf = flag("csrf_token");
    if (!csrf) continue;
    return { pid: +m[1], csrf, extPort: +flag("extension_server_port") || null, extCsrf: flag("extension_server_csrf_token") };
  }
  return null;
}

function listeningPorts(lsofOutput) {
  const ports = new Set();
  for (const m of lsofOutput.matchAll(/(?:127\.0\.0\.1|localhost|\*|\[::1\]):(\d+)\s+\(LISTEN\)/g)) ports.add(+m[1]);
  return [...ports];
}

// The local server uses a self-signed certificate, so TLS verification is off for this
// loopback-only request.
function post(url, token, body, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url), lib = u.protocol === "https:" ? https : http;
    const data = JSON.stringify(body);
    const req = lib.request(u, {
      method: "POST", rejectUnauthorized: false, timeout: timeoutMs,
      headers: { "Content-Type": "application/json", "Connect-Protocol-Version": "1",
                 "X-Codeium-Csrf-Token": token, "Content-Length": Buffer.byteLength(data) },
    }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { buf += c; });
      res.on("end", () => {
        if (res.statusCode !== 200) return reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { status: res.statusCode }));
        try { resolve(JSON.parse(buf || "{}")); } catch { reject(new Error("Bad JSON")); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

function isoTime(v) {
  if (v == null || v === "") return null;
  if (typeof v === "object") v = v.seconds ?? v.epochSeconds;
  const n = typeof v === "number" ? v : /^\d+(\.\d+)?$/.test(String(v)) ? +v : null;
  const t = n != null ? new Date(n < 1e12 ? n * 1000 : n) : new Date(v);
  return isNaN(t) ? null : t.toISOString();
}
function fraction(v) {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null;
}

// Decide whether a quota bucket is the 5-hour or the weekly one: by its name when it
// says, otherwise by how far away its reset is.
function classify(text, resetsAt, now) {
  if (/^\s*(weekly|week)\b/i.test(text)) return "weekly";
  if (/week|7d|seven/i.test(text)) return "weekly";
  if (/5h|five|hour|session/i.test(text)) return "session";
  if (!resetsAt) return "session";
  return new Date(resetsAt).getTime() - now > (SESSION_MIN + 30) * 60e3 ? "weekly" : "session";
}

// Turns any of the known response shapes into a flat list of
// { group, kind: "session"|"weekly", remaining: 0-1, resets_at, name }.
function buckets(j, now = Date.now()) {
  const out = [];
  const summary = j?.response?.groups ?? j?.groups ?? j?.quotaSummary?.groups;
  if (Array.isArray(summary)) {
    for (const g of summary) {
      for (const b of g?.buckets ?? []) {
        const rem = b?.remaining ?? b?.quotaInfo ?? b;
        // When a bucket is used up the server tends to omit the fraction entirely.
        let f = fraction(rem?.remainingFraction ?? b?.remainingFraction);
        const resets_at = isoTime(rem?.resetTime ?? b?.resetTime ?? rem?.resetsAt ?? b?.resetsAt);
        if (f == null && resets_at) f = 0;
        if (f == null) continue;
        const text = `${b.window ?? ""} ${b.bucketId ?? ""} ${b.displayName ?? ""} ${b.description ?? ""}`;
        out.push({ group: g.displayName ?? "Models", kind: classify(text, resets_at, now), remaining: f, resets_at, name: b.displayName ?? b.bucketId });
      }
    }
    if (out.length) return out;
  }
  const configs = j?.userStatus?.cascadeModelConfigData?.clientModelConfigs ?? j?.clientModelConfigs ?? j?.modelConfigs;
  for (const c of Array.isArray(configs) ? configs : []) {
    const q = c?.quotaInfo;
    if (!q) continue;
    const resets_at = isoTime(q.resetTime);
    let f = fraction(q.remainingFraction);
    if (f == null && resets_at) f = 0;
    if (f == null) continue;
    const label = c.label ?? c.modelOrAlias?.model ?? "model";
    out.push({ group: /gemini/i.test(label) ? "Gemini" : "Claude + GPT", kind: classify("", resets_at, now), remaining: f, resets_at, name: label });
  }
  return out;
}

function parseUsage(j, now = Date.now()) {
  const all = buckets(j, now);
  if (!all.length) throw new Error("No Antigravity quota in response");
  // The ring shows the most constrained bucket of each kind: that's the one that stops you.
  const lowest = (kind, list = all) => list.filter((b) => b.kind === kind)
    .sort((a, b) => a.remaining - b.remaining || String(a.resets_at).localeCompare(String(b.resets_at)))[0];
  const win = (b, mins) => !b ? null : { utilization: Math.round((1 - b.remaining) * 1000) / 10, resets_at: b.resets_at, window_minutes: mins, label: b.group };
  const session = win(lowest("session"), SESSION_MIN), weekly = win(lowest("weekly"), WEEK_MIN);
  const groups = [...new Set(all.map((b) => b.group))];
  const detail = groups.map((g) => {
    const mine = all.filter((b) => b.group === g), s = lowest("session", mine), w = lowest("weekly", mine);
    return `${g}: ` + [s && `5h ${Math.round(s.remaining * 100)}%`, w && `week ${Math.round(w.remaining * 100)}%`].filter(Boolean).join(" · ") + " left";
  });
  const us = j?.userStatus;
  const plan = us?.planStatus?.planInfo?.planName ?? us?.userTier?.name ?? j?.plan ?? null;
  return { session, weekly, plan, detail };
}

// ---- CLI (agy) --------------------------------------------------------------------------------
function findAgy() {
  const dirs = [process.env.AGY_BIN && path.dirname(process.env.AGY_BIN), path.join(os.homedir(), ".local", "bin"),
                "/opt/homebrew/bin", "/usr/local/bin", ...(process.env.PATH || "").split(path.delimiter)].filter(Boolean);
  if (process.env.AGY_BIN && fs.existsSync(process.env.AGY_BIN)) return process.env.AGY_BIN;
  for (const d of dirs) { const f = path.join(d, "agy"); if (fs.existsSync(f)) return f; }
  return null;
}
// `/usage` prints one tab-separated line per bucket: group, bucket name, "NN%", reset time.
function parseAgyUsage(text) {
  const groups = new Map();
  for (const line of String(text).split("\n")) {
    const cols = line.split("\t").map((c) => c.trim());
    if (cols.length < 3) continue;
    const pct = cols.find((c) => /^\d+(\.\d+)?%$/.test(c));
    if (!pct) continue;
    const [group, name] = cols, reset = cols.find((c) => /^\d{4}-\d\d-\d\dT/.test(c)) ?? null;
    if (!groups.has(group)) groups.set(group, { displayName: group, buckets: [] });
    groups.get(group).buckets.push({ displayName: name, remainingFraction: parseFloat(pct) / 100, resetTime: reset });
  }
  return { groups: [...groups.values()] };
}
function fetchAgy(agy) {
  // Run somewhere neutral (agy records the workspace), and log to one file that each run overwrites.
  const dir = path.join(os.tmpdir(), "usage-clock-agy");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return new Promise((resolve, reject) => {
    execFile(agy, ["-p", "/usage", "--print-timeout", "40s", "--log-file", path.join(dir, "agy.log")],
      { cwd: dir, timeout: 50_000, maxBuffer: 1 << 20 }, (err, out) => {
        if (err && !out) return reject(new Error(err.killed ? "agy /usage timed out" : "agy /usage failed"));
        try { resolve(parseUsage(parseAgyUsage(out))); }
        catch { reject(new Error(/log ?in|sign ?in|auth/i.test(out) ? "Not logged in to Antigravity — run agy and sign in" : "Couldn't read agy /usage")); }
      });
  });
}

// ---- Cloud --------------------------------------------------------------------------------
const CLOUD = "https://cloudcode-pa.googleapis.com/v1internal:";
function readLogin() {
  return new Promise((resolve) => {
    execFile("security", ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], { timeout: 15_000 }, (err, out) => {
      if (err) return resolve(null);
      try {
        const raw = String(out).trim();
        const json = raw.startsWith("go-keyring-base64:") ? Buffer.from(raw.slice(18), "base64").toString() : raw;
        const t = JSON.parse(json).token;
        resolve(t?.access_token ? { token: t.access_token, expiresAt: Date.parse(t.expiry) || 0 } : null);
      } catch { resolve(null); }
    });
  });
}
async function cloudCall(method, token, body) {
  const res = await fetch(CLOUD + method, {
    method: "POST", signal: AbortSignal.timeout(20_000),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "User-Agent": "antigravity" },
    body: JSON.stringify(body),
  }).catch((e) => { throw new Error(e.name === "TimeoutError" ? "Request timed out" : "Network error"); });
  if (res.status === 401 || res.status === 403) throw Object.assign(new Error("Antigravity login expired"), { expired: true });
  if (res.status === 429) throw Object.assign(new Error("Rate limited"), { rateLimited: true });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
let account = null; // { token, project, plan } from loadCodeAssist, reused while the token is the same
async function fetchCloud(login) {
  if (account?.token !== login.token) {
    const a = await cloudCall("loadCodeAssist", login.token, { metadata: { ideType: "ANTIGRAVITY", platform: "PLATFORM_UNSPECIFIED", pluginType: "GEMINI" } });
    const project = a?.cloudaicompanionProject?.id ?? a?.cloudaicompanionProject ?? null;
    account = { token: login.token, project, plan: a?.paidTier?.name ?? a?.currentTier?.name ?? null };
  }
  const j = await cloudCall("retrieveUserQuotaSummary", login.token, account.project ? { project: account.project } : {});
  return parseUsage({ ...j, plan: account.plan });
}

// ---- Local (desktop app) ---------------------------------------------------------------------
async function fetchLocal() {
  const server = findServer(await run("ps", ["-ax", "-o", "pid=,command="]));
  if (!server) throw new Error("Antigravity isn't running — open it to see quota");
  const ports = listeningPorts(await run("lsof", ["-nP", "-a", "-iTCP", "-sTCP:LISTEN", "-p", String(server.pid)]));

  // Find the Connect port: the first listener that accepts a cheap authenticated call.
  const bases = [];
  for (const port of ports) {
    try { await post(`https://127.0.0.1:${port}${SERVICE}GetUnleashData`, server.csrf, METADATA, 2000); bases.push([`https://127.0.0.1:${port}`, server.csrf]); break; }
    catch {}
  }
  if (server.extPort) bases.push([`http://127.0.0.1:${server.extPort}`, server.extCsrf ?? server.csrf]);

  let lastErr = null;
  for (const [base, token] of bases) {
    let status = null;
    for (const rpc of ["RetrieveUserQuotaSummary", "GetUserStatus", "GetCommandModelConfigs"]) {
      try {
        const j = await post(base + SERVICE + rpc, token, METADATA);
        const usage = parseUsage(j);
        // The summary call doesn't carry the plan; pick it up from GetUserStatus if we can.
        if (!usage.plan && rpc !== "GetUserStatus") {
          try { status = status ?? await post(base + SERVICE + "GetUserStatus", token, METADATA); usage.plan = parseUsage(status).plan ?? null; } catch {}
        }
        return usage;
      } catch (e) { lastErr = e; }
    }
  }
  if (lastErr?.status === 401 || lastErr?.status === 403) throw new Error("Antigravity rejected the request — restart Antigravity");
  throw new Error(bases.length ? "Couldn't read Antigravity quota" : "Couldn't reach the Antigravity language server");
}

async function fetchUsage() {
  const agy = findAgy();
  let agyErr = null;
  if (agy) {
    try { return await fetchAgy(agy); }
    catch (e) { agyErr = e; }
  }
  const login = await readLogin();
  let cloudErr = null;
  if (login && login.expiresAt > Date.now() + 30_000) {
    try { return await fetchCloud(login); }
    catch (e) { if (e.rateLimited) throw e; cloudErr = e; }
  }
  try { return await fetchLocal(); }
  catch (localErr) {
    if (agyErr) throw agyErr;
    if (!login) throw new Error("Not logged in to Antigravity — run agy and sign in");
    if (!cloudErr || cloudErr.expired) throw new Error("Antigravity login expired — open agy or Antigravity to refresh it");
    throw cloudErr;
  }
}

module.exports = { fetchUsage, parseUsage, parseAgyUsage, findServer, listeningPorts };
if (require.main === module) {
  fetchUsage().then((u) => console.log(JSON.stringify(u, null, 2))).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
