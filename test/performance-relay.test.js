import assert from 'node:assert/strict';
import test from 'node:test';
import { createSocket } from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { performanceRelay } from '../scripts/performance-relay.mjs';
import { createShowTransport } from '../scripts/ommf-show-transport.mjs';

test('PERFORMANCE sends OMMF UDP on the server clock and only the landing cue on a jump', async t => {
  const udp = createSocket('udp4');
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  t.after(() => udp.close());
  const transport = createShowTransport({ timeline: { duration: 10, offset: 0, events: [] } });
  t.after(() => transport.close());
  transport.command('destination', { host: '127.0.0.1', port: udp.address().port });
  const connect = performanceRelay(transport);
  const peer = () => Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {}, close() { this.emit('close'); } });
  const host = peer(), viewer = peer();
  connect(host, true);
  t.after(() => host.close());
  const points = ['station_departure', 'tunnel_enter', 'tunnel_exit', 'terminal_arrival'].map((type, i) =>
    ({ type, featureId: 'point-' + i, name: '地点' + i, t: i * 10, spot: true }));
  const epoch = Date.now();
  const state = { mode: 'performance', train: '23', start: 0, epoch, clock: epoch - 150, delay: 0, seekRevision: 0 };
  const update = course => host.emit('message', JSON.stringify({ type: 'state', state, course }));
  const receive = () => once(udp, 'message', { signal: AbortSignal.timeout(2000) }).then(([data]) => JSON.parse(data));
  const first = receive();
  update(points);
  const departure = await first;
  assert.equal(departure.type, 'station_departure');
  connect(viewer, false);
  const second = receive();
  Object.assign(state, { seekRevision: 1, landed: 20, clock: epoch, delay: -20 });
  update();
  const exit = await second;
  assert.deepEqual([exit.sequence, exit.type, exit.featureId, exit.origin, exit.sideSeconds], [2, 'tunnel_exit', 'point-2', 'operator', 20]);
  update();
  const third = receive();
  Object.assign(state, { seekRevision: 2, landed: 10, delay: -10 });
  update();
  const entrance = await third;
  assert.deepEqual([entrance.protocol, entrance.runId, entrance.sequence, entrance.type], ['tarumi.ommf.cue', departure.runId, 3, 'tunnel_enter']);
  viewer.close();
});

test('the cue relay waits during a pause, follows estimated rail distance and re-arms a corrected tunnel exit', t => {
  const events = [];
  const connect = performanceRelay({ performanceOutput: () => event => events.push(event.type), state: () => ({ destination: {} }) });
  const host = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {}, close() { this.emit('close'); } });
  connect(host, true);
  t.after(() => host.close());
  // The reverse train leaves 100 m and travels towards 0 m.
  const points = [
    [0, 100, 'station_departure'], [60, 90, 'tunnel_enter'], [120, 60, 'tunnel_exit'], [180, 0, 'terminal_arrival'],
  ].map(([t, s, type]) => ({ t, s, type, name: type, featureId: type, spot: true }));
  const epoch = Date.now();
  const state = { mode: 'performance', train: '2', epoch, start: 0, delay: 0, seekRevision: 0 };
  function update(ms, changes, course) {
    Object.assign(state, changes, { clock: epoch + ms });
    host.emit('message', JSON.stringify({ type: 'state', state, course }));
  }
  const motion = (s, ms, paused) => ({ s, at: epoch + ms, paused, speed: 10, offset: 0 });
  update(0, { motion: motion(95, 0, false) }, points);
  update(1000);
  assert.deepEqual(events, ['tunnel_enter']);
  update(1500, { motion: motion(80, 1500, true) });
  update(180000);
  assert.deepEqual(events, ['tunnel_enter']);
  update(180000, { motion: motion(80, 180000, false) });
  update(181500);
  update(182100);
  assert.deepEqual(events, ['tunnel_enter', 'tunnel_exit']);
  update(183000, { seekRevision: 1, landed: 60, motion: motion(70, 183000, false) });
  update(184100);
  assert.deepEqual(events, ['tunnel_enter', 'tunnel_exit', 'tunnel_enter', 'tunnel_exit']);
  update(184200, { motion: motion(0, 184200, false) });
  assert.deepEqual(events, ['tunnel_enter', 'tunnel_exit', 'tunnel_enter', 'tunnel_exit']);
  update(184300, { motion: { ...motion(0, 184300, false), speed: 0, stationS: 0 } });
  update(185000);
  assert.deepEqual(events, ['tunnel_enter', 'tunnel_exit', 'tunnel_enter', 'tunnel_exit', 'terminal_arrival']);
});
