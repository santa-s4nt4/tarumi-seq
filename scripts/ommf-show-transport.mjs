import { randomUUID } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { performance } from 'node:perf_hooks';
import { interfaceUdp } from './interface-udp.mjs';

function validateDestination({ host, port }) {
  if (typeof host !== 'string') throw new Error('送信先のIPv4アドレスを入力してください。');
  host = host.trim();
  const firstOctet = Number(host.split('.')[0]);
  if (host && (!isIPv4(host) || firstOctet === 0 || firstOctet >= 224)) {
    throw new Error('送信先はIPv4ユニキャストアドレスで指定してください。');
  }
  if (typeof port === 'string' && /^\d+$/.test(port)) port = Number(port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('UDPポートは1〜65535の整数で指定してください。');
  }
  return { host, port };
}

function scheduleTicks(callback) {
  const timer = setInterval(callback, 25);
  timer.unref();
  return () => clearInterval(timer);
}

const roundSeconds = seconds => Math.round(seconds * 1000) / 1000;

export function createShowTransport({
  timeline, onState = () => {},
  destination = { host: process.env.OMMF_CUE_HOST ?? '', port: process.env.OMMF_CUE_PORT ?? 9000 },
  performanceInterface = '',
  wireShowCues = false,
  monotonicNow = () => performance.now(), wallNow = Date.now, schedule = scheduleTicks,
}) {
  const { duration, offset, sideStart = 0 } = timeline;
  if (!(Number.isFinite(duration) && duration > 0 && Number.isFinite(offset))) {
    throw new Error('映像の長さまたは同期オフセットを確認してください。');
  }
  const events = [...timeline.events].sort((a, b) => a.at - b.at);
  if (events.some(event => !Number.isFinite(event.at) || event.at < 0 || event.at > duration)) {
    throw new Error('映像の再生区間外のキューがあります。');
  }
  const sessionId = randomUUID();
  const wiredOutput = performanceInterface ? interfaceUdp(performanceInterface) : null;
  let target = validateDestination(destination);
  let status = 'stopped', runId = null, sequence = 0;
  let startedAt = 0, baseElapsed = 0, processed = -1, publishedAt = 0;
  let socket, cancelTick, closed = false, lastCue = null, sendError = null, lastDelivery = 0;
  let lastPerformanceSpeed = null;

  function elapsed(now) {
    return baseElapsed + (status === 'playing' ? (now - startedAt) / 1000 : 0);
  }

  function state() {
    const time = elapsed(monotonicNow()), lap = Math.floor(time / duration);
    return {
      sessionId, runId, status, position: time - lap * duration, at: wallNow(),
      duration, offset, sideStart, loop: lap + 1, fadeSeconds: 1, destination: target, lastCue, sendError, lastPerformanceSpeed,
    };
  }

  function publish() {
    publishedAt = monotonicNow();
    onState(state());
  }

  function packetFor(event, loop, origin, runId, sequence, start, cameraOffset) {
    return {
      protocol: 'tarumi.ommf.cue', version: 1,
      sessionId, runId, sequence, id: runId + ':' + sequence, loop,
      type: event.type, origin, featureId: event.featureId ?? null, name: event.name ?? null,
      labelSource: origin === 'timeline' ? event.source ?? null : null,
      confirmed: origin === 'timeline' ? event.confirmed === true : null,
      sideSeconds: roundSeconds(start + event.at), cabSeconds: roundSeconds(start + event.at + cameraOffset), sentAt: wallNow(),
    };
  }

  function sendPacket(packet, completed, output) {
    if (!target.host) return;
    if (output) return output.send(packet, target, completed);
    if (!socket) {
      socket = createSocket('udp4');
      socket.on('error', error => {
        if (closed) return;
        sendError = error.message;
        publish();
      });
    }
    try {
      socket.send(Buffer.from(JSON.stringify(packet), 'utf8'), target.port, target.host, completed);
    } catch (error) { completed(error); }
  }

  function emitCue(event, loop, origin) {
    const packet = packetFor(event, loop, origin, runId, ++sequence, sideStart, offset);
    lastCue = packet;
    const recipient = target;
    const completed = error => {
      if (closed || runId !== packet.runId || recipient !== target || packet.sequence < lastDelivery) return;
      lastDelivery = packet.sequence;
      const message = error?.message ?? null;
      if (message !== sendError) { sendError = message; publish(); }
    };
    sendPacket(packet, completed, wireShowCues ? wiredOutput : null);
  }

  function performanceOutput() {
    const id = randomUUID();
    let number = 0;
    return (event, completed) => {
      const speed = event.type === 'speed';
      const packet = speed
        ? { protocol: 'tarumi.performance.speed', version: 1, sessionId, runId: id,
            type: 'speed', train: event.train, speedKmh: event.speedKmh, sentAt: wallNow() }
        : packetFor(event, 1, event.origin, id, ++number, 0, 0);
      const recipient = target;
      const done = error => {
        if (speed && !error && !closed && recipient === target) lastPerformanceSpeed = packet;
        completed?.(error);
      };
      sendPacket(packet, done, wiredOutput);
    };
  }

  function dispatchThrough(time) {
    const previous = processed;
    processed = time;
    // After sleep or a long event-loop stall, resume at the current picture.
    // A burst of historical station/tunnel commands would miscue the show.
    const from = Math.max(previous, time - 2);
    const firstLap = Math.max(0, Math.floor(from / duration)), lastLap = Math.floor(time / duration);
    for (let lap = firstLap; lap <= lastLap; lap++) {
      for (const event of events) {
        const when = lap * duration + event.at;
        if (when > time) break;
        if (when > from) emitCue(event, lap + 1, 'timeline');
      }
    }
  }

  function tick() {
    if (closed || status === 'stopped') return;
    const now = monotonicNow();
    const before = sequence, oldLoop = Math.floor(processed / duration);
    if (status === 'playing') dispatchThrough(elapsed(now));
    if (before !== sequence || oldLoop !== Math.floor(processed / duration) || now - publishedAt >= 1000) publish();
  }

  function command(action, params = {}) {
    if (closed) throw new Error('展示サーバーは終了しています。');
    const now = monotonicNow();
    const time = elapsed(now);
    if (status === 'playing') dispatchThrough(time);
    switch (action) {
      case 'start':
        if (status !== 'stopped') return state();
        runId = randomUUID(); sequence = lastDelivery = 0; lastCue = sendError = null;
        status = 'playing'; startedAt = now; baseElapsed = 0; processed = -1;
        dispatchThrough(0);
        cancelTick = schedule(tick);
        break;
      case 'stop':
        if (status === 'stopped') return state();
        cancelTick?.(); cancelTick = undefined;
        status = 'stopped'; runId = null; baseElapsed = 0; processed = -1;
        break;
      case 'emergency_stop':
      case 'emergency_resume': {
        const stopping = action === 'emergency_stop';
        if (status !== (stopping ? 'playing' : 'emergency')) return state();
        baseElapsed = time; startedAt = now;
        status = stopping ? 'emergency' : 'playing';
        const lap = Math.floor(time / duration);
        emitCue({ type: action, at: time - lap * duration }, lap + 1, 'operator');
        break;
      }
      case 'destination':
        target = validateDestination(params); sendError = null; lastPerformanceSpeed = null;
        break;
      default: throw new Error('未対応の展示操作です。');
    }
    publish();
    return state();
  }

  function close() {
    if (closed) return;
    closed = true;
    cancelTick?.();
    if (socket) socket.close();
    wiredOutput?.close();
  }

  return { state, command, close, performanceOutput, performanceInterface };
}
