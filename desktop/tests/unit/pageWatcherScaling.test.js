const test = require('node:test');
const assert = require('node:assert/strict');
const { computePageWatcherTuning } = require('../../backend/services/pageApi/pageWebhookAndPoller');

test('computePageWatcherTuning keeps fast 5s interval for <= 10 pages', () => {
  const tuning = computePageWatcherTuning(5, 5000);
  assert.equal(tuning.intervalMs, 5000);
  assert.equal(tuning.watcherConcurrency, 4);
  assert.equal(tuning.convConcurrency, 4);
  assert.ok(tuning.stuckTimeoutMs >= 90000);
});

test('computePageWatcherTuning relaxes interval and concurrency for 11-25 pages', () => {
  const tuning = computePageWatcherTuning(18, 5000);
  assert.equal(tuning.intervalMs, 12000);
  assert.equal(tuning.watcherConcurrency, 3);
  assert.equal(tuning.convConcurrency, 2);
  assert.ok(tuning.stuckTimeoutMs >= 120000);
});

test('computePageWatcherTuning prevents cycle overlap for 50+ pages with dynamic stuckTimeoutMs', () => {
  const tuning = computePageWatcherTuning(55, 5000);
  assert.equal(tuning.intervalMs, 25000);
  assert.equal(tuning.watcherConcurrency, 2);
  assert.equal(tuning.convConcurrency, 2);
  assert.equal(tuning.interPageDelayMs, 120);
  assert.equal(tuning.stuckTimeoutMs, 220000);
});
