import assert from 'node:assert/strict';
import test from 'node:test';
import { createSocket } from 'node:dgram';
import { EventEmitter, once } from 'node:events';
import { performanceRelay } from '../scripts/performance-relay.mjs';
import { createShowTransport } from '../scripts/ommf-show-transport.mjs';
import { positionAlong } from '../src/simulation.js';

test('an operator connection with no state cannot block a ready Mac or reset the viewers', t => {
  const connect = performanceRelay({ performanceOutput: () => () => {}, state: () => ({ destination: {} }) });
  const peer = () => Object.assign(new EventEmitter(), {
    messages: [], OPEN: 1, readyState: 1,
    send(data) { this.messages.push(data); },
    close(code) { this.closeCode = code; this.emit('close'); },
  });
  const idle = peer(), operator = peer(), ipad = peer(), late = peer();
  t.after(() => { idle.close(); operator.close(); });
  connect(idle, true);
  connect(ipad, false);
  assert.deepEqual(ipad.messages, ['waiting']);
  connect(operator, true);
  const update = JSON.stringify({ type: 'state', state: { mode: 'performance', clock: Date.now(), view: 'top' }, course: [] });
  operator.emit('message', update);
  assert.equal(JSON.parse(ipad.messages.at(-1)).state.view, 'top');
  connect(late, false);
  assert.equal(late.messages[0], ipad.messages.at(-1));
  idle.emit('message', update);
  assert.equal(idle.closeCode, 4009);
  assert.equal(ipad.messages.length, 2);
  assert.equal(late.messages.length, 1);
  operator.close();
  assert.equal(late.messages.at(-1), 'waiting');
});

test('PERFORMANCE binds UDP to the configured macOS interface and reports a missing interface', { skip: process.platform !== 'darwin' }, async t => {
  const udp = createSocket('udp4');
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  t.after(() => udp.close());
  const received = [];
  udp.on('message', bytes => received.push(JSON.parse(bytes)));
  function output(device) {
    const transport = createShowTransport({
      timeline: { duration: 10, offset: 0, events: [] },
      destination: { host: '127.0.0.1', port: udp.address().port }, performanceInterface: device,
    });
    t.after(() => transport.close());
    const send = transport.performanceOutput();
    return (event = { at: 0, type: 'station_arrival', name: '本巣' }) => new Promise((resolve, reject) => send(event,
      error => error ? reject(error) : resolve()));
  }
  await assert.rejects(output('absent0')(), /absent0/);
  const send = output('lo0');
  await Promise.all([send(), send({ type: 'speed', train: '23', speedKmh: 38.4 }), send()]);
  while (received.length < 3) await once(udp, 'message', { signal: AbortSignal.timeout(2000) });
  assert.deepEqual(received.map(p => [p.protocol, p.sequence, p.name ?? p.speedKmh]), [
    ['tarumi.ommf.cue', 1, '本巣'], ['tarumi.performance.speed', undefined, 38.4], ['tarumi.ommf.cue', 2, '本巣'],
  ]);
  assert.equal(received[1].runId, received[0].runId);
});

test('speed datagrams follow the display clock in timetable and motion modes, including platform holds', async t => {
  const udp = createSocket('udp4');
  udp.bind(0, '127.0.0.1');
  await once(udp, 'listening');
  t.after(() => udp.close());
  const transport = createShowTransport({ timeline: { duration: 10, offset: 0, events: [] },
    destination: { host: '127.0.0.1', port: udp.address().port } });
  t.after(() => transport.close());
  const host = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {}, close() { this.emit('close'); } });
  performanceRelay(transport)(host, true);
  t.after(() => host.close());
  const points = [[0, 2000, 'station_departure'], [60, 1000, 'station_arrival'], [90, 1000, 'station_departure'],
    [150, 0, 'terminal_arrival']].map(([t, s, type]) => ({ t, s, type, featureId: 'station-' + s, name: type }));
  const epoch = Date.now(), train = '23';
  const state = { mode: 'performance', train, epoch, clock: epoch + 30000, start: 0, delay: 0 };
  const speed = async () => {
    const signal = AbortSignal.timeout(2500);
    for (;;) {
      const [bytes] = await once(udp, 'message', { signal });
      const packet = JSON.parse(bytes);
      if (packet.protocol === 'tarumi.performance.speed') return packet;
    }
  };
  const update = course => host.emit('message', JSON.stringify({ type: 'state', state, course }));
  update(points);
  const timetable = await speed();
  const expected = positionAlong({ stops: [{ s: 2000, departureSeconds: 0 }, { s: 1000, arrivalSeconds: 60 }] }, 30).speed;
  assert.equal(timetable.speedKmh, Number(expected.toFixed(1)));
  assert.equal(timetable.train, train);
  state.motion = { s: 1015, speed: 10, at: state.clock, offset: 0, nextStopS: 1000 };
  update();
  const moving = await speed();
  assert.equal(moving.speedKmh, 36);
  assert.ok(moving.sentAt - timetable.sentAt >= 950 && moving.sentAt - timetable.sentAt < 1600);
  const stopped = await speed();
  assert.equal(stopped.speedKmh, 0);
  assert.equal(stopped.runId, moving.runId);
  assert.equal(transport.state().lastPerformanceSpeed.sentAt, stopped.sentAt);
  state.motion = { s: 1800, speed: 30, at: state.clock - 9000, fixAt: state.clock - 9000, offset: 0, nextStopS: 1000 };
  update();
  const estimated = await speed();
  assert.equal(estimated.speedKmh, Number(expected.toFixed(1)));
});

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

test('the relay holds at a booked platform and sends a single departure when GPS resumes beyond it', t => {
  const events = [];
  const connect = performanceRelay({ performanceOutput: () => event => events.push(event.type), state: () => ({ destination: {} }) });
  const host = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, send() {}, close() { this.emit('close'); } });
  connect(host, true);
  t.after(() => host.close());
  const stops = [[0, 0, 'station_departure'], [60, 100, 'station_arrival'], [90, 100, 'station_departure'], [180, 300, 'terminal_arrival']];
  const points = stops.map(([t, s, type]) => ({ t, s, type, featureId: 'station-' + s, name: String(s), spot: true }));
  const epoch = Date.now();
  const state = { mode: 'performance', train: '1', epoch, start: 0, delay: 0, seekRevision: 0,
    motion: { s: 90, at: epoch, speed: 10, nextStopS: 100, offset: 0 } };
  function update(ms, course) {
    host.emit('message', JSON.stringify({ type: 'state', state: { ...state, clock: epoch + ms }, course }));
  }
  update(0, points);
  update(1000);
  update(60000);
  assert.deepEqual(events, ['station_arrival']);
  state.motion = { s: 152, at: epoch + 61000, speed: 10, stationS: 100, nextStopS: 300, offset: 0 };
  update(61000);
  update(62000);
  assert.deepEqual(events, ['station_arrival', 'station_departure']);
});
