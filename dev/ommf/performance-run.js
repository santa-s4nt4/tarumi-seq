import { positionAlong, timeAtDistance } from '../../src/simulation.js';
import { LIVE_FRESH_MS } from '../../src/live-prediction.js';

export const NUDGE_METERS = 25;
const MAX_BLEND_METERS = 150;
const STATION_RADIUS = 25;
const STATION_HOLD_RADIUS = 35;
export const PERFORMANCE_GPS_LIMITS = { maxAccuracy: 100, maxRouteOffset: 150, reacquireAfterSeconds: 15, speedWindowSeconds: 60,
  maxAgeMs: 8000, stationJitterMeters: STATION_HOLD_RADIUS };
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

// The host, iPad and cue relay all sample the same rail distance at the same
// clock time. Losing the phone signal does not start a different clock.
export function railMotionAt(motion, now, startS, endS) {
  const age = Math.max(0, now - motion.at) / 1000;
  const sign = Math.sign(endS - startS);
  const travelled = sign * (motion.speed ?? 0) * age;
  // Previously saved anchors used a one-second linear correction.
  const weight = motion.blendSeconds > 0 ? Math.max(0, 1 - age / motion.blendSeconds) ** 2 : Math.max(0, 1 - age);
  const correction = motion.offset * weight;
  const s = motion.paused ? motion.s : clamp(motion.s + travelled + correction, Math.min(startS, endS), Math.max(startS, endS));
  if (motion.paused || s === endS) return { s, speed: 0 };
  return { s, speed: motion.speed === null ? null : motion.speed * 3.6 };
}

export class PerformanceRun {
  constructor(run) {
    this.run = run;
    this.startS = run.stops[0].s;
    this.endS = run.stops.at(-1).s;
    this.minS = Math.min(this.startS, this.endS);
    this.maxS = Math.max(this.startS, this.endS);
    this.sign = Math.sign(this.endS - this.startS);
    this.motion = null;
    this.points = run.events.flatMap(event => {
      const point = { t: event.t, s: event.globalS, featureId: event.featureId ?? event.id, name: event.name, spot: true };
      if (event.type === 'tunnel') return [{ ...point, type: event.target === 'entrance' ? 'tunnel_enter' : 'tunnel_exit' }];
      const points = [];
      if (event.t !== run.start) points.push({ ...point, type: event.terminal ? 'terminal_arrival' : 'station_arrival' });
      if (event.departureT != null) points.push({ ...point, t: event.departureT, type: 'station_departure', spot: event.t === run.start });
      return points;
    }).sort((a, b) => a.t - b.t);
    this.spots = this.points.filter(point => point.spot);
  }

  positionAt(now) {
    if (this.motion) return railMotionAt(this.motion, now, this.startS, this.endS);
    return positionAlong(this.run, this.run.secondsAt(now) - this.run.delay);
  }

  timeAt(now, position) {
    if (!this.motion) return this.run.secondsAt(now) - this.run.delay;
    const s = (position ?? this.positionAt(now)).s;
    if (this.motion.stationS != null) {
      const stop = this.run.stops.find(stop => stop.s === this.motion.stationS);
      if (stop && !this.motion.speed) return stop.arrivalSeconds;
      if (stop && this.sign * (s - stop.s) <= 0) return stop.departureSeconds ?? stop.arrivalSeconds;
    }
    return timeAtDistance(this.run, s);
  }

  countdownTime(now, diagramTime) {
    const motion = this.motion;
    if (!Number.isFinite(motion?.cueTime)) return diagramTime;
    if (motion.paused || !motion.speed) return motion.cueTime;
    const elapsed = Math.max(0, now - motion.at) / 1000;
    // Ease ordinary timing corrections. Stay within three timetable seconds
    // of the train even when it passes a scheduled dwell without stopping.
    const eased = clamp(diagramTime, motion.cueTime - elapsed * 0.5, motion.cueTime + elapsed * 1.5);
    return clamp(eased, diagramTime - 3, diagramTime + 3);
  }

  snapshot(now) {
    const position = this.positionAt(now);
    const diagramTime = this.timeAt(now, position);
    const heldStation = this.motion?.speed === 0 ? this.motion.stationS : undefined;
    const prediction = this.run.snapshotAt(diagramTime, position, heldStation);
    const cueTime = this.countdownTime(now, diagramTime);
    for (const cue of prediction.upcoming) {
      // A timing correction cannot announce a station before the train reaches it.
      if (!cue.arrived) cue.etaSeconds = Math.max(Math.min(1, cue.etaSeconds), cue.t - cueTime);
    }
    return prediction;
  }

