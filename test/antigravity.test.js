const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseUsage, findServer, listeningPorts } = require('../providers/antigravity');

const now = Date.parse('2026-11-15T12:00:00Z');
const inH = (h) => new Date(now + h * 3600e3).toISOString();

test('finds the Antigravity language server and its flags', () => {
  const ps = [
    '  101 /usr/bin/other --csrf_token nope',
    '  202 /Applications/Antigravity.app/Contents/Resources/app/extensions/antigravity/bin/language_server_macos_arm '
      + '--app_data_dir antigravity --csrf_token abc-123 --extension_server_port 54321',
  ].join('\n');
  assert.deepEqual(findServer(ps), { pid: 202, csrf: 'abc-123', extPort: 54321, extCsrf: null });
  assert.equal(findServer('  5 /usr/bin/language_server --csrf_token x'), null); // not Antigravity
});

test('reads listening ports from lsof', () => {
  const out = 'language_ 202 me 10u IPv4 0x1 0t0 TCP 127.0.0.1:61234 (LISTEN)\nlanguage_ 202 me 11u IPv4 0x2 0t0 TCP 127.0.0.1:61235 (LISTEN)\n';
  assert.deepEqual(listeningPorts(out), [61234, 61235]);
});

test('quota summary: lowest 5h and weekly bucket across groups', () => {
  const j = { response: { groups: [
    { displayName: 'Gemini Models', buckets: [
      { bucketId: 'gemini-5h', displayName: '5-hour limit', remaining: { remainingFraction: 0.8, resetTime: inH(3) } },
      { bucketId: 'gemini-weekly', displayName: 'Weekly limit', remaining: { remainingFraction: 0.6, resetTime: inH(80) } } ] },
    { displayName: 'Claude and GPT models', buckets: [
      { bucketId: 'other-5h', remaining: { remainingFraction: 0.25, resetTime: inH(2) } },
      { bucketId: 'other-weekly', remaining: { resetTime: inH(90) } } ] }, // exhausted: no fraction
  ] } };
  const u = parseUsage(j, now);
  assert.equal(u.session.utilization, 75);
  assert.equal(u.session.label, 'Claude and GPT models');
  assert.equal(u.session.window_minutes, 300);
  assert.equal(u.weekly.utilization, 100);
  assert.equal(u.weekly.window_minutes, 10080);
  assert.match(u.detail[0], /Gemini Models: 5h 80% · week 60% left/);
});

test('legacy GetUserStatus: per-model quota grouped, classified by reset distance', () => {
  const j = { userStatus: { planStatus: { planInfo: { planName: 'Pro' } }, cascadeModelConfigData: { clientModelConfigs: [
    { label: 'Gemini 3 Pro (High)', quotaInfo: { remainingFraction: 0.5, resetTime: inH(4) } },
    { label: 'Claude Sonnet 4.5', quotaInfo: { remainingFraction: 0.9, resetTime: inH(4.5) } },
    { label: 'GPT-OSS 120B', quotaInfo: { remainingFraction: 0.4, resetTime: inH(100) } },
    { label: 'No quota model' },
  ] } } };
  const u = parseUsage(j, now);
  assert.equal(u.plan, 'Pro');
  assert.equal(u.session.utilization, 50);
  assert.equal(u.weekly.utilization, 60);
  assert.deepEqual(u.detail, ['Gemini: 5h 50% left', 'Claude + GPT: 5h 90% · week 40% left']);
});

test('rejects responses without quota', () => {
  for (const j of [null, {}, { userStatus: {} }, { response: { groups: [] } }]) assert.throws(() => parseUsage(j, now), /No Antigravity quota/);
});

test('cloud quota summary: weekly-only plan uses the window field', () => {
  const j = { groups: [{ displayName: 'Claude and GPT models', buckets: [
    { bucketId: 'x', displayName: 'Weekly Limit Remaining', window: 'weekly', resetTime: inH(120), remainingFraction: 0.7 }] }], plan: 'Google AI Plus' };
  const u = parseUsage(j, now);
  assert.equal(u.session, null);
  assert.equal(u.weekly.utilization, 30);
  assert.equal(u.plan, 'Google AI Plus');
  assert.deepEqual(u.detail, ['Claude and GPT models: week 70% left']);
});

test('agy /usage output: per-group weekly buckets, lowest one on the ring', () => {
  const { parseAgyUsage } = require('../providers/antigravity');
  const out = 'Gemini Models\tWeekly Limit Remaining\t98%\t2026-11-22T05:51:54Z\nClaude and GPT models\tWeekly Limit Remaining\t100%\t2026-11-22T17:28:41Z\n';
  const u = parseUsage(parseAgyUsage(out), now);
  assert.equal(u.session, null);
  assert.equal(u.weekly.utilization, 2);
  assert.equal(u.weekly.label, 'Gemini Models');
  assert.equal(u.weekly.resets_at, '2026-11-22T05:51:54.000Z');
  assert.deepEqual(u.detail, ['Gemini Models: week 98% left', 'Claude and GPT models: week 100% left']);
  assert.throws(() => parseUsage(parseAgyUsage('Not logged in'), now), /No Antigravity quota/);
});
