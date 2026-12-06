import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildShowTimeline, showPositionAt } from '../dev/ommf/show-timeline.js';

const json = path => JSON.parse(readFileSync(new URL('../' + path, import.meta.url), 'utf8'));
const sync = json('data_ommf/sync-1127.json');
const side = json('data_ommf/labels-1127-side.json');
const cab = json('data_ommf/labels-1127-cab.json');
const railway = json('public/data/railway-route.json');
const timeline = buildShowTimeline(sync, cab, side, railway);
const stationS = order => railway.stations.find(station => station.order === order).s;

test('November exhibition projects the two recordings onto the side clock once per physical cue', () => {
  assert.equal(timeline.duration, 1756.479);
  assert.equal(timeline.sideStart, 0);
  assert.equal(timeline.offset, 28.662);
  const { events } = timeline;
  assert.equal(events.length, 35);
  assert.equal(new Set(events.map(event => event.featureId + event.type)).size, events.length);
  assert.ok(events.every((event, i) => event.source === 'cab' && (!i || event.at > events[i - 1].at)));
  assert.deepEqual(events[0], { featureId: 'station-19', name: '樽見', type: 'station_departure', at: 15.25, confirmed: true, source: 'cab' });
  assert.deepEqual(events.at(-1), { featureId: 'tunnel-375457112', name: 'トンネル1', type: 'tunnel_exit', at: 1680.016, confirmed: true, source: 'cab' });
  assert.ok(!events.some(event => ['station-9', 'station-10'].includes(event.featureId)));
});

test('position follows the original route at the cut and stays fixed during station dwell', () => {
  const stopped = s => ({ s, speedKmh: 0 });
  assert.deepEqual(showPositionAt(timeline, -1), stopped(stationS(19)));
  assert.deepEqual(showPositionAt(timeline, 10), stopped(stationS(19)));
  for (const t of [211.538, 220, 230.537]) assert.deepEqual(showPositionAt(timeline, t), stopped(stationS(18)));
  const firstTunnel = railway.tunnels.find(tunnel => tunnel.name === 'トンネル9');
  const entrance = 51.952, exit = 118.171;
  assert.equal(showPositionAt(timeline, entrance).s, firstTunnel.end);
  assert.equal(showPositionAt(timeline, exit).s, firstTunnel.start);
  const midpoint = showPositionAt(timeline, (entrance + exit) / 2);
  assert.ok(Math.abs(midpoint.s - (firstTunnel.start + firstTunnel.end) / 2) < 0.00001);
  assert.ok(midpoint.speedKmh > 0);
  const uncut = buildShowTimeline(sync, cab, side, railway, { front: 2100 });
  const cutPosition = showPositionAt(uncut, timeline.duration).s;
  assert.ok(cutPosition > stationS(10));
  assert.deepEqual(showPositionAt(timeline, 3000), stopped(cutPosition));
  assert.equal(uncut.events.at(-1).type, 'terminal_arrival');
  assert.deepEqual(showPositionAt(uncut, 1920.038), stopped(stationS(9)));
});

test('local lengths and either sign of the offset determine the common interval', () => {
  const shorterSide = buildShowTimeline(sync, cab, side, railway, { front: 2000, side: 100 });
  assert.equal(shorterSide.duration, 100);
  assert.equal(shorterSide.events.at(-1).type, 'tunnel_enter');
  const shifted = { ...sync, offsetSeconds: -10 };
  const result = buildShowTimeline(shifted, cab, side, railway, { front: 50, side: 90 });
  assert.equal(result.sideStart, 10);
  assert.equal(result.duration, 50);
  assert.equal(result.events[0].at, 43.912); // cab starts at 0, side starts at 10
  const empty = { features: [] };
  for (const offsetSeconds of [20, -20]) {
    assert.throws(() => buildShowTimeline({ ...sync, offsetSeconds }, empty, empty, railway, { front: 20, side: 20 }), /重なりません/);
  }
});

test('side and cab estimates resolve per edge and never create a second cue or a midnight/null label', () => {
  const editedSide = structuredClone(side);
  const s = editedSide.features.find(item => item.id === 'station-18');
  s.in = 212; s.inOk = true;
  s.out = 232; s.outOk = false;
  const events = buildShowTimeline(sync, cab, editedSide, railway).events.filter(item => item.featureId === s.id);
  assert.deepEqual(events.map(({ at, source, confirmed }) => [at, source, confirmed]), [[212, 'side', true], [230.538, 'cab', true]]);
  s.in = timeline.duration + 500;
  const estimatedCab = structuredClone(cab);
  estimatedCab.features.find(item => item.id === s.id).outOk = false;
  const corrected = buildShowTimeline(sync, estimatedCab, editedSide, railway).events.filter(item => item.featureId === s.id);
  assert.deepEqual(corrected.map(({ at, source }) => [at, source]), [[211.538, 'cab'], [232, 'side']]);
});

test('timeline rejects labels that would move the train backwards across the route', () => {
  const editedSide = structuredClone(side);
  Object.assign(editedSide.features.find(item => item.id === 'station-18'), { in: 1900, inOk: true });
  assert.throws(() => buildShowTimeline(sync, cab, editedSide, railway), /順序/);
});
