import assert from 'node:assert/strict';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import test from 'node:test';
import { createShowTransport } from '../scripts/ommf-show-transport.mjs';

const timeline = {
  duration: 10, offset: 28.662,
  events: [
    { type: 'station_departure', at: 0, featureId: 'station-19', name: '樽見', source: 'cab', confirmed: true },
    { type: 'tunnel_enter', at: 2, featureId: 'tunnel-1', name: 'トンネル', source: 'side', confirmed: true },
    { type: 'tunnel_exit', at: 3, featureId: 'tunnel-1', name: 'トンネル', source: 'side', confirmed: false },
    { type: 'terminal_arrival', at: 9, featureId: 'station-9', name: '本巣', source: 'cab', confirmed: false },
  ],
};

function setup(t, destination = { host: '', port: 9000 }, program = timeline) {
  let now = 0, wall = 1800000000000, tick;
  const states = [];
  const transport = createShowTransport({
    timeline: program, destination, monotonicNow: () => now, wallNow: () => wall, onState: state => states.push(state),
    schedule(callback) { tick = callback; return () => { tick = undefined; }; },
  });
  t.after(() => transport.close());
  function advance(ms) { now += ms; wall += ms; tick?.(); }
  return { ...transport, advance, correctWall(ms) { wall += ms; }, states };
}

test('sends UTF-8 UDP once per crossing and emergency transition, with stable run and loop identity', async t => {
  const receiver = createSocket('udp4');
  t.after(() => receiver.close());
  const packets = [];
  receiver.on('message', (bytes, peer) => {
    assert.equal(peer.address, '127.0.0.1');
    packets.push(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  });
  receiver.bind(0, '127.0.0.1');
  await once(receiver, 'listening');
  const transport = setup(t, { host: '127.0.0.1', port: receiver.address().port });

  const started = transport.command('start');
  transport.command('start');
  transport.advance(2000);
  assert.equal(transport.command('emergency_stop').position, 2);
  transport.command('emergency_stop');
  transport.advance(4000);
  assert.equal(transport.state().position, 2);
  assert.equal(transport.state().status, 'emergency');
  transport.command('emergency_resume');
  transport.command('emergency_resume');
  transport.advance(1000);
  transport.advance(6000);
  transport.advance(1000);
  const nextLap = transport.state();
  assert.equal(nextLap.loop, 2);
  assert.equal(nextLap.position, 0);
  transport.state(); // A connecting display only reads the current clock.
  transport.command('stop');
  const restart = transport.command('start');
  transport.command('stop');

  const timeout = AbortSignal.timeout(4000);
  while (packets.length < 8) await once(receiver, 'message', { signal: timeout });
  assert.deepEqual(packets.map(p => p.type), [
    'station_departure', 'tunnel_enter', 'emergency_stop', 'emergency_resume',
    'tunnel_exit', 'terminal_arrival', 'station_departure', 'station_departure',
  ]);
  const [first, entry, stop, resume, exit, terminal, secondLap, secondRun] = packets;
  assert.deepEqual(first, {
    protocol: 'tarumi.ommf.cue', version: 1, sessionId: started.sessionId, runId: started.runId,
    sequence: 1, id: started.runId + ':1', loop: 1, type: 'station_departure', origin: 'timeline',
    featureId: 'station-19', name: '樽見', labelSource: 'cab', confirmed: true,
    sideSeconds: 0, cabSeconds: 28.662, sentAt: 1800000000000,
  });
  assert.equal(entry.labelSource, 'side');
  assert.equal(stop.origin, 'operator');
  assert.equal(stop.sideSeconds, resume.sideSeconds);
  assert.equal(resume.sentAt - stop.sentAt, 4000);
  for (const key of ['featureId', 'name', 'labelSource', 'confirmed']) assert.equal(stop[key], null);
  assert.equal(exit.confirmed, false);
  assert.equal(terminal.name, '本巣');
  assert.deepEqual(packets.slice(0, 7).map(p => p.sequence), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(secondLap.loop, 2);
  assert.equal(secondLap.runId, first.runId);
  assert.equal(secondRun.loop, 1);
  assert.equal(secondRun.sequence, 1);
  assert.equal(secondRun.runId, restart.runId);
  assert.notEqual(secondRun.runId, first.runId);
  assert.equal(new Set(packets.map(packet => packet.id)).size, packets.length);
});

test('cues use original file times when the shared clip starts partway into the side film', t => {
  const transport = setup(t, undefined, { ...timeline, offset: -3, sideStart: 3 });
  const start = transport.command('start');
  assert.equal(start.position, 0);
  assert.equal(start.lastCue.sideSeconds, 3);
  assert.equal(start.lastCue.cabSeconds, 0);
  transport.advance(500);
  const stop = transport.command('emergency_stop').lastCue;
  assert.equal(stop.sideSeconds, 3.5);
  assert.equal(stop.cabSeconds, 0.5);
});

test('the clock skips obsolete cues on a stall and ignores wall-clock corrections', t => {
  const transport = setup(t);
  transport.command('start');
  transport.advance(39500);
  const snapshot = transport.state();
  assert.equal(snapshot.loop, 4);
  assert.equal(snapshot.position, 9.5);
  assert.equal(snapshot.lastCue.sequence, 2);
  assert.equal(snapshot.lastCue.type, 'terminal_arrival');
  assert.equal(snapshot.lastCue.loop, 4);
  transport.correctWall(-60000);
  assert.equal(transport.state().position, 9.5);
  transport.advance(500);
  assert.equal(transport.state().loop, 5);
  assert.equal(transport.state().lastCue.sequence, 3);
  transport.command('stop');
  transport.advance(30000);
  assert.equal(transport.state().position, 0);
  assert.equal(transport.state().runId, null);
  assert.equal(transport.state().lastCue.sequence, 3);
});

test('accepts an empty or unicast IPv4 destination and rejects invalid edits without changing it', t => {
  const transport = setup(t);
  for (const host of ['255.255.255.255', '224.0.0.1', '0.1.2.3', '::1', 'example.com']) {
    assert.throws(() => transport.command('destination', { host, port: 9000 }), /IPv4/);
  }
  for (const port of ['9000.5', '', -1, 0, 65536]) {
    assert.throws(() => transport.command('destination', { host: '192.0.2.20', port }), /UDP/);
  }
  assert.deepEqual(transport.state().destination, { host: '', port: 9000 });
  assert.deepEqual(transport.command('destination', { host: '192.0.2.20', port: '9010' }).destination,
    { host: '192.0.2.20', port: 9010 });
  assert.equal(transport.command('destination', { host: ' ', port: 9010 }).destination.host, '');
  assert.equal(transport.command('emergency_stop').lastCue, null);
});
