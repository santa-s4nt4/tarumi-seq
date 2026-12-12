import { railMotionAt } from '../dev/ommf/performance-run.js';
import { positionAlong } from '../src/simulation.js';

// The host sends arrivals and departures separately. Rebuild the stops used
// by positionAlong so the timetable speed also advances between host packets.
function timetableStops(course) {
  const stops = [];
  for (const { type, s, t } of course) {
    if (!['station_arrival', 'station_departure', 'terminal_arrival'].includes(type)) continue;
    const last = stops.at(-1);
    if (type === 'station_departure' && last && last.s === s) last.departureSeconds = t;
    else stops.push({ s, arrivalSeconds: t, departureSeconds: t });
  }
  return stops;
}

// Use timetable seconds before acquisition, then trip metres from the same
// motion anchor as the displays. The Mac keeps ticking between host packets.
function cueClock(send) {
  let points = [], sent = new Set(), state, receivedAt, previous, previousClock;
  let spatial = false, startS, endS;
  let run = { stops: [] }, lastSpeedAt = -Infinity;
  const motionAt = clock => railMotionAt(state.motion, clock, startS, endS, run);
  function cursor(clock) {
    if (!spatial) return (clock - state.epoch) / 1000 - state.delay;
    const { s } = motionAt(clock);
    return Math.sign(endS - startS) * (s - startS);
  }
  function boundary(point) {
    return spatial ? Math.sign(endS - startS) * (point.s - startS) : point.t;
  }
  function emit(point, origin) {
    if (sent.has(point)) return;
    sent.add(point);
    send({ type: point.type, featureId: point.featureId, name: point.name, at: point.t - state.start, origin });
  }
  function advance(clock) {
    const to = cursor(clock);
    // Do not replay historical cues after the server sleeps.
    const from = clock - previousClock > 2000 ? Math.max(previous, cursor(clock - 2000)) : previous;
    for (const point of points) {
      const at = boundary(point);
      // Arrival and departure share a coordinate. Departure needs movement
      // beyond it, including when GPS stays at a station throughout a stop.
      const crossed = spatial && point.type === 'station_departure' ? from <= at && at < to : from < at && at <= to;
      if (crossed) emit(point, 'timeline');
    }
    previous = to;
    previousClock = clock;
  }
  return {
    tick() {
      if (!state?.train) return;
      const now = performance.now(), clock = state.clock + now - receivedAt;
      advance(clock);
      if (now - lastSpeedAt < 1000 || !Number.isFinite(startS) || !Number.isFinite(endS)) return;
      lastSpeedAt = now;
      const seconds = (clock - state.epoch) / 1000;
      let speed = null;
      if (spatial) speed = motionAt(clock).speed;
      else if (run.stops.length >= 2 && (state.holdTerminal ||
          (seconds >= state.start + Math.min(0, state.delay) && seconds <= run.stops.at(-1).arrivalSeconds + state.delay))) {
        speed = positionAlong(run, seconds - state.delay).speed;
      }
      send({ type: 'speed', train: state.train, speedKmh: Number.isFinite(speed) ? Number(speed.toFixed(1)) : null });
    },
    update(next, course) {
      const prior = state, wasSpatial = spatial;
      const before = prior?.train ? cursor(next.clock) : null;
      if (course) {
        points = course; sent = new Set();
        startS = points[0]?.s; endS = points.at(-1)?.s;
        run = { stops: timetableStops(points) };
        lastSpeedAt = -Infinity;
      }
      state = next; receivedAt = performance.now();
      if (!state.train) return;
      spatial = Boolean(state.motion && Number.isFinite(startS) && Number.isFinite(endS));
      const to = cursor(state.clock);
      const jumped = prior && !course && prior.seekRevision !== state.seekRevision;
      if (jumped) {
        const spot = points.find(p => p.spot && p.t === state.landed);
        for (const point of sent) if (boundary(point) >= to) sent.delete(point);
        if (spot) {
          // Returning inside restores the entrance cue even if it was already
          // sent. The corrected rail position determines future crossings.
          sent.delete(spot);
          emit(spot, 'operator');
          if (spatial && boundary(spot) > to) sent.delete(spot);
        }
      }
      // A fresh GPS relocation is not a passage through every intervening cue.
      const relocated = spatial ? Math.abs(to - before) > 1 : prior?.delay !== state.delay;
      if (before === null || course || jumped || wasSpatial !== spatial || relocated) previous = to;
      if (spatial) {
        const motion = state.motion, position = motionAt(state.clock);
        if (position.speed === 0 && (position.s === motion.stationS || position.s === motion.nextStopS)) {
          const arrival = points.find(point => point.s === position.s && (point.type === 'station_arrival' || point.type === 'terminal_arrival'));
          if (arrival) emit(arrival, 'timeline');
        } else if (!course && !jumped && !motion.paused && motion.speed > 0 && Number.isFinite(motion.stationS) &&
                   prior?.motion?.nextStopS === motion.stationS && motion.nextStopS !== motion.stationS) {
          // A confirmed departure can move straight beyond the platform.
          const departure = points.find(point => point.s === motion.stationS && point.type === 'station_departure');
          if (departure) emit(departure, 'timeline');
        }
      }
      advance(state.clock);
    },
  };
}

