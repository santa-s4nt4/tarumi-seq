import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PerformanceRun, NUDGE_METERS, PERFORMANCE_GPS_LIMITS } from '../dev/ommf/performance-run.js';
import { LivePrediction } from '../src/live-prediction.js';
import { LiveTimetable } from '../src/live-timetable.js';
import { positionAlong, timeAtDistance } from '../src/simulation.js';
import { xy, latLon } from '../src/geometry.js';

const read = name => JSON.parse(readFileSync(new URL('../public/data/' + name + '.json', import.meta.url)));
const railway = read('railway-route'), stations = read('stations').stations, timetable = read('timetable-reference');
const now = Date.parse('2026-11-21T12:00:00+09:00');
function courseFor(direction = 'front') {
  const fleet = new LiveTimetable(timetable, railway, stations);
  fleet.at(now);
  return new PerformanceRun(fleet.runs.find(run => run.train.direction === direction));
}
const near = (value, expected) => assert.ok(Math.abs(value - expected) < 0.01, `${value} ≈ ${expected}`);

for (const direction of ['front', 'back']) {
  test(direction + ' stops at a booked platform within 25 m despite GPS speed and requires onward movement to depart', () => {
    const course = courseFor(direction), { sign } = course;
    const stop = course.run.stops[1];
    const fix = (meters, speed, elapsed, speedSource = 'device') => {
      const timestamp = now + elapsed;
      course.track({ s: stop.s + sign * meters, speed, speedSource, accuracy: 3, timestamp }, timestamp);
      return course.snapshot(timestamp);
    };
    assert.equal(fix(-30, 8, 0).next.station.arrived, false);
    assert.equal(fix(-26, 0, 1000).next.station.arrived, false);
    const arrived = fix(-25, 8, 2000);
    near(arrived.position.s, stop.s);
    assert.equal(arrived.position.speedKmh, 0);
    assert.equal(arrived.next.station.name, stop.name);
    assert.equal(arrived.next.station.arrived, true);
    assert.equal(arrived.next.station.etaSeconds, 0);
    const next = arrived.upcoming.find(event => event.type === 'station' && !event.arrived);
    near(next.etaSeconds, next.t - stop.departureSeconds);
    for (const [elapsed, meters, speed, source] of [[3000, 25, 0.5, 'device'], [4000, 31, 1, 'device'], [5000, -18, 4, 'position-difference']]) {
      const snapshot = fix(meters, speed, elapsed, source);
      near(snapshot.position.s, stop.s);
      assert.equal(snapshot.position.speedKmh, 0);
      assert.equal(snapshot.next.station.arrived, true);
      near(snapshot.upcoming.find(event => event.id === next.id).etaSeconds, next.etaSeconds);
    }
    for (const [ms, meters] of [[6000, -12], [7000, 35], [8000, 44], [9000, 21], [10000, 38], [10100, 39]]) {
      const held = fix(meters, 5, ms);
      near(held.position.s, stop.s);
      assert.equal(held.position.speedKmh, 0);
      assert.equal(held.next.station.arrived, true);
    }
    const leaving = fix(45, 5, 11000);
    assert.equal(leaving.next.station.name, next.name);
    near(leaving.next.station.etaSeconds, next.etaSeconds);
    assert.equal(leaving.position.speedKmh, 18);
    assert.ok(sign * (course.positionAt(now + 12000).s - stop.s) > 0);
  });

  test(direction + ' recognises the origin and terminus from either side, even without a timetable dwell', () => {
    for (const which of [0, -1]) {
      const course = courseFor(direction), stop = course.run.stops.at(which);
      course.track({ s: stop.s + (which === 0 ? -1 : 1) * course.sign * 25, speed: 0, accuracy: 3, timestamp: now }, now);
      const snapshot = course.snapshot(now);
      assert.equal(snapshot.next.station.name, stop.name);
      assert.equal(snapshot.next.station.arrived, true);
      assert.equal(snapshot.next.station.etaSeconds, 0);
      near(snapshot.position.s, stop.s);
    }
  });

  test(direction + ' stops a GPS crossing with no platform sample, including on reacquisition', () => {
    const course = courseFor(direction), stop = course.run.stops[1];
    const fix = (meters, seconds) => course.track({ s: stop.s + course.sign * meters, speed: 10, accuracy: 4,
      timestamp: now + seconds * 1000 }, now + seconds * 1000);
    assert.ok(fix(-500, 0));
    assert.equal(fix(39, 12), false);
    assert.ok(fix(49, 13));
    assert.deepEqual(course.positionAt(now + 13000), { s: stop.s, speed: 0 });
    assert.equal(course.snapshot(now + 13000).next.station.stopped, true);
    assert.ok(fix(59, 14));
    assert.equal(course.snapshot(now + 14000).next.station.name, course.run.stops[2].name);
    assert.equal(course.positionAt(now + 15000).speed, 36);
  });

  test(direction + ' can leave an estimated station stop by pressing play during GPS loss', () => {
    const course = courseFor(direction), stop = course.run.stops[1];
    course.track({ s: stop.s - course.sign * 60, speed: 10, accuracy: 4, timestamp: now }, now);
    const later = now + 90000;
    assert.deepEqual(course.positionAt(later), { s: stop.s, speed: 0 });
    assert.equal(course.snapshot(later).next.station.stopped, true);
    assert.equal(course.needsPlay(later), true);
    course.togglePlayback(later);
    assert.equal(course.motion.nextStopS, course.run.stops[2].s);
    const next = course.run.stops[2];
    const pace = Math.abs(next.s - stop.s) / (next.arrivalSeconds - stop.departureSeconds);
    near(course.positionAt(later + 2000).s, stop.s + course.sign * 2 * pace);
    assert.equal(course.snapshot(later + 5000).next.station.name, course.run.stops[2].name);
  });

  test(direction + ' holds the booked terminus through noisy GPS, lost reception and a reload', () => {
    const course = courseFor(direction), stop = course.run.stops.at(-1);
    course.track({ s: stop.s - course.sign * 25, speed: 12, accuracy: 4, timestamp: now }, now);
    const restored = courseFor(direction);
    restored.restoreMotion(structuredClone(course.motion), structuredClone(course.gpsAnchor));
    for (const [meters, seconds] of [[15, 2], [-280, 30], [-270, 31]]) {
      restored.track({ s: stop.s + course.sign * meters, speed: 9, accuracy: 4, timestamp: now + seconds * 1000 }, now + seconds * 1000);
    }
    restored.togglePlayback(now + 60000);
    assert.deepEqual(restored.positionAt(now + 61000), { s: stop.s, speed: 0 });
    assert.equal(restored.snapshot(now + 61000).next.station.stopped, true);
  });

  test(direction + ' accepts stationary fixes alternating across the platform without reversing the train', () => {
    const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
    const stop = course.run.stops[1];
    for (const [i, offset] of [24, -24, 22, -23].entries()) {
      const [longitude, latitude] = gps.profile.coordinateAt(stop.s + course.sign * offset);
      const timestamp = now + 100 * i;
      assert.ok(gps.accept({ timestamp, coords: { longitude, latitude, accuracy: 3, speed: 0 } }, timestamp, PERFORMANCE_GPS_LIMITS));
      assert.ok(course.track(gps.fix, timestamp));
      near(course.positionAt(timestamp).s, stop.s);
      assert.equal(course.snapshot(timestamp).next.station.arrived, true);
    }
  });

  test(direction + ' uses the remaining timetable interval despite fluctuating GPS speeds', () => {
    const course = courseFor(direction), { sign } = course;
    const [a, b] = course.run.stops, s = (a.s + b.s) / 2;
    let previous;
    for (const [i, speed] of [1, 15, 0.2, 12, 0, 9].entries()) {
      const time = now + 200 * i;
      course.track({ s: s + sign * i, speed, accuracy: 5, timestamp: time }, time);
      const { next, position } = course.snapshot(time);
      const planned = b.arrivalSeconds - timeAtDistance(course.run, position.s);
      assert.ok(Math.abs(next.station.etaSeconds - planned) <= 3);
      if (previous !== undefined) assert.ok(Math.abs(next.station.etaSeconds - previous) < 1);
      else near(next.station.etaSeconds, planned);
      near(position.speedKmh, speed * 3.6);
      previous = next.station.etaSeconds;
    }
  });

  test(direction + ' keeps moving through GPS corrections received every 100 ms', () => {
    const course = courseFor(direction), { sign } = course, speed = 10;
    const s = (course.startS + course.endS) / 2;
    course.track({ s, speed, timestamp: now, accuracy: 5 }, now);
    let previous = course.positionAt(now + 980).s;
    for (let elapsed = 0; elapsed <= 5000; elapsed += 20) {
      const time = now + 1000 + elapsed;
      if (elapsed % 100 === 0) {
        const before = course.positionAt(time).s;
        // The estimate is initially one second ahead of the measured train.
        course.track({ s: s + sign * speed * elapsed / 1000, speed, timestamp: time, accuracy: 5 }, time);
        near(course.positionAt(time).s, before);
      }
      const position = course.positionAt(time);
      assert.ok(sign * (position.s - previous) >= 0.069);
      assert.equal(position.speed, 36);
      previous = position.s;
    }
    near(previous, s + sign * 50);
  });

  test(direction + ' uses the capture time of a delayed fix to locate the train at display time', () => {
    const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
    const s = (course.startS + course.endS) / 2;
    const [longitude, latitude] = gps.profile.coordinateAt(s);
    const position = { timestamp: now - 3600, coords: { longitude, latitude, accuracy: 5, speed: 12 } };
    assert.ok(gps.accept(position, now, PERFORMANCE_GPS_LIMITS));
    assert.ok(course.track(gps.fix, now));
    near(course.positionAt(now).s, s + course.sign * 12 * 3.6);
    near(course.positionAt(now + 2000).s, s + course.sign * 12 * 5.6);
    assert.ok(course.hasFreshGps(now));
    assert.equal(course.hasFreshGps(now + 3100), false);
    const expired = now + PERFORMANCE_GPS_LIMITS.maxAgeMs + 100;
    assert.equal(gps.accept({ ...position, timestamp: now }, expired, PERFORMANCE_GPS_LIMITS), false);
    assert.equal(course.track({ ...gps.fix, timestamp: now }, expired), false);
  });

  test(direction + ' returns from a stale high speed to the local timetable, brakes at the next station and reacquires GPS', () => {
    const course = courseFor(direction), sign = course.sign;
    const s = (course.run.stops[0].s + course.run.stops[1].s) / 2;
    course.track({ s, speed: 30, timestamp: now, accuracy: 5 }, now);
    assert.equal(course.positionAt(now + 2000).speed, 108);
    const coast = course.positionAt(now + 30000);
    assert.ok(coast.speed > 0 && coast.speed < 108);
    near(coast.speed, positionAlong(course.run, timeAtDistance(course.run, coast.s)).speed);
    near((course.positionAt(now + 30100).s - coast.s) * sign * 36, coast.speed);

    const received = now + 30500;
    const before = course.positionAt(received).s;
    const measured = before - sign * 80;
    assert.ok(course.track({ s: measured, speed: 12.5, timestamp: now + 30000, accuracy: 5 }, received));
    near(course.positionAt(received).s, before);
    near(course.positionAt(received + 1000).s, measured + sign * 18.75);
    const replica = new PerformanceRun(course.run);
    replica.motion = JSON.parse(JSON.stringify(course.motion));
    assert.deepEqual(replica.snapshot(received + 60000), course.snapshot(received + 60000));
    const stop = course.run.stops[1];
    const held = course.snapshot(received + 3600000);
    assert.deepEqual(course.positionAt(received + 3600000), { s: stop.s, speed: 0 });
    assert.equal(held.next.station.name, stop.name);
    assert.equal(held.next.station.arrived, true);
    assert.equal(held.next.station.etaSeconds, 0);
    assert.deepEqual(replica.snapshot(received + 3600000), held);
    assert.equal(course.estimateStatus(received + 3600000).meters, Math.round(Math.abs(stop.s - measured)));
  });

  test(direction + ' counts estimated travel since capture across stops, manual jumps and reloads', () => {
    const course = courseFor(direction), s = course.startS + course.sign * 1500;
    const status = (seconds, meters) => ({ seconds, meters, confirming: false });
    assert.equal(course.estimateStatus(now), null);
    course.track({ s, speed: 9, timestamp: now, accuracy: 4 }, now + 2000);
    assert.equal(course.estimateStatus(now + 4500), null);
    const travelled = Math.abs(course.positionAt(now + 20000).s - s);
    assert.deepEqual(course.estimateStatus(now + 20000), status(20, Math.round(travelled)));
    assert.deepEqual(course.estimateStatus(now + 20800), status(20, Math.round(travelled)));
    course.togglePlayback(now + 20000);
    course.nudge(1, now + 21000);
    course.jump(1, now + 23000);
    assert.deepEqual(course.estimateStatus(now + 30000), status(30, Math.round(travelled)));
    const restored = courseFor(direction);
    restored.restoreMotion(structuredClone(course.motion), structuredClone(course.gpsAnchor));
    assert.deepEqual(restored.estimateStatus(now + 30000), status(30, Math.round(travelled)));
    restored.togglePlayback(now + 30000);
    const resumed = Math.abs(restored.positionAt(now + 35000).s - restored.motion.s);
    assert.ok(resumed > 0);
    assert.deepEqual(restored.estimateStatus(now + 35000), status(35, Math.round(travelled + resumed)));
    const end = courseFor(direction);
    end.track({ s: end.endS - end.sign * 35, speed: 9, timestamp: now, accuracy: 4 }, now);
    assert.deepEqual(end.estimateStatus(now + 60000), status(60, 35));
  });

  test(direction + ' requires consecutive plausible measurements for a distant GPS recovery', () => {
    const course = courseFor(direction), s = course.startS + course.sign * 1500;
    const fix = (meters, seconds) => ({ s: s + course.sign * meters, timestamp: now + seconds * 1000, speed: 9, accuracy: 4 });
    const put = (meters, seconds) => course.track(fix(meters, seconds), now + seconds * 1000);
    assert.ok(put(0, 0));
    const motion = course.motion, delay = course.run.delay;
    const uninterrupted = course.positionAt(now + 43000);
    assert.equal(put(900, 20), false);
    assert.deepEqual(course.estimateStatus(now + 20000), { seconds: 20, meters: Math.round(Math.abs(course.positionAt(now + 20000).s - s)), confirming: true });
    assert.equal(put(909, 20), false); // Same capture time.
    assert.equal(course.track(fix(909, 19), now + 20000), false);
    assert.equal(put(800, 21), false); // Backwards beyond GPS accuracy.
    assert.equal(put(1150, 22), false); // Too fast to be the same train.
    assert.equal(course.estimateStatus(now + 30500).confirming, true);
    assert.equal(course.estimateStatus(now + 42500).confirming, false);
    assert.equal(put(1200, 43), false); // Previous candidate expired.
    assert.equal(course.motion, motion);
    assert.equal(course.run.delay, delay);
    assert.deepEqual(course.positionAt(now + 43000), uninterrupted);
    assert.ok(put(1290, 53)); // The returning GPS only updates once every ten seconds.
    near(course.positionAt(now + 53000).s, s + course.sign * 1290);
    assert.equal(course.estimateStatus(now + 53000), null);
    assert.equal(put(2000, 61), false);
    assert.ok(put(1371, 62)); // Near the estimate again; one valid fix suffices.
    assert.equal(course.estimateStatus(now + 62000), null);
  });

  test(direction + ' releases the platform on repeated movement inside 25 m with or without device speed', () => {
    for (const useSpeed of [true, false]) {
      const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
      const stop = course.run.stops[1], following = course.run.stops[2];
      const phoneAtRest = stop.s - course.sign * (useSpeed ? 18 : 0);
      function report(offset, seconds, speed) {
        const timestamp = now + seconds * 1000, [longitude, latitude] = gps.profile.coordinateAt(phoneAtRest + course.sign * offset);
        const heldStationS = course.heldStationS(course.positionAt(timestamp));
        const fix = gps.projectFix({ coords: { latitude, longitude, accuracy: 4, speed: useSpeed ? speed : null }, timestamp },
          timestamp, { ...PERFORMANCE_GPS_LIMITS, heldStationS });
        assert.ok(fix && course.track(fix, timestamp));
        gps.commitFix(course.latestFix);
      }
      report(0, -3, 0);
      report(0, 0, 0);
      report(2, 1, 2);
      assert.equal(course.motion.nextStopS, stop.s);
      report(9, 3, 4);
      if (!useSpeed) assert.equal(course.motion.nextStopS, stop.s);
      else assert.equal(course.motion.nextStopS, following.s);
      report(17, 5, 4);
      assert.equal(course.motion.stationS, stop.s);
      assert.equal(course.motion.nextStopS, following.s);
      assert.ok(course.motion.speed > 0);
      report(24, 7, 4);
      assert.ok(course.sign * (course.positionAt(now + 7500).s - stop.s) > 0);
      assert.equal(course.snapshot(now + 7500).next.station.name, following.name);
    }
  });

  test(direction + ' keeps the approaching train on the platform until it has stopped and started moving again', () => {
    const course = courseFor(direction), stop = course.run.stops[1];
    for (const [seconds, offset, speed] of [[0, -24, 6], [4, 1, 6], [6, 13, 6], [8, 16, 0], [10, 18, 2], [12, 26, 4]]) {
      const timestamp = now + seconds * 1000;
      course.track({ timestamp, s: stop.s + course.sign * offset, speed, speedSource: 'device', accuracy: 4 }, timestamp);
      assert.equal(course.motion.nextStopS, seconds < 12 ? stop.s : course.run.stops[2].s);
    }
  });

  test(direction + ' accepts sparse, delayed low-accuracy readings only when their rail positions agree', () => {
    const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
    const start = course.run.stops[1].s + course.sign * 500;
    function report(offset, seconds, accuracy, delay) {
      const [longitude, latitude] = gps.profile.coordinateAt(start + course.sign * offset);
      const timestamp = now + seconds * 1000, receipt = timestamp + delay;
      const fix = gps.projectFix({ coords: { latitude, longitude, accuracy, speed: 8 }, timestamp }, receipt, PERFORMANCE_GPS_LIMITS);
      if (!fix || !course.track(fix, receipt)) return false;
      gps.commitFix(course.latestFix);
      return true;
    }
    assert.equal(report(0, 0, 510, 0), false);
    assert.equal(report(0, 1, 140, 9000), false);
    assert.equal(report(300, 2, 135, 9000), false);
    assert.equal(course.motion, null);
    assert.ok(report(380, 12, 130, 9000));
    assert.equal(course.motion.assisted, true);
    const measured = start + course.sign * 380;
    const scheduled = positionAlong(course.run, timeAtDistance(course.run, measured)).speed / 3.6;
    assert.ok(course.motion.speed >= Math.min(8, scheduled) && course.motion.speed <= Math.max(8, scheduled));
    near(course.motion.s, measured + course.sign * 9 * course.motion.speed);
    assert.ok(course.hasFreshGps(now + 21000));
    assert.equal(course.hasFreshGps(now + 24999), false);
    assert.equal(report(388, 13, 4, 13000), false);
    assert.ok(report(500, 27, 6, 0));
  });

  test(direction + ' compares delayed returning positions at their actual capture times', () => {
    const course = courseFor(direction), s = course.startS + course.sign * 1500;
    const fix = (distance, elapsed) => ({ s: s + course.sign * distance, timestamp: now + elapsed, speed: 40, accuracy: 4 });
    assert.ok(course.track(fix(0, -7900), now));
    assert.ok(course.track(fix(144, -4300), now + 3500));
    assert.equal(course.estimateStatus(now + 3500), null);
  });

  test(direction + ' reconciles 350 m fixes with the delayed timetable and gives a sharper GPS fix precedence', () => {
    const course = courseFor(direction), gps = new LivePrediction(railway, stations, direction);
    const start = (course.run.stops[1].s + course.run.stops[2].s) / 2;
    const put = (s, seconds, accuracy, speed) => {
      const timestamp = now + seconds * 1000, [longitude, latitude] = gps.profile.coordinateAt(s);
      const fix = gps.projectFix({ timestamp, coords: { longitude, latitude, accuracy, speed } }, timestamp, PERFORMANCE_GPS_LIMITS);
      if (!fix || !course.track(fix, timestamp)) return false;
      gps.commitFix(course.latestFix);
      return true;
    };
    assert.ok(put(start, 0, 5, 10));
    const planned = positionAlong(course.run, course.run.secondsAt(now + 6000) - course.run.delay).s;
    const noisy = planned + course.sign * 80;
    assert.equal(put(noisy - course.sign * 10, 5, 350, 10), false);
    assert.ok(put(noisy, 6, 350, 10));
    assert.ok(course.motion.assisted);
    assert.ok(course.sign * (course.motion.s - planned) > 0);
    assert.ok(Math.abs(course.motion.s - planned) < Math.abs(noisy - planned) / 2);
    const precise = planned + course.sign * 3;
    assert.ok(put(precise, 7, 4, 2));
    near(course.motion.s, precise);
    near(course.positionAt(now + 8000).s, precise + course.sign * 2);
    assert.equal(course.motion.assisted, false);
  });

  test(direction + ' replaces a stuck high device speed with measured travel and holds a confirmed stop', () => {
    const course = courseFor(direction);
    const start = (course.run.stops[1].s + course.run.stops[2].s) / 2;
    for (let second = 0; second <= 20; second++) {
      const timestamp = now + second * 1000;
      const distance = Math.min(second, 8) * 4;
      assert.ok(course.track({ timestamp, s: start + course.sign * distance, speedSource: 'device', speed: 25, accuracy: 3 }, timestamp));
      if (second === 0) near(course.positionAt(timestamp).speed, 90);
      if (second === 7) near(course.positionAt(timestamp).speed, 14.4);
      if (second >= 16) near(course.positionAt(timestamp).speed, 0);
    }
    assert.deepEqual(course.positionAt(now + 60000), { s: start + course.sign * 32, speed: 0 });
  });

  test(direction + ' confirms a distant station stop when successive readings straddle the platform', () => {
    const course = courseFor(direction), stop = course.run.stops[1];
    const fix = (meters, speed, elapsed) => course.track({ s: stop.s + course.sign * meters, speed, speedSource: 'device',
      timestamp: now + elapsed, accuracy: 4 }, now + elapsed);
    assert.ok(fix(-900, 9, 0));
    assert.equal(fix(24, 0, 20000), false);
    assert.ok(fix(-24, 0, 20100));
    assert.equal(course.snapshot(now + 20100).next.station.arrived, true);
    assert.deepEqual(course.positionAt(now + 20100), { s: stop.s, speed: 0 });
  });

  test(direction + ' can undo and repeat both crossings at every tunnel', () => {
    const course = courseFor(direction), { sign } = course;
    for (const tunnel of course.run.tunnels) {
      const entrance = sign > 0 ? tunnel.start : tunnel.end;
      course.relocate(entrance - sign * 0.001, now);
      const enter = course.target(1, now);
      assert.equal(enter.featureId, tunnel.id);
      assert.equal(enter.type, 'tunnel_enter');
      course.jump(1, now);
      assert.equal(course.snapshot(now).position.tunnelId, tunnel.id);
      assert.equal(course.target(-1, now).type, 'before_entrance');
      course.jump(-1, now);
      assert.equal(course.snapshot(now).position.inTunnel, false);
      assert.equal(course.operatorCue.type, 'tunnel_exit');
      assert.equal(course.target(1, now), enter);
      course.jump(1, now);
      assert.equal(course.target(1, now).type, 'tunnel_exit');
      course.jump(1, now);
      assert.equal(course.snapshot(now).position.inTunnel, false);
      assert.equal(course.target(-1, now).type, 'inside');
      course.jump(-1, now);
      assert.equal(course.snapshot(now).position.tunnelId, tunnel.id);
      assert.equal(course.operatorCue.type, 'tunnel_enter');
    }
  });

  test(direction + ' jumps to the displayed entrance when GPS crosses it before the click', () => {
    const course = courseFor(direction), entrance = course.spots.find(point => point.type === 'tunnel_enter');
    const fix = (offset, time) => course.track({ s: entrance.s + course.sign * offset, speed: 10, accuracy: 3, timestamp: time }, time);
    fix(-1, now);
    const displayed = course.target(1, now);
    assert.equal(displayed, entrance);
    fix(1, now + 200);
    assert.equal(course.target(1, now + 200).type, 'tunnel_exit');
    assert.ok(course.jump(1, now + 200, displayed));
    assert.equal(course.operatorCue, displayed);
    near(course.positionAt(now + 200).s, entrance.s);
    assert.ok(course.snapshot(now + 200).position.inTunnel);
  });

  test(direction + ' corrects either side of a tunnel exit and takes the next fresh fix', () => {
    const course = courseFor(direction), { sign } = course;
    const tunnel = course.run.tunnels[0];
    const exit = sign > 0 ? tunnel.end : tunnel.start;
    course.track({ s: exit - sign * 70, speed: 6, timestamp: now, accuracy: 5 }, now);
    const time = now + 6000;
    assert.equal(course.snapshot(time).position.inTunnel, true);
    assert.ok(course.jump(1, time));
    assert.equal(course.operatorCue.type, 'tunnel_exit');
    assert.equal(course.positionAt(time).s, exit);
    assert.equal(course.snapshot(time).position.inTunnel, false);
    assert.ok(course.jump(-1, time + 800));
    assert.equal(course.operatorCue.type, 'tunnel_enter');
    assert.equal(course.positionAt(time + 800).s, exit - sign * NUDGE_METERS);
    assert.equal(course.snapshot(time + 800).position.inTunnel, true);
    assert.ok(course.nudge(-1, time + 800));
    assert.equal(course.operatorCue, null);
    assert.equal(course.positionAt(time + 800).s, exit - sign * NUDGE_METERS * 2);
    assert.equal(course.track({ s: exit, speed: 9, timestamp: time, accuracy: 5 }, time + 1000), false);
    assert.ok(course.track({ s: exit + sign * 8, speed: 9, timestamp: time + 1100, accuracy: 5 }, time + 1100));
    near(course.positionAt(time + 2100).s, exit + sign * 17);
    assert.equal(course.snapshot(time + 2100).position.inTunnel, false);
  });
}

