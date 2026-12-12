import { positionAlong, timeAtDistance } from '../../src/simulation.js';
import { LIVE_FRESH_MS, MAX_GPS_SPEED } from '../../src/live-prediction.js';

export const NUDGE_METERS = 25;
const MAX_BLEND_METERS = 150;
const STATION_RADIUS = 25;
const STATION_HOLD_RADIUS = 35;
const PAIR_WINDOW_MS = 20000;
const SPEED_TRANSITION_SECONDS = 5;
export const PERFORMANCE_GPS_LIMITS = {
  singleFixAccuracy: 100, maxAccuracy: 500, maxRouteOffset: 150, routeOffsetFromAccuracy: true,
  reacquireAfterSeconds: 15, speedWindowSeconds: 60, maxAgeMs: 12000, stationJitterMeters: STATION_HOLD_RADIUS,
};
const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
const deviceMoving = fix => fix.speedSource === 'device' && fix.speed >= 1.2;
const freshFix = (timestamp, receivedAt, now) => Number.isFinite(timestamp) &&
  now - receivedAt <= LIVE_FRESH_MS && now - timestamp <= PERFORMANCE_GPS_LIMITS.maxAgeMs;

// The host, iPad and cue relay all sample the same rail distance at the same
// clock time. Losing the phone signal does not start a different clock.
export function railMotionAt(motion, now, startS, endS, run) {
  const age = Math.max(0, now - motion.at) / 1000;
  const sign = Math.sign(endS - startS);
  if (motion.paused) return { s: motion.s, speed: 0 };
  const limit = motion.nextStopS ?? endS;
  const inLeg = s => clamp(s, Math.min(startS, limit), Math.max(startS, limit));
  let s = motion.s + sign * (motion.speed ?? 0) * age;
  let speed = motion.speed == null ? null : motion.speed * 3.6;
  const freshUntil = Math.min(motion.at + LIVE_FRESH_MS, (motion.fixAt ?? motion.at) + PERFORMANCE_GPS_LIMITS.maxAgeMs);
  const freshSeconds = Math.max(0, freshUntil - motion.at) / 1000;
  if (motion.speed > 0 && age > freshSeconds) {
    // Align the timetable to the last measured stretch of track. Ease its clock
    // from the measured pace to real time, keeping distance and speed in sync.
    const from = inLeg(motion.s + sign * motion.speed * freshSeconds);
    if (from === limit) return { s: limit, speed: 0 };
    const time = run?.stops.length >= 2 ? timeAtDistance(run, from) : null;
    if (time === null) return { s: from, speed: 0 };
    const planned = positionAlong(run, time).speed;
    const rate = planned > 0 ? Math.min(3, speed / planned) : 1;
    const elapsed = age - freshSeconds, ramp = Math.min(elapsed, SPEED_TRANSITION_SECONDS);
    const extra = (rate - 1) * ramp * (1 - ramp / (2 * SPEED_TRANSITION_SECONDS));
    const position = positionAlong(run, time + elapsed + extra);
    if (sign * (position.s - limit) >= 0) return { s: limit, speed: 0 };
    s = position.s;
    speed = position.speed * (1 + (rate - 1) * (1 - ramp / SPEED_TRANSITION_SECONDS));
  }
  // Previously saved anchors used a one-second linear correction.
  const weight = motion.blendSeconds > 0 ? Math.max(0, 1 - age / motion.blendSeconds) ** 2 : Math.max(0, 1 - age);
  s = inLeg(s + (motion.offset ?? 0) * weight);
  return { s, speed: s === limit ? 0 : speed };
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
    if (this.motion) return railMotionAt(this.motion, now, this.startS, this.endS, this.run);
    return positionAlong(this.run, this.run.secondsAt(now) - this.run.delay);
  }

  heldStationS(position) {
    if (!this.motion || position.speed !== 0) return;
    if (position.s === this.motion.nextStopS || position.s === this.motion.stationS) return position.s;
  }

  timeAt(now, position) {
    if (!this.motion) return this.run.secondsAt(now) - this.run.delay;
    position ??= this.positionAt(now);
    const s = position.s, held = this.heldStationS(position);
    const stationS = held ?? this.motion.stationS;
    if (stationS != null) {
      const stop = this.run.stops.find(stop => stop.s === stationS);
      if (stop && held != null) return stop.arrivalSeconds;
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
    const heldStation = this.heldStationS(position);
    const prediction = this.run.snapshotAt(diagramTime, position, heldStation);
    if (heldStation != null) prediction.next.station.stopped = true;
    const cueTime = heldStation != null ? prediction.next.station.departureT ?? diagramTime : this.countdownTime(now, diagramTime);
    for (const cue of prediction.upcoming) {
      // A timing correction cannot announce a station before the train reaches it.
      if (!cue.arrived) cue.etaSeconds = Math.max(Math.min(1, cue.etaSeconds), cue.t - cueTime);
    }
    return prediction;
  }

  clamp(s) { return clamp(s, this.minS, this.maxS); }

  restoreMotion(motion, gpsAnchor) {
    this.motion = motion;
    this.gpsAnchor = null;
    this.pendingFix = null;
    this.departureFix = null;
    this.platformAnchor = null;
    if (Number.isFinite(gpsAnchor?.timestamp) && Number.isFinite(gpsAnchor.receivedAt) && Number.isFinite(gpsAnchor.meters)) {
      this.gpsAnchor = gpsAnchor;
    } else if (Number.isFinite(motion.fixAt)) {
      // Older sessions only stored the latency-corrected rail position.
      const age = Math.max(0, motion.at - motion.fixAt) / 1000;
      const s = this.clamp(motion.s - this.sign * (motion.speed ?? 0) * age);
      this.gpsAnchor = { timestamp: motion.fixAt, receivedAt: motion.at, meters: Math.abs(motion.s - s) };
    }
    if (this.gpsAnchor && motion.nextStopS == null) {
      motion.nextStopS = (motion.speed === 0 ? motion.stationS : null) ?? this.nextStopAfter(motion.s)?.s ?? this.endS;
    }
  }

  gpsLost(now) {
    const anchor = this.gpsAnchor;
    return Boolean(anchor && !freshFix(anchor.timestamp, anchor.receivedAt, now));
  }

  estimatedMeters(now) {
    const motion = this.motion, meters = this.gpsAnchor?.meters ?? 0;
    if (!motion || motion.paused) return meters;
    const { s } = railMotionAt({ ...motion, offset: 0 }, now, this.startS, this.endS, this.run);
    return meters + Math.abs(s - motion.s);
  }

  estimateStatus(now) {
    if (!this.gpsLost(now)) return null;
    const seconds = Math.max(0, Math.floor((now - this.gpsAnchor.timestamp) / 1000));
    const sampledAt = this.gpsAnchor.timestamp + seconds * 1000;
    return { seconds, meters: seconds ? Math.round(this.estimatedMeters(sampledAt)) : 0,
      confirming: Boolean(this.pendingFix && now - this.pendingFix.timestamp <= PAIR_WINDOW_MS) };
  }

  platformAt(s) {
    return this.run.stops.find(stop => Math.abs(s - stop.s) <= STATION_RADIUS + 1e-6);
  }

  nextStopAfter(s) {
    return this.run.stops.find(stop => this.sign * (stop.s - s) > 0);
  }

  rejectFix(timestamp) {
    if (this.pendingFix && timestamp > this.pendingFix.timestamp) this.pendingFix = null;
    if (this.departureFix && timestamp > this.departureFix.timestamp) this.departureFix = null;
  }

  confirmedDepartureSpeed(stop, fix) {
    const s = fix.measuredS ?? fix.s;
    // A stopped phone can be in a carriage on either side of the mapped station.
    if (!this.platformAnchor && fix.speed != null && fix.speed <= 0.8 && fix.accuracy <= STATION_RADIUS && Math.abs(s - stop.s) <= STATION_HOLD_RADIUS) {
      this.platformAnchor = { stationS: stop.s, s };
      this.departureFix = null;
    }
    const origin = this.platformAnchor?.stationS === stop.s ? this.platformAnchor.s : stop.s;
    const offset = this.sign * (s - origin);
    const reportsStopped = fix.speedSource === 'device' && fix.speed <= 0.8;
    if (stop.s === this.endS || offset < 0 || (reportsStopped && offset <= Math.max(4, fix.accuracy))) {
      this.departureFix = null;
      return;
    }
    const first = this.departureFix;
    if (first && !(offset <= STATION_RADIUS && deviceMoving(fix) && !deviceMoving(first))) {
      const seconds = (fix.timestamp - first.timestamp) / 1000;
      const firstOffset = this.sign * ((first.measuredS ?? first.s) - origin);
      const advance = offset - firstOffset;
      const noise = Math.max(3, (first.accuracy + fix.accuracy) / 4);
      const movingSpeeds = deviceMoving(first) && deviceMoving(fix);
      const limit = movingSpeeds ? Math.max(first.speed, fix.speed) : MAX_GPS_SPEED;
      if (seconds > 0 && seconds * 1000 <= PAIR_WINDOW_MS && offset >= (this.departureMidpoint ?? firstOffset) - noise && advance <= limit * seconds + noise) {
        // Keep the first point across a burst so even slow, steady forward travel accumulates.
        if (seconds < 1 || advance <= noise) return;
        const onPlatform = this.platformAnchor?.stationS === stop.s && firstOffset <= STATION_RADIUS &&
          offset >= 8 && Math.max(first.accuracy, fix.accuracy) <= STATION_RADIUS;
        const clearance = Math.max(STATION_HOLD_RADIUS, first.accuracy, fix.accuracy);
        const outside = firstOffset > clearance && offset > clearance;
        const uncertainty = reportsStopped ? first.accuracy + fix.accuracy : Math.max(first.accuracy, fix.accuracy);
        const coordinateTrend = seconds >= 2 && this.departureMidpoint != null && offset > this.departureMidpoint + noise
          && advance >= Math.max(12, uncertainty);
        if ((movingSpeeds && onPlatform) || (outside && !reportsStopped) || (coordinateTrend &&
            (offset > STATION_HOLD_RADIUS || (onPlatform && fix.speedSource !== 'device')))) {
          this.departureFix = null;
          return Math.min(MAX_GPS_SPEED, advance / seconds);
        }
        // A receiver with no speed field may need several fixes to clear its error radius.
        if (!movingSpeeds) {
          this.departureMidpoint ??= offset;
          return;
        }
      }
    }
    this.departureFix = fix;
    this.departureMidpoint = null;
  }

  stationForFix(fix, position, acquire, measuredS) {
    let next = this.run.stops.find(stop => stop.s === this.motion?.nextStopS);
    const remaining = next && this.sign * (next.s - measuredS);
    if (acquire) {
      this.departureFix = null;
      // A confirmed recovery several stations away must not replay old stops.
      // A reading just across the expected platform still belongs to this stop.
      const atTerminus = this.motion?.speed === 0 && this.motion.stationS === this.endS;
      if (!atTerminus && (remaining > STATION_RADIUS || remaining < -MAX_BLEND_METERS)) next = null;
    }
    let stop;
    if (!next) stop = this.platformAt(measuredS);
    else {
      const held = this.heldStationS(position) === next.s;
      const measuredHold = held && this.motion.speed === 0 && this.motion.stationS === next.s;
      if (measuredHold || remaining <= (held ? STATION_HOLD_RADIUS : STATION_RADIUS) + 1e-6) stop = next;
    }
    const departureSpeed = stop && this.confirmedDepartureSpeed(stop, fix);
    const departed = departureSpeed ? stop : null;
    if (departed) {
      stop = this.platformAt(measuredS);
      if (stop === departed) stop = null;
      next = this.nextStopAfter(departed.s);
    }
    if (!stop || departed) {
      this.departureFix = null;
      this.platformAnchor = null;
    }
    const nextStopS = stop?.s ?? next?.s ?? this.nextStopAfter(measuredS)?.s ?? this.endS;
    return { stop, departed, departureSpeed, nextStopS };
  }

  confirmRecovery(fix, previous, relocated) {
    if (!previous) return null;
    const seconds = (fix.timestamp - previous.timestamp) / 1000;
    // Stationary fixes on opposite sides of one platform corroborate a stop.
    const previousS = previous.measuredS ?? previous.s, measuredS = fix.measuredS ?? fix.s;
    const from = previous.speed > 1.2 ? previousS : this.platformAt(previousS)?.s ?? previousS;
    const to = fix.speed > 1.2 ? measuredS : this.platformAt(measuredS)?.s ?? measuredS;
    const advance = this.sign * (to - from);
    const noise = clamp(Math.max(previous.accuracy, fix.accuracy), 3, STATION_RADIUS);
    let limit = MAX_GPS_SPEED;
    if (fix.accuracy > PERFORMANCE_GPS_LIMITS.singleFixAccuracy && fix.speedSource === 'device' && previous.speedSource === 'device') {
      limit = Math.min(limit, Math.max(previous.speed, fix.speed) + 3);
    }
    if (seconds <= 0 || seconds * 1000 > PAIR_WINDOW_MS || advance < -noise || advance > limit * seconds + noise) return null;
    if (!relocated || (fix.speed != null && fix.speedSource !== 'position-difference')) return fix;
    // A large relocation is not travelled distance. Derive missing speed only
    // from the corroborating pair, never from the pre-outage position.
    const speed = seconds >= 2 ? (advance <= noise ? 0 : Math.min(MAX_GPS_SPEED, advance / seconds)) : null;
    return { ...fix, speed, speedSource: speed == null ? null : 'position-difference' };
  }

  checkSpeed(fix) {
    const s = fix.measuredS ?? fix.s;
    // Keep raw, accepted receiver samples. Comparing against a corrected speed
    // here would let a stuck device alternate between zero and its old speed.
    this.paceSamples = (this.paceSamples ?? []).filter(sample => fix.timestamp - sample.timestamp <= PAIR_WINDOW_MS);
    const first = this.paceSamples.findLast(sample => fix.timestamp - sample.timestamp >= 6000) ?? this.paceSamples[0];
    const last = this.paceSamples.at(-1);
    if (!last || fix.timestamp - last.timestamp >= 1000) {
      this.paceSamples.push({ s, speed: fix.speed, speedSource: fix.speedSource, accuracy: fix.accuracy, timestamp: fix.timestamp });
    }
    const seconds = first ? (fix.timestamp - first.timestamp) / 1000 : 0;
    const steady = seconds >= 4 && Math.abs(s - first.s) <= 3 && this.paceSamples.every(sample =>
      sample.timestamp < first.timestamp || Math.abs(sample.s - first.s) <= 3);
    if (fix.accuracy > PERFORMANCE_GPS_LIMITS.singleFixAccuracy && fix.speedSource !== 'device' && !fix.speed) {
      // Movement can fit entirely inside a coarse error circle. Carry the
      // timetable pace until a speed or a stationary series is observable.
      return { ...fix, speed: steady ? 0 : null, speedSource: steady ? 'position-difference' : null };
    }
    if (fix.speedSource !== 'device' || first?.speedSource !== 'device' || !(fix.speed > 0) || seconds < 4) return fix;
    const advance = Math.max(0, this.sign * (s - first.s));
    const noise = Math.max(4, first.accuracy + fix.accuracy);
    let sustained = fix.speed;
    for (const sample of this.paceSamples) {
      if (sample.timestamp >= first.timestamp) sustained = Math.min(sustained, sample.speedSource === 'device' ? sample.speed : 0);
    }
    if (sustained * seconds <= advance + (steady ? 3 : noise) + 2 * seconds) return fix;
    return { ...fix, speed: advance <= noise ? 0 : advance / seconds, speedSource: 'position-difference' };
  }

  track(fix, now) {
    if (fix.timestamp <= (this.manualSince ?? -Infinity) || fix.timestamp <= (this.gpsAnchor?.timestamp ?? -Infinity) ||
        fix.timestamp <= (this.pendingFix?.timestamp ?? -Infinity) ||
        now - fix.timestamp > PERFORMANCE_GPS_LIMITS.maxAgeMs || fix.accuracy > PERFORMANCE_GPS_LIMITS.maxAccuracy) return false;
    let acquire = !this.gpsAnchor || (this.motion?.assisted && fix.accuracy <= PERFORMANCE_GPS_LIMITS.singleFixAccuracy);
    let distant = false;
    if (this.gpsLost(now)) {
      // Two delayed measurements can both have been taken before the first
      // one arrived. Compare positions at capture time in that case too.
      let expected = this.positionAt(fix.timestamp).s;
      if (fix.timestamp < this.motion.at) {
        const measuredS = this.motion.s - this.sign * this.gpsAnchor.meters;
        const elapsed = (fix.timestamp - this.gpsAnchor.timestamp) / 1000;
        expected = this.clamp(measuredS + this.sign * (this.motion.speed ?? 0) * elapsed);
      }
      distant = Math.abs((fix.measuredS ?? fix.s) - expected) > MAX_BLEND_METERS;
    }
    if (distant || fix.accuracy > PERFORMANCE_GPS_LIMITS.singleFixAccuracy) {
      const previous = this.pendingFix ?? (distant ? null : this.latestFix);
      const confirmed = this.confirmRecovery(fix, previous, distant || !this.latestFix);
      if (!confirmed) {
        this.pendingFix = fix;
        this.departureFix = null;
        return false;
      }
      fix = confirmed;
      if (distant) acquire = true;
    }
    this.pendingFix = null;
    if (acquire) this.paceSamples = [];
    fix = this.checkSpeed(fix);
    this.latestFix = fix;
    this.gpsAnchor = { timestamp: fix.timestamp, receivedAt: now, meters: 0 };
    if (!this.motion?.paused) this.followFix(fix, now, acquire);
    return true;
  }

  followFix(fix, now, acquire = false) {
    const previous = this.motion;
    const before = previous && this.positionAt(now);
    const priorClock = previous && this.countdownTime(now, this.timeAt(now, before));
    let s = this.clamp(fix.s);
    const assisted = fix.accuracy > PERFORMANCE_GPS_LIMITS.singleFixAccuracy;
    const gpsWeight = Math.min(1, PERFORMANCE_GPS_LIMITS.singleFixAccuracy / Math.max(1, fix.accuracy));
    const seconds = this.run.secondsAt(fix.timestamp);
    if (assisted) {
      const raw = this.clamp(fix.measuredS ?? fix.s);
      const planned = previous?.speed === 0 ? previous.s : positionAlong(this.run, seconds - this.run.delay).s;
      // A corroborated fix on another leg can re-establish the timetable delay.
      // Within its error radius, give the delayed timetable more weight as GPS degrades.
      const error = planned - raw;
      const agreement = clamp(2 - Math.abs(error) / fix.accuracy, 0, 1);
      s = raw + error * (1 - gpsWeight) * agreement;
    }
    const tolerance = assisted ? fix.accuracy : clamp(fix.accuracy, 5, 25);
    const { stop, departed, departureSpeed, nextStopS } = this.stationForFix(fix, before, acquire, assisted ? s : fix.measuredS ?? fix.s);
    const measuredSpeed = departureSpeed && !(fix.speedSource === 'device' && fix.speed > 0) ? departureSpeed : fix.speed;
    const diagramSpeed = this.scheduledSpeed(s);
    const still = measuredSpeed == null && previous?.speed === 0 && Math.abs(previous.s - s) <= fix.accuracy;
    let speed = measuredSpeed ?? diagramSpeed;
    if (assisted && speed > 0) speed = speed * gpsWeight + diagramSpeed * (1 - gpsWeight);
    if (stop || still) speed = 0;
    // A receiver that read short of the platform can still read short on
    // departure. Keep that station behind the departing train.
    let departing = departed;
    if (!departing && speed > 0 && previous?.stationS != null && Math.abs(s - previous.stationS) <= STATION_HOLD_RADIUS) {
      departing = this.run.stops.find(stop => stop.s === previous.stationS);
    }
    if (departing && this.sign * (s - departing.s) < 0) s = departing.s;
    if (speed === 0) {
      if (stop) s = stop.s;
      else if (previous?.speed === 0 && Math.abs(s - previous.s) <= tolerance) s = previous.s;
    }
    const measuredTime = stop
      ? clamp(seconds - this.run.delay, stop.arrivalSeconds, stop.departureSeconds ?? stop.arrivalSeconds)
      : Math.max(departing?.departureSeconds ?? -Infinity, timeAtDistance(this.run, s));
    this.run.delay = Math.round(seconds - measuredTime);
    const age = Math.max(0, now - fix.timestamp) / 1000;
    const atReceipt = clamp(s + this.sign * speed * age, Math.min(this.startS, nextStopS), Math.max(this.startS, nextStopS));
    this.gpsAnchor.meters = Math.abs(atReceipt - s);
    const error = before ? before.s - atReceipt : 0;
    const offset = !stop && Math.abs(error) <= MAX_BLEND_METERS ? error : 0;
    // Reacquire promptly after an operator correction or tunnel. During
    // ordinary tracking, even the steepest part of the correction must
    // leave some forward velocity when the previous estimate was ahead.
    const reacquiring = previous && (acquire || !Number.isFinite(previous.fixAt) || previous.paused || fix.timestamp - previous.fixAt > PERFORMANCE_GPS_LIMITS.maxAgeMs);
    if (reacquiring) this.recoverUntil = now + 650;
    let blendSeconds = 0.25;
    if (this.recoverUntil > now) blendSeconds = (this.recoverUntil - now) / 1000;
    else if (speed > 0) {
      const rate = this.sign * offset > 0 ? speed * 0.65 : Math.max(15, speed * 2);
      blendSeconds = Math.max(0.2, 2 * Math.abs(offset) / rate);
    }
    this.motion = { s: atReceipt, at: now, speed, offset, blendSeconds, nextStopS,
      stationS: (stop ?? departing)?.s, fixAt: fix.timestamp, assisted,
      estimatedSpeed: measuredSpeed !== fix.speed || fix.speed == null || fix.speedSource === 'position-difference', paused: false };
    const resetClock = !previous || stop || reacquiring || Math.abs(error) > MAX_BLEND_METERS || (departing && previous.speed === 0);
    // At a platform the current station is zero. Later cues show their
    // timetable interval from departure, even through an extended dwell.
    this.motion.cueTime = stop?.departureSeconds ?? (resetClock ? this.timeAt(now) : priorClock);
    this.landed = this.operatorCue = null;
  }

  target(step, now) {
    const position = this.positionAt(now), t = this.timeAt(now, position);
    const inside = this.tunnelAt(position.s);
    if (inside) {
      if (step > 0) return this.spots.find(p => p.featureId === inside.id && p.type === 'tunnel_exit');
      const i = this.spots.findIndex(p => p.featureId === inside.id && p.type === 'tunnel_enter');
      const entrance = this.spots[i].s;
      const gap = Math.abs(entrance - (this.spots[i - 1]?.s ?? this.startS));
      const s = entrance - this.sign * Math.min(NUDGE_METERS, gap / 2);
      return { s, t: timeAtDistance(this.run, s), name: inside.name, type: 'before_entrance' };
    }
    const passed = point => point.type === 'tunnel_enter' || point.type === 'tunnel_exit'
      ? this.sign * (position.s - point.s) >= 0 : point.t <= t + 0.001;
    if (step > 0) return this.spots.find(point => !passed(point));
    const last = this.spots.findLast(passed);
    if (last?.type === 'tunnel_exit') {
      const tunnel = this.run.tunnels.find(tunnel => tunnel.id === last.featureId);
      const metersToExit = Math.min(NUDGE_METERS, (tunnel.end - tunnel.start) / 2);
      const s = last.s - this.sign * metersToExit;
      return { s, t: timeAtDistance(this.run, s), name: last.name, type: 'inside', metersToExit };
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
    // Carry only dead-reckoned travel across a pause, nudge or spot jump.
    if (this.gpsAnchor) this.gpsAnchor.meters = this.estimatedMeters(now);
    this.pendingFix = null;
    this.departureFix = null;
    this.platformAnchor = null;
    this.paceSamples = [];
    const stationaryAction = s === position.s;
    const cueTime = stationaryAction ? this.countdownTime(now, this.timeAt(now, position)) : undefined;
    const held = stationaryAction ? this.heldStationS(position) : undefined;
    const stationS = stationaryAction ? held ?? this.motion?.stationS : undefined;
    const speed = held != null ? 0 : position.speed == null ? null : position.speed / 3.6;
    const nextStopS = this.gpsAnchor ? held ?? this.nextStopAfter(s)?.s ?? this.endS : undefined;
    this.motion = { s: this.clamp(s), speed, at: now, offset: 0, cueTime, stationS, nextStopS, paused: Boolean(this.motion?.paused) };
    this.manualSince = now;
    this.landed = this.latestFix = this.operatorCue = null;
    const before = this.tunnelAt(position.s), after = this.tunnelAt(this.motion.s);
    if (before !== after) {
      const id = (after ?? before).id, type = after ? 'tunnel_enter' : 'tunnel_exit';
      this.operatorCue = this.spots.find(point => point.featureId === id && point.type === type);
    }
    this.run.delay = this.run.secondsAt(now) - this.timeAt(now);
  }

  jump(step, now, point = this.target(step, now)) {
    if (!point) return false;
    // Before the first measurement, a station skip can use its published
    // dwell. Once positioned on the rail, every skip keeps the operator's pace.
    if (!this.motion && point.type === 'station_arrival') {
      this.run.delay = this.run.secondsAt(now) - point.t;
      this.manualSince = now;
    } else {
      this.relocate(point.s, now);
      if (this.gpsAnchor && (point.type === 'station_arrival' || point.type === 'terminal_arrival')) {
        Object.assign(this.motion, { speed: 0, stationS: point.s, nextStopS: point.s });
      }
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

  scheduledSpeed(s) {
    return positionAlong(this.run, timeAtDistance(this.run, this.clamp(s))).speed / 3.6;
  }

  // Manual departure from a platform needs a starting speed for that leg.
  departureSpeed(s) {
    const planned = this.scheduledSpeed(s);
    if (planned > 0) return planned;
    const i = this.run.stops.findIndex(stop => this.sign * (stop.s - s) > 0);
    if (i < 1) return 0;
    const a = this.run.stops[i - 1], b = this.run.stops[i];
    return Math.abs(b.s - a.s) / (b.arrivalSeconds - a.departureSeconds);
  }

  hasFreshGps(now) {
    return freshFix(this.motion?.fixAt, this.motion?.at, now);
  }

  needsPlay(now) {
    if (!this.motion) return false;
    if (this.motion.paused) return true;
    // A platform hold can always be released by the operator. Between stops,
    // fresh stationary GPS can still be explicitly paused.
    const position = this.positionAt(now);
    return this.heldStationS(position) != null || (!this.hasFreshGps(now) && position.speed === 0);
  }

  togglePlayback(now) {
    const position = this.positionAt(now);
    const held = this.heldStationS(position);
    if (held === this.endS) return;
    if (!this.needsPlay(now)) {
      this.relocate(position.s, now);
      this.motion.paused = true;
      return;
    }
    const fix = this.latestFix;
    if (held == null && fix && !this.gpsLost(now) && fix.timestamp > (this.manualSince ?? -Infinity)) {
      this.followFix(fix, now, true);
      this.manualSince = now;
      return;
    }
    this.relocate(position.s, now);
    this.motion.paused = false;
    if (held != null) this.motion.nextStopS = this.nextStopAfter(held)?.s;
    this.motion.speed = this.departureSpeed(this.motion.s);
  }
}
