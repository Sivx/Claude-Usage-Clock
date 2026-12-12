const { execFile } = require("node:child_process");

// Claude Code stores its OAuth login in the macOS keychain. Re-read every poll
// so we pick up tokens that Claude Code has refreshed.
function readToken() {
  return new Promise((resolve, reject) => {
    execFile("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { timeout: 15_000 }, (err, out) => {
      if (err) return reject(new Error(err.killed ? "Keychain read timed out" : "Not logged in to Claude Code"));
      try {
        const c = JSON.parse(out);
        const token = c.claudeAiOauth?.accessToken ?? c.accessToken;
        if (!token) throw 0;
        resolve(token);
      } catch { reject(new Error("Couldn't parse credentials")); }
    });
  });
}

// The endpoint is undocumented and its shape drifts, so normalise whatever we get
// into { utilization: 0-100, resets_at: ISO string } per window. Returns null if
// the window is missing or unreadable.
function num(v) {
  const n = typeof v === "string" ? parseFloat(v) : v;
  return Number.isFinite(n) ? n : null;
}
function isoTime(v) {
  if (v == null || v === "") return null;
  // Accept ISO strings, epoch seconds or epoch milliseconds.
  const n = num(v);
  const t = n != null && !/[-T:]/.test(String(v)) ? new Date(n < 1e12 ? n * 1000 : n) : new Date(v);
  return isNaN(t) ? null : t.toISOString();
}
function normWindow(w) {
  if (!w || typeof w !== "object") return null;
  let used = num(w.utilization ?? w.percent ?? w.percent_used ?? w.used_percent);
  if (used == null && num(w.remaining_percent) != null) used = 100 - num(w.remaining_percent);
  const resets_at = isoTime(w.resets_at ?? w.reset_at ?? w.resetsAt ?? w.resets);
  if (used == null && !resets_at) return null;
  return { utilization: Math.min(100, Math.max(0, used ?? 0)), resets_at };
}
function parseUsage(j) {
  const limits = Array.isArray(j?.limits) ? j.limits : [];
  const pick = (re) => limits.find((l) => re.test(`${l?.kind ?? ""} ${l?.group ?? ""}`) && !l?.scope);
  const session = normWindow(j?.five_hour) ?? normWindow(pick(/session|five_hour|5h/i));
  const weekly = normWindow(j?.seven_day) ?? normWindow(pick(/weekly_all|^weekly|seven_day/i));
  if (!session && !weekly) throw new Error("Unrecognised usage format");
  return { session, weekly };
}

async function fetchUsage() {
  const token = await readToken();
  // Without a timeout a stalled request (e.g. across sleep/wake) never settles and
  // polling silently stops for good.
  const res = await fetch("https://api.anthropic.com/api/oauth/usage", {
    headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
    signal: AbortSignal.timeout(20_000),
  }).catch((e) => { throw new Error(e.name === "TimeoutError" ? "Request timed out" : "Network error"); });
  if (res.status === 401) throw new Error("Token expired — open Claude Code");
  if (res.status === 429) throw Object.assign(new Error("Rate limited"), { rateLimited: true });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseUsage(await res.json());
}

module.exports = { fetchUsage, parseUsage, num, isoTime };