const cueTypes = new Set(['station_arrival', 'station_departure', 'terminal_arrival', 'tunnel_enter', 'tunnel_exit']);
function validPoint(point) {
  return Number.isFinite(point?.t) && cueTypes.has(point.type) &&
    typeof point.featureId === 'string' && typeof point.name === 'string' && (point.s === undefined || Number.isFinite(point.s));
}

export function performanceRelay(transport) {
  let host, latest;
  const viewers = new Set();
  function broadcast(data) {
    for (const peer of viewers) {
      if (peer.bufferedAmount > 128 * 1024) peer.terminate();
      else if (peer.readyState === peer.OPEN) peer.send(data);
    }
  }
  return function connect(peer, publishing) {
    peer.on('error', () => peer.terminate());
    if (!publishing) {
      viewers.add(peer);
      peer.send(latest ?? 'waiting');
      peer.on('message', raw => {
        let msg;
        try { msg = JSON.parse(raw); } catch { /* close below */ }
        if (msg?.type !== 'ping' || !Number.isFinite(msg.t)) return peer.close(1008, 'View only');
        peer.send(JSON.stringify({ type: 'pong', t: msg.t, now: Date.now() }));
      });
      peer.once('close', () => viewers.delete(peer));
      return;
    }
    const busy = () => peer.close(4009, 'Operator already connected');
    if (host) return busy();
    let clock, timer, destination;
    peer.on('message', raw => {
      if (host && host !== peer) return busy();
      try {
        const { type, state, course } = JSON.parse(raw);
        if (type !== 'state' || state?.mode !== 'performance' || !Number.isFinite(state.clock) ||
            (state.train && ![state.epoch, state.delay, state.start].every(Number.isFinite)) ||
            (course !== undefined && !(Array.isArray(course) && course.every(validPoint)))) return peer.close(1008, 'Invalid state');
        // A tab still loading (or suspended) must not reserve the operator
        // connection while every iPad is waiting for its first snapshot.
        if (!clock) {
          const send = transport.performanceOutput();
          clock = cueClock(event => send(event, error => {
            if (error && peer.readyState === peer.OPEN) {
              const label = event.type === 'speed' ? '速度送信エラー' : 'キュー送信エラー';
              peer.send(JSON.stringify({ message: label + ' · ' + error.message }));
            }
          }));
          host = peer;
          timer = setInterval(clock.tick, 25);
        }
        clock.update(state, course);
        latest = JSON.stringify({ type: 'state', at: Date.now(), state });
        broadcast(latest);
        const target = transport.state().destination;
        const address = target.host ? target.host + ':' + target.port : '';
        if (destination !== address) {
          destination = address;
          const via = transport.performanceInterface ? '（' + transport.performanceInterface + ' 経由）' : '';
          peer.send(JSON.stringify({ message: address ? 'キュー送信先 ' + address + via : 'キュー送信先未設定（/ommf/ で設定）' }));
        }
      } catch { peer.close(1008, 'Invalid state'); }
    });
    peer.once('close', () => {
      if (host !== peer) return;
      clearInterval(timer);
      host = latest = undefined;
      broadcast('waiting');
    });
  };
}