  clamp(s) { return clamp(s, this.minS, this.maxS); }

  stoppedStation(fix) {
    const s = fix.measuredS ?? fix.s, speed = fix.speed ?? this.motion?.speed ?? 0;
    return this.run.stops.find(stop => {
      const held = this.motion?.speed === 0 && this.motion.stationS === stop.s;
      // Position differences inside the platform can measure GPS scatter
      // as motion. A device speed or leaving the hold radius confirms departure.
      const stationary = held ? speed <= 1.2 || fix.speedSource === 'position-difference' : speed <= 0.8;
      return stationary && Math.abs(s - stop.s) <= (held ? STATION_HOLD_RADIUS : STATION_RADIUS) + 1e-6;
    });
  }

  track(fix, now) {
    if (fix.timestamp <= (this.manualSince ?? -Infinity) || fix.timestamp <= (this.latestFix?.timestamp ?? -Infinity) ||
        now - fix.timestamp > PERFORMANCE_GPS_LIMITS.maxAgeMs) return false;
    this.latestFix = fix;
    this.latestReceipt = now;
    if (!this.motion?.paused) this.followFix(fix, now);
    return true;
  }

  followFix(fix, now) {
    const previous = this.motion;
    const before = previous && this.positionAt(now);
    const priorClock = previous && this.countdownTime(now, this.timeAt(now, before));
    let s = this.clamp(fix.s);
    const tolerance = clamp(fix.accuracy, 5, 25);
    const stop = this.stoppedStation(fix);
    const speed = stop ? 0 : fix.speed ?? previous?.speed ?? this.departureSpeed(s);
    // A receiver that read short of the platform can still read short on
    // departure. Keep that station behind the departing train.
    const departing = speed > 0 && previous?.stationS != null && Math.abs(s - previous.stationS) <= STATION_HOLD_RADIUS
      ? this.run.stops.find(stop => stop.s === previous.stationS) : null;
    if (departing && this.sign * (s - departing.s) < 0) s = departing.s;
    if (speed === 0) {
      if (stop) s = stop.s;
      else if (previous?.speed === 0 && Math.abs(s - previous.s) <= tolerance) s = previous.s;
    }
    const seconds = this.run.secondsAt(fix.timestamp);
    const measuredTime = stop
      ? clamp(seconds - this.run.delay, stop.arrivalSeconds, stop.departureSeconds ?? stop.arrivalSeconds)
      : Math.max(departing?.departureSeconds ?? -Infinity, timeAtDistance(this.run, s));
    this.run.delay = Math.round(seconds - measuredTime);
    const age = Math.max(0, now - fix.timestamp) / 1000;
    const atReceipt = this.clamp(s + this.sign * (speed ?? 0) * age);
    const error = before ? before.s - atReceipt : 0;
    const offset = Math.abs(error) <= MAX_BLEND_METERS ? error : 0;
    // Reacquire promptly after an operator correction or tunnel. During
    // ordinary tracking, even the steepest part of the correction must
    // leave some forward velocity when the previous estimate was ahead.
    const reacquiring = previous && (!Number.isFinite(previous.fixAt) || previous.paused || fix.timestamp - previous.fixAt > PERFORMANCE_GPS_LIMITS.maxAgeMs);
    if (reacquiring) this.recoverUntil = now + 650;
    let blendSeconds = 0.25;
    if (this.recoverUntil > now) blendSeconds = (this.recoverUntil - now) / 1000;
    else if (speed > 0) {
      const rate = this.sign * offset > 0 ? speed * 0.65 : Math.max(15, speed * 2);
      blendSeconds = Math.max(0.2, 2 * Math.abs(offset) / rate);
    }
    this.motion = { s: atReceipt, at: now, speed, offset, blendSeconds,
      stationS: (stop ?? departing)?.s, fixAt: fix.timestamp, estimatedSpeed: fix.speed == null || fix.speedSource === 'position-difference', paused: false };
    const resetClock = !previous || stop || reacquiring || Math.abs(error) > MAX_BLEND_METERS || (departing && previous.speed === 0);
    // At a platform the current station is zero. Later cues show their
    // timetable interval from departure, even through an extended dwell.
    this.motion.cueTime = stop?.departureSeconds ?? (resetClock ? this.timeAt(now) : priorClock);
    if (speed > 0) this.lastMovingSpeed = speed;
    this.landed = this.operatorCue = null;
  }