test('a lateral offset snaps to the track and a rejected outlier does not influence the estimate', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations);
  const s = (course.run.stops[0].s + course.run.stops[1].s) / 2;
  const at = distance => {
    const [lon, lat] = gps.profile.coordinateAt(distance);
    return xy(lat, lon);
  };
  const [x, y] = at(s), [aheadX, aheadY] = at(s + 1);
  const dx = aheadX - x, dy = aheadY - y, length = Math.hypot(dx, dy);
  function put(offset, timestamp) {
    const location = latLon([x - offset * dy / length, y + offset * dx / length]);
    return gps.accept({ timestamp, coords: { ...location, accuracy: 60, speed: 8 } }, timestamp, PERFORMANCE_GPS_LIMITS);
  }
  assert.ok(put(110, now));
  near(gps.fix.s, s);
  near(gps.fix.offsetMeters, 110);
  course.track(gps.fix, now);
  const forecast = course.positionAt(now + 6000);
  assert.equal(put(400, now + 1000), false);
  assert.deepEqual(course.positionAt(now + 6000), forecast);
});

test('an explicit pause freezes position and countdown; a paused nudge becomes the new starting point', () => {
  const course = courseFor();
  const s = course.run.tunnels[0].start - 90;
  course.track({ s, speed: 10, timestamp: now, accuracy: 5 }, now);
  course.togglePlayback(now + 1000);
  const held = course.snapshot(now + 1000);
  assert.equal(held.position.speedKmh, 0);
  assert.deepEqual(course.snapshot(now + 7000), held);
  assert.ok(course.track({ s: s + 50, speed: 12, timestamp: now + 7000, accuracy: 3 }, now + 7000));
  assert.deepEqual(course.snapshot(now + 7000), held);
  course.nudge(-1, now + 7100);
  assert.deepEqual(course.positionAt(now + 30000), { s: s + 10 - NUDGE_METERS, speed: 0 });
  course.togglePlayback(now + 30000);
  const corrected = s + 10 - NUDGE_METERS;
  const pace = positionAlong(course.run, timeAtDistance(course.run, corrected)).speed;
  near(course.positionAt(now + 32000).s, corrected + 2 * pace / 3.6);
  near(course.positionAt(now + 32000).speed, pace);
});

