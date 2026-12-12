import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveSession } from '../src/live-session.js';

function setup(wakeLock = null, secure = true) {
  const calls = [], clears = [], statuses = [], fixes = [];
  const geolocation = { watchPosition(ok, error, options) { calls.push({ ok, error, options }); return calls.length; }, clearWatch(id) { clears.push(id); } };
  const session = new LiveSession({ geolocation, wakeLock, secure, onFix: p => fixes.push(p), onStatus: s => statuses.push(s) });
  return { session, calls, clears, statuses, fixes };
}
test('GPS starts only on request and stop ignores late fixes', async () => {
  const { session, calls, clears, statuses, fixes } = setup();
  assert.equal(calls.length, 0);
  await session.start(); await session.start();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].options, { enableHighAccuracy: true, maximumAge: 0, timeout: 10000 });
  calls[0].ok({ timestamp: 1 }); assert.equal(fixes.length, 1);
  session.stop(); calls[0].ok({ timestamp: 2 });
  assert.equal(fixes.length, 1); assert.deepEqual(clears, [1]);
  assert.deepEqual(statuses, ['waiting', 'stopped']);
});
test('denied permission closes the watch and old callbacks cannot change a restarted session', async () => {
  const { session, calls, statuses, fixes } = setup();
  await session.start(); calls[0].error({ code: 1 });
  assert.equal(session.active, false); assert.equal(statuses.at(-1), 'denied');
  await session.start(); calls[0].ok({ old: true }); calls[0].error({ code: 1 });
  assert.equal(session.active, true); assert.equal(fixes.length, 0);
  calls[1].ok({ fresh: true }); assert.deepEqual(fixes, [{ fresh: true }]);
  session.stop();
});
test('a late wake lock is immediately released after GPS has stopped', async () => {
  let resolve, releases = 0;
  const { session } = setup({ request: () => new Promise(done => { resolve = done; }) });
  const start = session.start(); session.stop();
  resolve({ release: async () => { releases++; } }); await start;
  assert.equal(releases, 1); assert.equal(session.lock, null);
});
test('HTTP pages and unavailable geolocation fail without starting a watch', async () => {
  const insecure = setup(null, false); await insecure.session.start();
  assert.equal(insecure.calls.length, 0); assert.equal(insecure.statuses.at(-1), 'insecure');
  const statuses = [];
  const unsupported = new LiveSession({ secure: true, geolocation: null, wakeLock: null, onFix() {}, onStatus: s => statuses.push(s) });
  await unsupported.start(); assert.deepEqual(statuses, ['unsupported']);
});

test('the phone requests a fresh fix immediately and each second even with a slow read', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const requests = [], fixes = [];
  let watch;
  const session = new LiveSession({ sampleIntervalMs: 1000, wakeLock: null, secure: true, onStatus() {},
    onFix: position => fixes.push(position.timestamp), geolocation: {
      watchPosition(ok) { watch = ok; return 1; }, clearWatch() {},
      getCurrentPosition(ok, error, options) { requests.push({ ok, error, options, at: Date.now() }); },
    } });
  assert.equal(requests.length, 0);
  await session.start();
  t.mock.timers.tick(999);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  requests[1].ok({ timestamp: 101000 });
  watch({ timestamp: 101000 });
  requests[0].ok({ timestamp: 101050 });
  watch({ timestamp: 101200 });
  t.mock.timers.tick(1000);
  requests[2].ok({ timestamp: 101000 });
  t.mock.timers.tick(1000);
  assert.deepEqual(requests.map(read => read.at), [100000, 101000, 102000, 103000]);
  assert.deepEqual(requests[0].options, { enableHighAccuracy: true, maximumAge: 0, timeout: 3000 });
  const oldWatch = watch;
  session.stop('hidden');
  t.mock.timers.tick(2000);
  assert.equal(requests.length, 4);
  await session.start();
  assert.equal(requests.length, 5);
  requests[3].ok({ timestamp: 105000 });
  oldWatch({ timestamp: 105000 });
  watch({ timestamp: 105100 });
  assert.deepEqual(fixes, [101000, 101050, 101200, 105100]);
  session.stop();
});

test('a silent performance watch is reacquired even if its outstanding one-shot never completes', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const watches = [], reads = [], cleared = [], fixes = [];
  const session = new LiveSession({ sampleIntervalMs: 1000, wakeLock: null, secure: true, onStatus() {},
    onFix: fix => fixes.push(fix.timestamp), geolocation: {
      watchPosition(ok, fail, options) { watches.push({ ok, fail, options }); return watches.length; },
      clearWatch(id) { cleared.push(id); }, getCurrentPosition(ok) { reads.push(ok); },
    } });
  await session.start();
  assert.deepEqual(watches[0].options, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  for (let second = 1; second <= 34; second++) t.mock.timers.tick(1000);
  assert.equal(reads.length, 4);
  t.mock.timers.tick(1000);
  assert.equal(reads.length, 5);
  assert.equal(watches.length, 2);
  assert.deepEqual(cleared, [1]);
  watches[0].fail({ code: 1 });
  reads[0]({ timestamp: Date.now() });
  watches[0].ok({ timestamp: Date.now() });
  assert.deepEqual(fixes, []);
  watches[1].ok({ timestamp: Date.now() });
  assert.deepEqual(fixes, [Date.now()]);
  session.stop();
  t.mock.timers.tick(60000);
  assert.deepEqual(cleared, [1, 2]);
  assert.equal(watches.length, 2);
});

test('a recoverable provider error retries promptly and a fresh sample cancels the retry', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: 100000 });
  const watches = [], cleared = [];
  const session = new LiveSession({ sampleIntervalMs: 1000, wakeLock: null, secure: true, onStatus() {}, onFix() {},
    geolocation: { watchPosition(ok, fail) { watches.push({ ok, fail }); return watches.length; }, clearWatch(id) { cleared.push(id); } } });
  await session.start();
  watches[0].fail({ code: 2 });
  t.mock.timers.tick(2000);
  assert.deepEqual(cleared, [1]);
  watches[1].fail({ code: 3 });
  watches[1].ok({ timestamp: Date.now() });
  t.mock.timers.tick(2100);
  assert.equal(watches.length, 2);
  watches[1].fail({ code: 1 });
  t.mock.timers.tick(60000);
  assert.equal(watches.length, 2);
  assert.equal(session.active, false);
});