  target(step, now) {
    const t = this.timeAt(now);
    if (step > 0) return this.spots.find(p => p.t > t + 0.001);
    const last = this.spots.findLast(p => p.t <= t + 0.001);
    if (last?.type === 'tunnel_exit') {
      const tunnel = this.run.tunnels.find(tunnel => tunnel.id === last.featureId);
      const s = last.s - this.sign * Math.min(NUDGE_METERS, (tunnel.end - tunnel.start) / 2);
      return { s, t: timeAtDistance(this.run, s), name: last.name, type: 'inside' };
    }
    const dwell = this.run.stops.find(stop => stop.arrivalSeconds <= t && t < (stop.departureSeconds ?? Infinity));
    const from = this.landed && now - this.manualSince < 2000 ? this.landed.t : dwell?.arrivalSeconds ?? t;
    return this.spots.findLast(p => p.t < from - 0.001);
  }

  tunnelAt(s) {
    return this.run.tunnels.find(tunnel => this.sign > 0
      ? tunnel.start <= s && s < tunnel.end : tunnel.start < s && s <= tunnel.end);
  }

  relocate(s, now) {
    const position = this.positionAt(now);
    const stationaryAction = s === position.s;
    const cueTime = stationaryAction ? this.countdownTime(now, this.timeAt(now, position)) : undefined;
    const stationS = stationaryAction ? this.motion?.stationS : undefined;
    const speed = this.motion ? this.motion.speed : position.speed / 3.6;
    this.motion = { s: this.clamp(s), speed, at: now, offset: 0, cueTime, stationS, paused: Boolean(this.motion?.paused) };
    if (speed > 0) this.lastMovingSpeed = speed;
    this.manualSince = now;
    this.landed = this.latestFix = this.operatorCue = null;
    const before = this.tunnelAt(position.s), after = this.tunnelAt(this.motion.s);
    if (before !== after) {
      const id = (after ?? before).id, type = after ? 'tunnel_enter' : 'tunnel_exit';
      this.operatorCue = this.spots.find(point => point.featureId === id && point.type === type);
    }
    this.run.delay = this.run.secondsAt(now) - this.timeAt(now);
  }

  jump(step, now) {
    const point = this.target(step, now);
    if (!point) return false;
    // Before the first measurement, a station skip can use its published
    // dwell. Once positioned on the rail, every skip keeps the operator's pace.
    if (!this.motion && point.type === 'station_arrival') {
      this.run.delay = this.run.secondsAt(now) - point.t;
      this.manualSince = now;
    } else {
      this.relocate(point.s, now);
    }
    this.landed = point;
    if (point.spot) this.operatorCue = point;
    return true;
  }

  nudge(step, now) {
    const { s } = this.positionAt(now);
    const target = this.clamp(s + this.sign * step * NUDGE_METERS);
    if (target === s) return false;
    this.relocate(target, now);
    return true;
  }

  // With no measured movement yet, use the local leg only to seed speed.
  // The current rail position is independent of the published departure time.
  departureSpeed(s) {
    if (this.lastMovingSpeed > 0) return this.lastMovingSpeed;
    const i = this.run.stops.findIndex(stop => this.sign * (stop.s - s) > 0);
    if (i < 1) return 0;
    const a = this.run.stops[i - 1], b = this.run.stops[i];
    return Math.abs(b.s - a.s) / (b.arrivalSeconds - a.departureSeconds);
  }

  hasFreshGps(now) {
    return Number.isFinite(this.motion?.fixAt) && now - this.motion.at <= LIVE_FRESH_MS && now - this.motion.fixAt <= PERFORMANCE_GPS_LIMITS.maxAgeMs;
  }

  needsPlay(now) {
    if (!this.motion) return false;
    if (this.motion.paused) return true;
    // Fresh stationary GPS is still being followed and can be explicitly
    // paused. Once reception stops, one press can start an estimated departure.
    return !this.hasFreshGps(now) && this.positionAt(now).speed === 0;
  }

  togglePlayback(now) {
    const position = this.positionAt(now);
    if (!this.needsPlay(now)) {
      this.relocate(position.s, now);
      this.motion.paused = true;
      return;
    }
    const fix = this.latestFix;
    if (fix && now - this.latestReceipt <= LIVE_FRESH_MS && now - fix.timestamp <= PERFORMANCE_GPS_LIMITS.maxAgeMs && fix.timestamp > (this.manualSince ?? -Infinity)) {
      this.followFix(fix, now);
      this.manualSince = now;
      return;
    }
    this.relocate(position.s, now);
    this.motion.paused = false;
    if (!(this.motion.speed > 0)) {
      this.motion.speed = this.departureSpeed(this.motion.s);
    }
  }
}