test('resume uses a fresh fix received while paused, including inside a tunnel', () => {
  const course = courseFor(), s = course.run.tunnels[0].start;
  course.track({ s: s - 20, speed: 10, timestamp: now, accuracy: 5 }, now);
  course.togglePlayback(now + 500);
  course.track({ s: s + 1, speed: 4, timestamp: now + 12000, accuracy: 4 }, now + 12000);
  assert.equal(course.positionAt(now + 12100).s, s - 15);
  course.togglePlayback(now + 12100);
  const prediction = course.snapshot(now + 13100);
  near(prediction.position.s, s + 5.4);
  near(prediction.position.speedKmh, 14.4);
  assert.equal(prediction.position.inTunnel, true);
});

test('position differences supply missing speed and a stopped GPS stays stopped until departure', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations);
  const start = (course.run.stops[0].s + course.run.stops[1].s) / 2;
  function fix(distance, elapsed, speed) {
    const [longitude, latitude] = gps.profile.coordinateAt(start + distance);
    const timestamp = now + elapsed;
    assert.ok(gps.accept({ coords: { longitude, latitude, speed, accuracy: 5 }, timestamp }, timestamp));
    course.track(gps.fix, timestamp);
    return course.snapshot(timestamp).position.speedKmh;
  }
  assert.ok(fix(0, 0, null) > 0);
  assert.equal(course.motion.estimatedSpeed, true);
  near(fix(30, 2000, null), 54);
  assert.equal(fix(45, 3000, 0), 0);
  const stopped = course.positionAt(now + 4000);
  assert.equal(fix(47, 4000, 0), 0);
  assert.deepEqual(course.positionAt(now + 60000), stopped);
  course.togglePlayback(now + 60000);
  const planned = positionAlong(course.run, timeAtDistance(course.run, stopped.s)).speed;
  near(course.positionAt(now + 63000).s, stopped.s + 3 * planned / 3.6);
});

