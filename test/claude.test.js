const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseUsage } = require('../providers/claude');

test('reads five_hour / seven_day windows', () => {
  const u = parseUsage({ five_hour: { utilization: 40, resets_at: '2026-11-15T15:00:00Z' }, seven_day: { utilization: 10, resets_at: 1800000000 } });
  assert.equal(u.session.utilization, 40);
  assert.equal(u.weekly.resets_at, new Date(1800000000000).toISOString());
});
test('falls back to the limits list', () => {
  const u = parseUsage({ limits: [{ kind: 'session', remaining_percent: 70, resets_at: '2026-11-15T15:00:00Z' }] });
  assert.equal(u.session.utilization, 30);
  assert.equal(u.weekly, null);
});
