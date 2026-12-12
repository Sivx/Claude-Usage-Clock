const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');
const path = require('node:path');
const os = require('node:os');

function normalizeWindow(window) {
  if (!window || !Number.isFinite(window.usedPercent)) return null;
  const reset = Number.isFinite(window.resetsAt) ? new Date(window.resetsAt * 1000) : null;
  return {
    utilization: Math.min(100, Math.max(0, window.usedPercent)),
    resets_at: reset && Number.isFinite(reset.getTime()) ? reset.toISOString() : null,
    window_minutes: Number.isFinite(window.windowDurationMins) && window.windowDurationMins > 0
      ? window.windowDurationMins : null,
  };
}

function parseUsage(result) {
  // Prefer the shared Codex bucket, never an arbitrary model-specific bucket.
  const bucket = result?.rateLimitsByLimitId?.codex ?? result?.rateLimits;
  const session = normalizeWindow(bucket?.primary);
  const weekly = normalizeWindow(bucket?.secondary);
  if (!session && !weekly) throw new Error('No Codex usage windows available. Run codex login with your ChatGPT account.');
  return { session, weekly, plan: bucket.planType ?? null };
}

function fetchUsage({ spawnProcess = spawn, timeoutMs = 35_000 } = {}) {
  return new Promise((resolve, reject) => {
    // Finder-launched apps may have a minimal PATH. Include common CLI locations.
    const env = { ...process.env, PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin',
      path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.npm-global', 'bin')]
      .filter(Boolean).join(path.delimiter) };
    const child = spawnProcess(process.env.CODEX_BIN || 'codex', ['app-server', '--listen', 'stdio://'],
      { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const lines = createInterface({ input: child.stdout });
    let settled = false;
    const timer = setTimeout(() => finish(new Error('Codex usage request timed out')), timeoutMs);
    function finish(error, data) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      child.stdin.end();
      child.kill();
      const forceKill = setTimeout(() => child.kill('SIGKILL'), 2000);
      forceKill.unref();
      child.once('close', () => clearTimeout(forceKill));
      error ? reject(error) : resolve(data);
    }
    function send(message) { child.stdin.write(JSON.stringify(message) + '\n'); }
    child.on('error', (error) => finish(new Error(error.code === 'ENOENT'
      ? 'Codex CLI not found. Install it or set CODEX_BIN to its full path.' : 'Could not start Codex app-server.')));
    child.stdin.on('error', () => finish(new Error('Codex app-server connection closed')));
    // Drain diagnostics without logging potentially sensitive server output.
    child.stderr.resume();
    child.on('exit', () => { if (!settled) finish(new Error('Codex app-server exited before returning usage. Check codex login status.')); });
    lines.on('line', (line) => {
      if (settled) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.id !== 1 && message.id !== 2) return;
      if (message.error) {
        const error = new Error(message.id === 1 ? 'Could not initialize Codex. Update your Codex CLI.'
          : 'Could not read usage. Check your connection and run codex login with your ChatGPT account.');
        error.rateLimited = /429|rate.?limit|too many/i.test(message.error.message || '');
        finish(error);
      } else if (message.id === 1) {
        send({ method: 'initialized', params: {} });
        send({ id: 2, method: 'account/rateLimits/read', params: {} });
      } else {
        try { finish(null, parseUsage(message.result)); } catch (error) { finish(error); }
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'usage_clock', title: 'Usage Clock', version: '1.0.0' },
      capabilities: { experimentalApi: false },
    } });
  });
}

module.exports = { fetchUsage, parseUsage };
if (require.main === module) {
  fetchUsage().then((usage) => console.log(JSON.stringify(usage, null, 2)))
    .catch((error) => { console.error(error.message); process.exitCode = 1; });
}