test('widely spaced fixes near the estimate re-establish a measured pace without device speed', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations);
  const start = course.startS + 500;
  for (const seconds of [0, 25]) {
    const timestamp = now + seconds * 1000;
    const [longitude, latitude] = gps.profile.coordinateAt(start + seconds * 12);
    assert.ok(gps.accept({ timestamp, coords: { longitude, latitude, speed: null, accuracy: 5 } }, timestamp, PERFORMANCE_GPS_LIMITS));
    assert.ok(course.track(gps.fix, timestamp));
  }
  near(course.positionAt(now + 27000).speed, 43.2);
  near(course.positionAt(now + 27000).s, start + 324);
});

test('speedless fixes with a 60 m error radius detect the measured departure before the next gap', () => {
  const course = courseFor('back'), gps = new LivePrediction(railway, stations, 'back');
  const stop = course.run.stops.find(stop => stop.name === '高尾');
  const offsets = [-18, -14, -6, -2, 4, 10, 16, 23, 32, 45, 52, 68, 76, 83, 92];
  for (const [index, meters] of offsets.entries()) {
    const timestamp = now + index * 1000, [longitude, latitude] = gps.profile.coordinateAt(stop.s - meters);
    const fix = gps.projectFix({ timestamp, coords: { longitude, latitude, speed: null, accuracy: 60 } }, timestamp,
      { ...PERFORMANCE_GPS_LIMITS, heldStationS: course.heldStationS(course.positionAt(timestamp)) });
    assert.ok(fix && course.track(fix, timestamp));
    gps.commitFix(course.latestFix, false, 15000);
    if (meters <= 32) assert.equal(course.motion.nextStopS, stop.s);
  }
  assert.equal(course.motion.nextStopS, course.nextStopAfter(stop.s).s);
  assert.ok(course.motion.speed > 0);
  assert.ok(course.positionAt(now + 20000).s < stop.s);
});

