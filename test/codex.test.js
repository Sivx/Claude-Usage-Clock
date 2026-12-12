const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const { parseUsage, fetchUsage } = require('../providers/codex');

const window = { usedPercent: 25, resetsAt: 1800000000, windowDurationMins: 300 };
test('prefers shared Codex limits and preserves server window lengths', () => {
  const result = parseUsage({ rateLimits: { primary: { ...window, usedPercent: 99 } },
    rateLimitsByLimitId: { codex: { primary: window, secondary: { ...window, windowDurationMins: 10080 }, planType: 'plus' } } });
  assert.equal(result.session.utilization, 25);
  assert.equal(result.session.resets_at, new Date(1800000000000).toISOString());
  assert.equal(result.weekly.window_minutes, 10080);
  assert.equal(result.plan, 'plus');
});
test('supports legacy single bucket and missing secondary windows', () => {
  assert.equal(parseUsage({ rateLimits: { primary: window } }).weekly, null);
  assert.equal(parseUsage({ rateLimits: { secondary: window } }).session, null);
});
test('rejects missing usage instead of displaying a full allowance', () => {
  for (const result of [null, {}, { rateLimits: {} }, { rateLimits: { primary: { usedPercent: 'invalid' } } }]) {
    assert.throws(() => parseUsage(result), /No Codex usage windows/);
  }
});
test('clamps percentages and handles absent reset/duration fields', () => {
  const result = parseUsage({ rateLimits: { primary: { usedPercent: 120 } } });
  assert.deepEqual(result.session, { utilization: 100, resets_at: null, window_minutes: null });
});

function fakeServer(respond) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', 0)); };
  child.stdin = new Writable({ write(chunk, encoding, done) {
    const message = JSON.parse(chunk.toString());
    setImmediate(() => respond(message, child));
    done();
  } });
  return child;
}
test('initializes before requesting usage and handles split response lines', async () => {
  const methods = [];
  const child = fakeServer((message, proc) => {
    methods.push(message.method);
    if (message.id === 1) proc.stdout.write('{"id":1,"result":{}}\n');
    if (message.id === 2) {
      const response = JSON.stringify({ id: 2, result: { rateLimits: { primary: window } } });
      proc.stdout.write('{"method":"notification"}\n' + response.slice(0, 20));
      proc.stdout.write(response.slice(20) + '\n');
    }
  });
  const data = await fetchUsage({ spawnProcess: () => child });
  assert.equal(data.session.utilization, 25);
  assert.deepEqual(methods, ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.equal(child.killed, true);
});
test('times out and terminates a stalled server', async () => {
  const child = fakeServer(() => {});
  await assert.rejects(fetchUsage({ spawnProcess: () => child, timeoutMs: 20 }), /timed out/);
  assert.equal(child.killed, true);
});
test('handles a missing Codex binary', async () => {
  const child = fakeServer(() => {});
  setImmediate(() => child.emit('error', Object.assign(new Error(), { code: 'ENOENT' })));
  await assert.rejects(fetchUsage({ spawnProcess: () => child }), /CLI not found/);
});
test('marks throttled requests for backoff without exposing server diagnostics', async () => {
  const child = fakeServer((message, proc) => {
    proc.stdout.write(JSON.stringify(message.id === 1 ? { id: 1, result: {} }
      : { id: 2, error: { message: '429 too many requests secret' } }) + '\n');
  });
  await assert.rejects(fetchUsage({ spawnProcess: () => child }), (error) => error.rateLimited && !error.message.includes('secret'));
});