test('a confirmed GPS relocation derives missing speed from the returning pair', () => {
  const course = courseFor(), gps = new LivePrediction(railway, stations), start = course.run.stops[1].s + 500;
  function measure(meters, seconds, speed) {
    const timestamp = now + seconds * 1000, [longitude, latitude] = gps.profile.coordinateAt(start + meters);
    const recovering = course.gpsLost(timestamp);
    const fix = gps.projectFix({ timestamp, coords: { longitude, latitude, accuracy: 4, speed } }, timestamp, {
      ...PERFORMANCE_GPS_LIMITS, reacquireAfterSeconds: recovering ? 0 : PERFORMANCE_GPS_LIMITS.reacquireAfterSeconds,
    });
    if (!fix || !course.track(fix, timestamp)) return false;
    gps.commitFix(course.latestFix, recovering);
    return true;
  }
  assert.ok(measure(0, 0, 9));
  assert.equal(measure(800, 20, null), false);
  near(gps.fix.s, start);
  near(gps.speedAnchor.s, start);
  assert.ok(measure(820, 22, null));
  near(gps.fix.speed, 10);
  near(course.positionAt(now + 23000).speed, 36);
  near(gps.speedAnchor.s, start + 820);
});

test('a fresh zero-speed fix can be paused and retains measured zero on resume', () => {
  const course = courseFor();
  const s = course.startS + 100;
  course.track({ s, speed: 0, timestamp: now, accuracy: 3 }, now);
  course.togglePlayback(now + 500);
  assert.equal(course.motion.paused, true);
  course.track({ s: s + 1, speed: 0, timestamp: now + 2000, accuracy: 3 }, now + 2000);
  course.togglePlayback(now + 2500);
  assert.equal(course.motion.paused, false);
  assert.equal(course.positionAt(now + 3500).speed, 0);
  course.track({ s: s + 7, speed: 5, timestamp: now + 4000, accuracy: 3 }, now + 4000);
  near(course.positionAt(now + 7000).s, s + 22);
});
